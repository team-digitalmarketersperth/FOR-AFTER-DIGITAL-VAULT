import { staleEditError } from '../common/edit-revision.js';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { assertQuestionSlot, billingAccessPolicy, type BillingPolicy, lockAnswerEntitlements } from '../billing/billing-access.js';
import { MediaAssetStatus, Prisma } from '../generated/prisma/client.js';
import { MediaCleanup, cleanupRefSelect } from '../media/media-cleanup.service.js';
import { isNoMatch } from '../media/media.service.js';
import { noteActivity, recordActivity } from '../activity/customer-activity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  MY_WISHES_PROMPTS,
  type MyWishesCategory,
  type MyWishPrompt,
} from './my-wishes.prompts.js';

// ownerUserId, deletedAt and the prompt snapshot never leave the API.
// Phase 15B: plus the number of READY files (listed by …/response/media).
const responseSelect = {
  // Readiness S2-004: the edit token (0 until the first save); a save sends it back as baseRevision.
  revision: true,
  id: true,
  promptKey: true,
  textContent: true,
  // Owner-only; never shared, and not content (hasContent ignores it).
  privateNote: true,
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      mediaAssets: {
        where: { deletedAt: null, status: MediaAssetStatus.READY },
      },
    },
  },
} satisfies Prisma.MyWishResponseSelect;

type ResponseRow = Prisma.MyWishResponseGetPayload<{
  select: typeof responseSelect;
}>;
export type WishResponse = Omit<ResponseRow, '_count'> & {
  mediaCount: number;
};

export type WishPromptWithResponse = MyWishPrompt & {
  answered: boolean;
  response: WishResponse | null;
};

// Same message whether it was never answered, deleted, or (for another
// customer) answered by someone else.
export const WISH_NOT_FOUND = 'Response not found.';
export const EMPTY_WISH =
  'Add some words, a photo or a recording before saving.';

const toResponse = ({ _count, ...row }: ResponseRow): WishResponse => ({
  ...row,
  mediaCount: _count.mediaAssets,
});

/**
 * A wish counts once it has some content: text or a READY file. A row with
 * neither is an upload shell (files still uploading) and is never shown.
 */
export const hasContent = (r: WishResponse) =>
  Boolean(r.textContent?.trim()) || r.mediaCount > 0;

const withResponse = (
  prompt: MyWishPrompt,
  row: WishResponse | undefined | null,
): WishPromptWithResponse => {
  const response = row && hasContent(row) ? row : null;
  return { ...prompt, answered: !!response, response };
};

/**
 * The live wish row to attach a file to (Phase 15B uploads), created as an
 * empty, private shell when there is none. A deleted wish is restored empty
 * with the current wording (its old text and files went with the delete).
 */
export async function liveWishId(
  tx: Prisma.TransactionClient,
  ownerUserId: string,
  prompt: MyWishPrompt,
): Promise<string> {
  const unique = {
    ownerUserId_promptKey: { ownerUserId, promptKey: prompt.key },
  };
  const row = await tx.myWishResponse.findUnique({
    where: unique,
    select: { id: true, deletedAt: true },
  });
  if (row && !row.deletedAt) return row.id;
  const fresh = {
    promptTextSnapshot: prompt.prompt,
    promptVersion: prompt.version,
    textContent: null,
    privateNote: null,
  };
  const created = await tx.myWishResponse.upsert({
    where: unique,
    create: { ownerUserId, promptKey: prompt.key, ...fresh },
    update: { ...fresh, deletedAt: null, revision: 0 /* shortcut: an empty upload shell counts as "no saved answer" (0); a stale tab from before a delete whose old revision equals the new first save's is not caught */ },
    select: { id: true },
  });
  return created.id;
}

/**
 * Private My Wishes answers, one per customer and prompt. Personal
 * preferences only, never a legal document. Not Messages: no recipients,
 * schedule or release of their own; sharing is a separate Message snapshot
 * (WishToMessageService, Phase 15B). Every query includes the session user's
 * id; the text is never logged.
 */
