import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { paginate } from '../audit/audit-log.service.js';
import { PaidFeatures } from '../billing/paid-features.service.js';
import {
  MessageContentType,
  MessageStatus,
  MessageVersionReason,
  Prisma,
} from '../generated/prisma/client.js';
import { MediaCleanup, cleanupRefSelect } from '../media/media-cleanup.service.js';
import { noteActivity, recordActivity } from '../activity/customer-activity.js';
import { staleEditError } from '../common/edit-revision.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateMessageDto } from './dto/create-message.dto.js';
import { UpdateMessageDto } from './dto/update-message.dto.js';
import {
  firstVersion,
  formatMediaKinds,
  isNewNonTextFormat,
  lockOwnedDraft,
  NOT_DRAFT,
  recordVersion,
} from './message-versions.js';

// Recipients deleted after assignment are hidden.
const recipientsSelect = {
  where: { recipient: { deletedAt: null } },
  orderBy: { createdAt: 'asc' },
  select: {
    recipient: {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        relationship: true,
      },
    },
  },
} satisfies Prisma.Message$recipientsArgs;

// ownerUserId, deletedAt and join-table ids never leave the API.
export const messageSelect = {
  id: true,
  title: true,
  contentType: true,
  textContent: true,
  // Owner-only; this select serves only the owner's routes. Never in
  // summaries, versions, snapshots or any Recipient/TC/admin read.
  privateNote: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  recipients: recipientsSelect,
  // Readiness S2-004: the edit token (any saved change increments it); send back as baseRevision.
  revision: true,
  // The current version number (0 before the first save with history).
  versions: { select: { version: true }, orderBy: { version: 'desc' }, take: 1 },
} satisfies Prisma.MessageSelect;

// The list shows only what the Messages page renders: no full text (a short
// preview instead), no media and no signed URLs. Details: GET /messages/:id.
const summarySelect = {
  id: true,
  title: true,
  contentType: true,
  status: true,
  updatedAt: true,
  textContent: true,
  recipients: recipientsSelect,
} satisfies Prisma.MessageSelect;

type MessageRow = Prisma.MessageGetPayload<{ select: typeof messageSelect }>;
const sameSet = (a: string[], b: string[]) => a.length === b.length && b.every((x) => a.includes(x.toLowerCase()));

export type MessageResponse = Omit<MessageRow, 'recipients' | 'versions'> & {
  recipients: MessageRow['recipients'][number]['recipient'][];
  version: number;
};

// Same message whether the row is missing, deleted or someone else's.
const NOT_FOUND = 'Message not found.';
// Same message whether a recipient is missing, deleted or someone else's.
export const INVALID_RECIPIENTS = 'One or more recipients are invalid.';
export { NOT_DRAFT };

type SummaryRow = Prisma.MessageGetPayload<{ select: typeof summarySelect }>;
export type MessageSummary = Omit<SummaryRow, 'textContent' | 'recipients'> & {
  textPreview: string | null;
  recipients: MessageResponse['recipients'];
};
export type MessagePage = {
  items: MessageSummary[];
  pagination: ReturnType<typeof paginate>;
};

export const TEXT_PREVIEW_MAX = 200;

// First TEXT_PREVIEW_MAX characters (code points, so no emoji is split) + '…'.
export const textPreview = (text: string | null): string | null => {
  // Code units >= code points, so short strings need no splitting.
  if (!text || text.length <= TEXT_PREVIEW_MAX) return text;
  const chars = Array.from(text);
  return chars.length <= TEXT_PREVIEW_MAX
    ? text
    : `${chars.slice(0, TEXT_PREVIEW_MAX).join('').trimEnd()}…`;
};

export const toResponse = ({
  recipients,
  versions,
  ...row
}: MessageRow): MessageResponse => ({
  ...row,
  recipients: recipients.map((r) => r.recipient),
  version: versions[0]?.version ?? 0,
});

const assign = (recipientIds: string[]) =>
  recipientIds.map((recipientId) => ({ recipientId }));

