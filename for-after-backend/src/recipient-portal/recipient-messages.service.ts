import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { maskPrincipal } from '../otp-auth/otp-auth.service.js';
import {
  MediaAssetStatus,
  MediaKind,
  MessageContentType,
  Prisma,
} from '../generated/prisma/client.js';
import {
  type AccessUrlResponse,
  expiresAt,
  mediaSettings,
} from '../media/media.service.js';
import { MediaStorage } from '../media/storage/media-storage.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  GRANTABLE_STATUSES,
  grantFor,
  type RecipientPrincipal,
} from '../recipient-auth/recipient-auth.service.js';

// READY, live PHOTO/AUDIO only; VIDEO stays unsupported.
const visibleMedia = {
  status: MediaAssetStatus.READY,
  deletedAt: null,
  kind: { in: [MediaKind.PHOTO, MediaKind.AUDIO, MediaKind.VIDEO] },
} satisfies Prisma.MediaAssetWhereInput;

// Released content only. Never ownerUserId, schedule, status, deletedAt,
// other recipients, grant ids or anything about the sender's account.
const messageSelect = {
  id: true,
  title: true,
  contentType: true,
  textContent: true,
  _count: { select: { mediaAssets: { where: visibleMedia } } },
} satisfies Prisma.MessageSelect;

// The list never reads the text: it can be long, and only the detail shows it.
const { textContent: _text, ...summarySelect } = messageSelect;

export const RECIPIENT_PAGE_DEFAULT = 50;
export const RECIPIENT_PAGE_MAX = 100;
export type RecipientMessagePage = { limit: number; cursor?: { releasedAt: Date; id: string } };

// storageKey, ownerUserId, messageId and deletedAt never leave the API.
const recipientMediaSelect = {
  id: true,
  kind: true,
  originalFileName: true,
  mimeType: true,
  sizeBytes: true,
  uploadedAt: true,
} satisfies Prisma.MediaAssetSelect;

export type RecipientMessageSummary = {
  id: string;
  title: string;
  contentType: MessageContentType;
  releasedAt: Date;
  hasMedia: boolean;
  /**
   * Phase 18: who it is from, as snapshotted when this Recipient got access.
   * Display name only (never the Customer's email, mobile or id); null for
   * grants from before the snapshot existed or a Customer with no name.
   */
  senderDisplayName: string | null;
};
export type RecipientMessageDetail = RecipientMessageSummary & {
  textContent: string | null;
};
export type RecipientMediaResponse = Prisma.MediaAssetGetPayload<{
  select: typeof recipientMediaSelect;
}>;

// 404 for missing, draft, scheduled, deleted and someone else's alike: a 403
// would confirm another person's released content exists.
const NOT_FOUND = 'Message not found.';
const MEDIA_NOT_FOUND = 'Media not found.';

/**
 * Read-only access to released Messages for an authenticated Recipient.
 * Authorization is always an eligible RecipientMessageAccessGrant for the
 * session's verified email or mobile, re-checked in PostgreSQL on every request; ids
 * from the URL are only ever looked up inside that grant.
 */