@Injectable()
export class MyWishesService {
  private readonly policy: BillingPolicy;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: MediaCleanup,
    config: ConfigService,
  ) {
    this.policy = billingAccessPolicy((key) => config.get<string>(key));
  }

  async listPrompts(
    ownerUserId: string,
    category?: MyWishesCategory,
  ): Promise<WishPromptWithResponse[]> {
    const prompts = category
      ? MY_WISHES_PROMPTS.filter((p) => p.category === category)
      : MY_WISHES_PROMPTS;
    const rows = await this.prisma.myWishResponse.findMany({
      where: {
        ownerUserId,
        deletedAt: null,
        promptKey: { in: prompts.map((p) => p.key) },
      },
      select: responseSelect,
    });
    const byKey = new Map(rows.map((r) => [r.promptKey, toResponse(r)]));
    return prompts.map((p) => withResponse(p, byKey.get(p.key)));
  }

  async getPrompt(
    ownerUserId: string,
    prompt: MyWishPrompt,
  ): Promise<WishPromptWithResponse> {
    return withResponse(prompt, await this.findLive(ownerUserId, prompt.key));
  }

  async getResponse(
    ownerUserId: string,
    prompt: MyWishPrompt,
  ): Promise<WishResponse> {
    const { response } = withResponse(
      prompt,
      await this.findLive(ownerUserId, prompt.key),
    );
    if (!response) throw new NotFoundException(WISH_NOT_FOUND);
    return response;
  }

  // One atomic upsert on (ownerUserId, promptKey): creates the answer, updates
  // it, or restores a soft-deleted one. The snapshot always comes from the
  // catalogue and records the wording the current text answers. The My Wishes
  // notice is informational and never gates this. Phase 15B: textContent omitted =
  // unchanged, null = cleared; a wish left with no text and no READY file is
  // refused (the transaction rolls back, nothing changes).
  async save(
    ownerUserId: string,
    prompt: MyWishPrompt,
    { textContent, privateNote, baseRevision }: { textContent?: string | null; privateNote?: string | null; baseRevision: number },
  ): Promise<WishResponse> {
    const snapshot = {
      promptTextSnapshot: prompt.prompt,
      promptVersion: prompt.version,
    };
    return this.prisma.$transaction(async (tx) => {
      // Trial Step 5: lock first, so saves in My Story and My Wishes serialise on the Customer.
      const cap = (await lockAnswerEntitlements(tx, ownerUserId, this.policy)).questions;
      const row = await tx.myWishResponse.findUnique({
        where: { ownerUserId_promptKey: { ownerUserId, promptKey: prompt.key } },
        select: { textContent: true, deletedAt: true, revision: true },
      });
      const live = row && !row.deletedAt ? row : null;
      // Readiness S2-004: under the Customer lock above, so one save per revision applies; a deleted wish is 0.
      if ((live?.revision ?? 0) !== baseRevision) throw staleEditError();
      const existed = !!live;
      await assertQuestionSlot(tx, ownerUserId, cap, live?.textContent, textContent === undefined ? live?.textContent : textContent);
      const saved = toResponse(
        await tx.myWishResponse.upsert({
          where: {
            ownerUserId_promptKey: { ownerUserId, promptKey: prompt.key },
          },
          create: {
            ownerUserId,
            promptKey: prompt.key,
            ...snapshot,
            textContent: textContent ?? null,
            privateNote: privateNote ?? null,
            revision: 1,
          },
          update: {
            revision: { increment: 1 },
            ...snapshot,
            // A restored (deleted) wish never brings its old text or note back.
            textContent: existed ? textContent : (textContent ?? null),
            privateNote: existed ? privateNote : (privateNote ?? null),
            deletedAt: null,
          },
          select: responseSelect,
        }),
      );
      if (!hasContent(saved)) throw new BadRequestException(EMPTY_WISH);
      // The explicit save replaces any autosaved draft of this answer.
      await tx.draftRecovery.deleteMany({
        where: { userId: ownerUserId, type: 'MY_WISHES', key: prompt.key },
      });
      await recordActivity(tx, {
        userId: ownerUserId,
        type: existed ? 'WISH_RESPONSE_UPDATED' : 'WISH_RESPONSE_ADDED',
        entityId: prompt.key,
      });
      return saved;
    });
  }

  /**
   * Soft delete of the wish and, in the same UPDATE, its live files (any
   * status), so nothing of it stays reachable. The files are then removed
   * from the provider, best effort (MediaCleanup retries). Messages already
   * made from it are independent copies and are not touched. No live answer
   * (P2025) is a 404.
   */
  async remove(ownerUserId: string, prompt: MyWishPrompt): Promise<void> {
    const deletedAt = new Date();
    let media;
    try {
      ({ mediaAssets: media } = await this.prisma.myWishResponse.update({
        where: {
          ownerUserId_promptKey: { ownerUserId, promptKey: prompt.key },
          deletedAt: null,
        },
        data: {
          deletedAt,
          mediaAssets: {
            updateMany: { where: { deletedAt: null }, data: { deletedAt } },
          },
        },
        select: {
          // Read after the write: exactly the files this delete just hid.
          mediaAssets: { where: { deletedAt }, select: cleanupRefSelect },
        },
      }));
    } catch (err) {
      if (isNoMatch(err)) throw new NotFoundException(WISH_NOT_FOUND);
      throw err;
    }
    await noteActivity(this.prisma, { userId: ownerUserId, type: 'WISH_RESPONSE_DELETED', entityId: prompt.key });
    await this.cleanup.purge('myWishMediaAsset', media);
  }

  private async findLive(ownerUserId: string, promptKey: string) {
    const row = await this.prisma.myWishResponse.findFirst({
      where: { ownerUserId, promptKey, deletedAt: null },
      select: responseSelect,
    });
    return row && toResponse(row);
  }
}