@Injectable()
export class MessagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: MediaCleanup,
    private readonly features: PaidFeatures,
  ) {}

  // Every read and write goes through this filter: ownership is part of the
  // query itself, never checked after fetching by id alone.
  private owned(ownerUserId: string, id: string) {
    return { id, ownerUserId, deletedAt: null };
  }

  // Message and its assignments are one nested write, which Prisma runs in a
  // single transaction: both commit or neither does.
  async create(
    ownerUserId: string,
    dto: CreateMessageDto,
  ): Promise<MessageResponse> {
    await this.assertOwnedRecipients(ownerUserId, dto.recipientIds);
    const content = {
      title: dto.title,
      textContent: dto.textContent ?? null,
      contentType: dto.contentType ?? MessageContentType.TEXT,
    };
    // Trial Step 4: written text is always allowed; other formats are paid-only.
    if (content.contentType !== MessageContentType.TEXT) await this.features.assertMedia(ownerUserId, formatMediaKinds(content.contentType));
    // The message, its first version and (when given) the cleared new-message
    // autosave commit together.
    const [row] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          ownerUserId,
          ...content,
          privateNote: dto.privateNote ?? null,
          status: MessageStatus.DRAFT,
          recipients: { create: assign(dto.recipientIds) },
          versions: firstVersion(content),
        },
        select: messageSelect,
      }),
      this.prisma.draftRecovery.deleteMany({
        where: {
          userId: ownerUserId,
          type: 'NEW_MESSAGE',
          key: dto.recoveryDraftKey ?? '',
        },
      }),
    ]);
    await noteActivity(this.prisma, { userId: ownerUserId, type: 'MESSAGE_CREATED', entityId: row.id });
    return toResponse(row);
  }

  /**
   * One page of the owner's live messages as summaries, newest first (id
   * breaks ties, so pages never overlap or skip). The count uses the same
   * owner filter. A page past the end is empty.
   */
  // ponytail: full text is still read from PostgreSQL to cut the preview; select a substring if lists get heavy.
  async findPageForOwner(
    ownerUserId: string,
    page: number,
    limit: number,
  ): Promise<MessagePage> {
    const where = { ownerUserId, deletedAt: null };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.message.count({ where }),
      this.prisma.message.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: summarySelect,
      }),
    ]);
    return {
      items: rows.map(({ textContent, recipients, ...row }) => ({
        ...row,
        textPreview: textPreview(textContent),
        recipients: recipients.map((r) => r.recipient),
      })),
      pagination: paginate(page, limit, total),
    };
  }

  async findOwnedById(
    ownerUserId: string,
    id: string,
  ): Promise<MessageResponse> {
    const row = await this.prisma.message.findFirst({
      where: this.owned(ownerUserId, id),
      select: messageSelect,
    });
    if (!row) throw new NotFoundException(NOT_FOUND);
    return toResponse(row);
  }

  // One transaction under the message row lock: the draft check, field
  // changes, full replacement of assignments, the version checkpoint (only if
  // title/type/text changed) and clearing this message's autosave.
  async update(
    ownerUserId: string,
    id: string,
    dto: UpdateMessageDto,
  ): Promise<MessageResponse> {
    if (dto.recipientIds) {
      await this.assertOwnedRecipients(ownerUserId, dto.recipientIds);
    }
    const row = await this.prisma.$transaction(async (tx) => {
      const before = await lockOwnedDraft(tx, ownerUserId, id);
      // Readiness S2-004: checked under the row lock, so exactly one save per revision applies; nothing is written
      // for a stale one (no partial save, no merge of recipients).
      if (before.revision !== dto.baseRevision) throw staleEditError();
      // Trial Step 4: only a change to a non-text format is paid-only; keeping a message's current format (e.g. text
      // edits to a photo message from before) never is, and nothing attached is touched.
      // Updated Plans Step 4: by the new format's kind (VIDEO needs video; MIXED needs some media, never video itself).
      if (isNewNonTextFormat(dto.contentType, before.contentType)) await this.features.assertMedia(ownerUserId, formatMediaKinds(dto.contentType!), tx);
      const beforeRecipients = (await tx.messageRecipient.findMany({ where: { messageId: id }, select: { recipientId: true } })).map((r) => r.recipientId);
      const saved = await tx.message.update({
        where: { id },
        data: {
          // undefined = unchanged, null = clear.
          title: dto.title,
          contentType: dto.contentType,
          textContent: dto.textContent,
          // Not versioned: recordVersion compares title/type/text only.
          privateNote: dto.privateNote,
          recipients: dto.recipientIds && {
            deleteMany: {},
            create: assign(dto.recipientIds),
          },
          revision: { increment: 1 },
        },
        select: { id: true, title: true, contentType: true, textContent: true },
      });
      await recordVersion(tx, id, before, saved, MessageVersionReason.EDITED);
      // Versions hold title, format and text only: an assignment change gets its own history row (ids only).
      if (dto.recipientIds && !sameSet(beforeRecipients, dto.recipientIds)) {
        await recordActivity(tx, { userId: ownerUserId, type: 'MESSAGE_RECIPIENTS_CHANGED', entityId: id });
      }
      await tx.draftRecovery.deleteMany({
        where: { userId: ownerUserId, type: 'MESSAGE', key: id },
      });
      // Re-read so `version` includes the checkpoint just written.
      return tx.message.findUniqueOrThrow({ where: { id }, select: messageSelect });
    });
    await noteActivity(this.prisma, { userId: ownerUserId, type: 'MESSAGE_UPDATED', entityId: id });
    return toResponse(row);
  }

  /**
   * Soft delete; assignments stay attached to the deleted row. Its live media
   * (any status) are soft-deleted in the same UPDATE, so the database is
   * authoritative at once: every media route already refuses a deleted
   * message. Files are removed after commit, best effort; a provider failure
   * never restores access and is retried by the media cleanup reconciler
   * (logged by id only). Media only change under this same DRAFT row lock, so
   * none can be added once this commits.
   */
  async remove(ownerUserId: string, id: string): Promise<void> {
    const deletedAt = new Date();
    const { mediaAssets } = await this.updateOwnedDraft(
      ownerUserId,
      id,
      {
        deletedAt,
        mediaAssets: {
          updateMany: { where: { deletedAt: null }, data: { deletedAt } },
        },
      },
      // Read after the write: exactly the assets this delete just hid.
      { mediaAssets: { where: { deletedAt }, select: cleanupRefSelect } },
    );
    // Its unsaved autosave goes with it (versions cascade only on a hard delete;
    // a deleted message's history is unreachable through every route).
    await this.prisma.draftRecovery.deleteMany({
      where: { userId: ownerUserId, type: 'MESSAGE', key: id },
    });
    await noteActivity(this.prisma, { userId: ownerUserId, type: 'MESSAGE_DELETED', entityId: id });
    await this.cleanup.purge('mediaAsset', mediaAssets);
  }

  // Never trust UUID secrecy: every requested id must be a live recipient of
  // this owner. The DTO already rejected duplicates, so counts are comparable.
  // Also used by Memory Vault's create-message (Phase 13B).
  async assertOwnedRecipients(
    ownerUserId: string,
    ids: string[],
  ): Promise<void> {
    const owned = await this.prisma.recipient.count({
      where: { id: { in: ids }, ownerUserId, deletedAt: null },
    });
    if (owned !== ids.length) {
      throw new BadRequestException(INVALID_RECIPIENTS);
    }
  }

  // A single conditional UPDATE (owned, live, DRAFT). No match (P2025) is
  // 409 if the owned message exists in another status, otherwise 404.
  private async updateOwnedDraft<
    S extends Prisma.MessageSelect = typeof messageSelect,
  >(
    ownerUserId: string,
    id: string,
    data: Prisma.MessageUpdateInput,
    select: S = messageSelect as S,
  ): Promise<Prisma.MessageGetPayload<{ select: S }>> {
    try {
      return (await this.prisma.message.update({
        where: { ...this.owned(ownerUserId, id), status: MessageStatus.DRAFT },
        data,
        select,
      })) as Prisma.MessageGetPayload<{ select: S }>;
    } catch (err) {
      if (
        !(err instanceof Prisma.PrismaClientKnownRequestError) ||
        err.code !== 'P2025'
      ) {
        throw err;
      }
      const exists = await this.prisma.message.count({
        where: this.owned(ownerUserId, id),
      });
      throw exists
        ? new ConflictException(NOT_DRAFT)
        : new NotFoundException(NOT_FOUND);
    }
  }
}