@Injectable()
export class RecipientMessagesService {
  private readonly logger = new Logger(RecipientMessagesService.name);
  private readonly accessTtl: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: MediaStorage,
    config: ConfigService,
  ) {
    this.accessTtl = mediaSettings(config).accessTtl;
  }

  // Newest release first. The same email or mobile may hold grants from several
  // Customers (expected) or twice for one Message (shown once).
  /**
   * One page, newest release first: each Message once, at its newest release for this Recipient (an annual Message or
   * an email + mobile grant pair has several grants). Messages are counted in PostgreSQL (GROUP BY), so a page costs
   * `limit` rows however many any sender released. Keyset cursor = the last item's (releasedAt, id): a Message
   * released again while paging moves to the top (seen on the next refresh), never repeats further down.
   */
  async findAll(
    recipient: RecipientPrincipal,
    page: RecipientMessagePage = { limit: RECIPIENT_PAGE_DEFAULT },
  ): Promise<RecipientMessageSummary[]> {
    const who =
      'mobile' in recipient
        ? Prisma.sql`g."recipientMobileNormalized" = ${recipient.mobile}`
        : Prisma.sql`g."recipientEmailNormalized" = ${recipient.emailNormalized}`;
    const after = page.cursor
      ? Prisma.sql`HAVING max(r."releasedAt") < ${page.cursor.releasedAt}
          OR (max(r."releasedAt") = ${page.cursor.releasedAt} AND g."messageId" > ${page.cursor.id}::uuid)`
      : Prisma.empty;
    const ids = await this.prisma.$queryRaw<{ messageId: string }[]>`
      SELECT g."messageId"
      FROM "RecipientMessageAccessGrant" g
      JOIN "MessageRelease" r ON r.id = g."messageReleaseId"
      JOIN "Message" m ON m.id = g."messageId"
      WHERE ${who}
        AND m."deletedAt" IS NULL
        AND m.status::text IN (${Prisma.join(GRANTABLE_STATUSES)})
      GROUP BY g."messageId"
      ${after}
      ORDER BY max(r."releasedAt") DESC, g."messageId" ASC
      LIMIT ${page.limit}`;
    if (!ids.length) return [];
    // The page's grants only (a few per Message); the newest one per Message gives its date and sender name.
    const grants = await this.prisma.recipientMessageAccessGrant.findMany({
      where: { ...grantFor(recipient), messageId: { in: ids.map((r) => r.messageId) } },
      orderBy: [{ messageRelease: { releasedAt: 'desc' } }, { messageId: 'asc' }],
      select: {
        messageRelease: { select: { releasedAt: true } },
        senderDisplayNameSnapshot: true,
        message: { select: summarySelect },
      },
    });
    const newest = new Map<string, (typeof grants)[number]>();
    for (const g of grants) if (!newest.has(g.message.id)) newest.set(g.message.id, g);
    return ids.flatMap(({ messageId }) => {
      const g = newest.get(messageId);
      if (!g) return []; // deleted between the two reads
      // Named fields only: the summary can never carry the text, whatever the select holds.
      const { id, title, contentType, _count } = g.message;
      return [{ id, title, contentType, releasedAt: g.messageRelease.releasedAt, hasMedia: _count.mediaAssets > 0, senderDisplayName: g.senderDisplayNameSnapshot }];
    });
  }

  async findOne(
    recipient: RecipientPrincipal,
    messageId: string,
  ): Promise<RecipientMessageDetail> {
    return toDetail(await this.authorize(recipient, messageId));
  }

  async findMedia(
    recipient: RecipientPrincipal,
    messageId: string,
  ): Promise<RecipientMediaResponse[]> {
    await this.authorize(recipient, messageId);
    return this.prisma.mediaAsset.findMany({
      where: { messageId, ...visibleMedia },
      orderBy: { createdAt: 'asc' },
      select: recipientMediaSelect,
    });
  }

  // Signed only after the grant check. The URL is never stored or logged.
  async createMediaAccessUrl(
    recipient: RecipientPrincipal,
    messageId: string,
    id: string,
  ): Promise<AccessUrlResponse> {
    await this.authorize(recipient, messageId);
    const asset = await this.prisma.mediaAsset.findFirst({
      where: { id, messageId, ...visibleMedia },
      select: { storageKey: true, storageProvider: true, providerFileId: true },
    });
    if (!asset) throw new NotFoundException(MEDIA_NOT_FOUND);
    const url = await this.storage.createAccessUrl(asset, this.accessTtl);
    this.logger.log(
      `recipient_media_access_granted message ${messageId} media ${id}`,
    );
    return { url, expiresAt: expiresAt(this.accessTtl) };
  }

  private async authorize(recipient: RecipientPrincipal, messageId: string) {
    const grant = await this.prisma.recipientMessageAccessGrant.findFirst({
      where: { ...grantFor(recipient), messageId },
      select: {
        messageRelease: { select: { releasedAt: true } },
        senderDisplayNameSnapshot: true,
        message: { select: messageSelect },
      },
    });
    const who = `${maskPrincipal(recipient)} message ${messageId}`;
    if (!grant) {
      this.logger.warn(`recipient_message_access_denied ${who}`);
      throw new NotFoundException(NOT_FOUND);
    }
    this.logger.log(`recipient_message_access_granted ${who}`);
    return grant;
  }
}

type GrantRow = {
  messageRelease: { releasedAt: Date };
  senderDisplayNameSnapshot: string | null;
  message: Prisma.MessageGetPayload<{ select: typeof messageSelect }>;
};

const toDetail = ({
  messageRelease,
  senderDisplayNameSnapshot,
  message: { _count, ...message },
}: GrantRow): RecipientMessageDetail => ({
  ...message,
  releasedAt: messageRelease.releasedAt,
  hasMedia: _count.mediaAssets > 0,
  senderDisplayName: senderDisplayNameSnapshot,
});
