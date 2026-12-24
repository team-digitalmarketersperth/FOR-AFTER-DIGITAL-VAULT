import { staleEditError } from '../common/edit-revision.js';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  assertQuestionSlot,
  billingAccessPolicy,
  type BillingPolicy,
  lockAnswerEntitlements,
  PAID_MEMORY_LINK_MESSAGE,
  paidFeatureError,
} from '../billing/billing-access.js';
import { MediaAssetStatus, Prisma } from '../generated/prisma/client.js';
import { MediaCleanup, cleanupRefSelect } from '../media/media-cleanup.service.js';
import { isNoMatch } from '../media/media.service.js';
import { recordActivity } from '../activity/customer-activity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  MY_STORY_CATEGORIES,
  MY_STORY_PROMPTS,
  type MyStoryCategory,
  type MyStoryPrompt,
  PROMPT_NOT_FOUND,
} from './my-story.prompts.js';

// ownerUserId and deletedAt never leave the API. The snapshot is the wording
// (and version) this answer was written for (Phase 14A). Linked memories are
// listed by id, title and category only, live ones only (Phase 14B).
const responseSelect = {
  // Readiness S2-004: the edit token (0 until the first save); a save sends it back as baseRevision.
  revision: true,
  id: true,
  promptKey: true,
  promptTextSnapshot: true,
  promptVersion: true,
  textContent: true,
  // Owner-only; never shared, and not content (hasContent ignores it).
  privateNote: true,
  createdAt: true,
  updatedAt: true,
  memoryLinks: {
    where: { memoryVaultItem: { deletedAt: null } },
    orderBy: { createdAt: 'asc' },
    select: {
      memoryVaultItem: { select: { id: true, title: true, category: true } },
    },
  },
  _count: {
    select: {
      mediaAssets: {
        where: { deletedAt: null, status: MediaAssetStatus.READY },
      },
    },
  },
} satisfies Prisma.MyStoryResponseSelect;

type ResponseRow = Prisma.MyStoryResponseGetPayload<{
  select: typeof responseSelect;
}>;
export type StoryResponse = Omit<ResponseRow, 'memoryLinks' | '_count'> & {
  memories: ResponseRow['memoryLinks'][number]['memoryVaultItem'][];
  mediaCount: number;
};

export type PromptWithResponse = MyStoryPrompt & {
  answered: boolean;
  response: StoryResponse | null;
};

/**
 * The owner's private reading view (2026-10-19): saved answers grouped into
 * chapters, nothing rewritten. No private notes; media is fetched per answer
 * through the existing media endpoints.
 */
export type BookEntry = {
  promptKey: string;
  /** The wording the answer was written for (its snapshot). */
  prompt: string;
  textContent: string | null;
  mediaCount: number;
  memories: StoryResponse['memories'];
  updatedAt: Date;
};
export type StoryBook = {
  /** Catalogue category order; only categories with saved content. */
  chapters: { category: MyStoryCategory; entries: BookEntry[] }[];
  /** Answers whose prompt key is no longer in the catalogue: kept, never dropped. */
  unsorted: BookEntry[];
};

// Same message whether it was never answered, deleted, or (for another
// customer) answered by someone else.
export const RESPONSE_NOT_FOUND = 'Response not found.';
export const EMPTY_ANSWER =
  'Add some words, a photo, a recording or a memory before saving.';
// Same message whether a memory is missing, deleted or someone else's.
export const INVALID_MEMORIES = 'One or more memories are invalid.';
export const NOT_LINKED = 'One or more memories are not linked to this answer.';

const toResponse = ({
  memoryLinks,
  _count,
  ...row
}: ResponseRow): StoryResponse => ({
  ...row,
  memories: memoryLinks.map((l) => l.memoryVaultItem),
  mediaCount: _count.mediaAssets,
});

/**
 * An answer counts once it has some content: text, a READY file or a live
 * linked memory. A row with none is an upload shell (files still uploading)
 * and is never shown as an answer.
 */
export const hasContent = (r: StoryResponse) =>
  Boolean(r.textContent?.trim()) || r.mediaCount > 0 || r.memories.length > 0;

const withResponse = (
  prompt: MyStoryPrompt,
  row: StoryResponse | null | undefined,
): PromptWithResponse => {
  const response = row && hasContent(row) ? row : null;
  return { ...prompt, answered: !!response, response };
};

/**
 * The live answer row to attach something to (Phase 14B uploads), created as
 * an empty, private shell when there is none. A deleted answer is restored
 * empty with the current wording (its old text, files and links went with
 * the delete). A retired prompt only accepts additions to a live answer.
 */
export async function liveResponseId(
  tx: Prisma.TransactionClient,
  ownerUserId: string,
  prompt: MyStoryPrompt,
): Promise<string> {
  const unique = {
    ownerUserId_promptKey: { ownerUserId, promptKey: prompt.key },
  };
  const row = await tx.myStoryResponse.findUnique({
    where: unique,
    select: { id: true, deletedAt: true },
  });
  if (row && !row.deletedAt) return row.id;
  if (prompt.retired) throw new NotFoundException(PROMPT_NOT_FOUND);
  const fresh = {
    promptTextSnapshot: prompt.prompt,
    promptVersion: prompt.version,
    textContent: null,
    privateNote: null,
  };
  const created = await tx.myStoryResponse.upsert({
    where: unique,
    create: { ownerUserId, promptKey: prompt.key, ...fresh },
    update: { ...fresh, deletedAt: null, revision: 0 /* shortcut: an empty upload shell counts as "no saved answer" (0); a stale tab from before a delete whose old revision equals the new first save's is not caught */ },
    select: { id: true },
  });
  return created.id;
}

/**
 * Private My Story answers, one per customer and prompt. Not Messages: no
 * recipients, schedule or release of their own; sharing is a separate Message
 * snapshot (StoryToMessageService). Every query includes the session user's
 * id; story text is never logged.
 */
@Injectable()
export class MyStoryService {
  private readonly policy: BillingPolicy;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: MediaCleanup,
    config: ConfigService,
  ) {
    this.policy = billingAccessPolicy((key) => config.get<string>(key));
  }

  private live(ownerUserId: string, promptKey: string) {
    return { ownerUserId, promptKey, deletedAt: null };
  }

  async listPrompts(
    ownerUserId: string,
    category?: MyStoryCategory,
  ): Promise<PromptWithResponse[]> {
    const prompts = category
      ? MY_STORY_PROMPTS.filter((p) => p.category === category)
      : MY_STORY_PROMPTS;
    const rows = await this.prisma.myStoryResponse.findMany({
      where: {
        ownerUserId,
        deletedAt: null,
        promptKey: { in: prompts.map((p) => p.key) },
      },
      select: responseSelect,
    });
    const byKey = new Map(rows.map((r) => [r.promptKey, toResponse(r)]));
    // A retired prompt is listed only while it has an answer.
    return prompts
      .map((p) => withResponse(p, byKey.get(p.key)))
      .filter((p) => !p.retired || p.answered);
  }

  /**
   * Every live answer with content, in catalogue order (category, then
   * prompt). Same content rule as "answered" (hasContent), so progress is
   * untouched. Unknown keys go to `unsorted`, oldest first.
   */
  async book(ownerUserId: string): Promise<StoryBook> {
    const rows = await this.prisma.myStoryResponse.findMany({
      where: { ownerUserId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: responseSelect,
    });
    const position = new Map(MY_STORY_PROMPTS.map((p, i) => [p.key, i]));
    const entries = rows
      .map(toResponse)
      .filter(hasContent)
      .map((r) => {
        const at = position.get(r.promptKey);
        const entry: BookEntry = {
          promptKey: r.promptKey,
          prompt: r.promptTextSnapshot,
          textContent: r.textContent,
          mediaCount: r.mediaCount,
          memories: r.memories,
          updatedAt: r.updatedAt,
        };
        return { at, category: at === undefined ? undefined : MY_STORY_PROMPTS[at].category, entry };
      });
    const chapters = MY_STORY_CATEGORIES.map((category) => ({
      category,
      entries: entries
        .filter((e) => e.category === category)
        .sort((a, b) => a.at! - b.at!)
        .map((e) => e.entry),
    })).filter((c) => c.entries.length > 0);
    return {
      chapters,
      unsorted: entries.filter((e) => e.at === undefined).map((e) => e.entry),
    };
  }

  async getPrompt(
    ownerUserId: string,
    prompt: MyStoryPrompt,
  ): Promise<PromptWithResponse> {
    const result = withResponse(
      prompt,
      await this.findLive(ownerUserId, prompt.key),
    );
    if (prompt.retired && !result.answered) {
      throw new NotFoundException(PROMPT_NOT_FOUND);
    }
    return result;
  }

  async getResponse(
    ownerUserId: string,
    prompt: MyStoryPrompt,
  ): Promise<StoryResponse> {
    const { response } = withResponse(
      prompt,
      await this.findLive(ownerUserId, prompt.key),
    );
    if (!response) throw new NotFoundException(RESPONSE_NOT_FOUND);
    return response;
  }

  /**
   * Snapshot policy (approved, Phase 14A): an answer keeps the wording it was
   * first written for. Editing a live answer changes only what is sent; a new
   * answer, or one written again after a delete, takes the current wording
   * and version from the catalogue (never from the client). Still one row
   * per customer and prompt. A retired prompt takes edits, not new answers.
   *
   * Phase 14B: textContent may be omitted (unchanged) or null (cleared);
   * memoryVaultItemIds, when present, replaces the linked memories (own, live
   * ones only). One transaction, which refuses to leave the answer empty.
   */
  async save(
    ownerUserId: string,
    prompt: MyStoryPrompt,
    input: {
      textContent?: string | null;
      memoryVaultItemIds?: string[];
      privateNote?: string | null;
      baseRevision: number;
    },
  ): Promise<StoryResponse> {
    const { textContent, memoryVaultItemIds: links, privateNote } = input;
    const unique = {
      ownerUserId_promptKey: { ownerUserId, promptKey: prompt.key },
    };
    return this.prisma.$transaction(async (tx) => {
      // Trial Step 5: first, so saves in My Story and My Wishes serialise on the Customer before anything is read.
      const allowed = await lockAnswerEntitlements(tx, ownerUserId, this.policy);
      if (links?.length) {
        const owned = await tx.memoryVaultItem.count({
          where: { id: { in: links }, ownerUserId, deletedAt: null },
        });
        if (owned !== links.length) {
          throw new BadRequestException(INVALID_MEMORIES);
        }
      }
      const existing = await tx.myStoryResponse.findUnique({
        where: unique,
        select: { id: true, deletedAt: true, textContent: true, revision: true, memoryLinks: { select: { memoryVaultItemId: true } } },
      });
      const live = existing && !existing.deletedAt ? existing : null;
      // Readiness S2-004: under the Customer lock above, so one save per revision applies; a deleted answer is 0.
      if ((live?.revision ?? 0) !== input.baseRevision) throw staleEditError();
      // Trial Step 5: no new or replacement links (a set that only keeps or removes current links is fine), before any write.
      if (!allowed.memoryLinks && links) {
        const linked = new Set(live?.memoryLinks.map((l) => l.memoryVaultItemId));
        if (links.some((m) => !linked.has(m.toLowerCase()))) throw paidFeatureError(PAID_MEMORY_LINK_MESSAGE);
      }
      await assertQuestionSlot(tx, ownerUserId, allowed.questions, live?.textContent, textContent === undefined ? live?.textContent : textContent);
      let id: string;
      if (existing && !existing.deletedAt) {
        id = existing.id;
        if (textContent !== undefined || privateNote !== undefined) {
          await tx.myStoryResponse.update({
            where: { id },
            data: { textContent, privateNote, revision: { increment: 1 } },
            select: { id: true },
          });
        }
      } else {
        if (prompt.retired) throw new NotFoundException(PROMPT_NOT_FOUND);
        const fresh = {
          promptTextSnapshot: prompt.prompt,
          promptVersion: prompt.version,
          textContent: textContent ?? null,
          privateNote: privateNote ?? null,
        };
        // Atomic on (ownerUserId, promptKey): creates, or restores a deleted one.
        ({ id } = await tx.myStoryResponse.upsert({
          where: unique,
          create: { ownerUserId, promptKey: prompt.key, ...fresh, revision: 1 },
          // Never reuses an old token: a restored answer continues from its last revision.
          update: { ...fresh, deletedAt: null, revision: { increment: 1 } },
          select: { id: true },
        }));
      }
      if (links) {
        await tx.myStoryMemoryLink.deleteMany({
          where: { myStoryResponseId: id },
        });
        await tx.myStoryMemoryLink.createMany({
          data: links.map((memoryVaultItemId) => ({
            myStoryResponseId: id,
            memoryVaultItemId,
          })),
        });
      }
      const saved = toResponse(
        await tx.myStoryResponse.findUniqueOrThrow({
          where: { id },
          select: responseSelect,
        }),
      );
      if (!hasContent(saved)) throw new BadRequestException(EMPTY_ANSWER);
      // The explicit save replaces any autosaved draft of this answer.
      await tx.draftRecovery.deleteMany({
        where: { userId: ownerUserId, type: 'MY_STORY', key: prompt.key },
      });
      await recordActivity(tx, {
        userId: ownerUserId,
        type: existing && !existing.deletedAt ? 'STORY_RESPONSE_UPDATED' : 'STORY_RESPONSE_ADDED',
        entityId: prompt.key,
      });
      return saved;
    });
  }

  /**
   * Trial Step 7 (approved): removing links only, so it is a DELETE and stays open when writing is not (an expired
   * trial). Every id must be linked to this live answer now (no additions or replacements, ids compared in lower
   * case); one transaction, so a bad id or an answer that would be left empty changes nothing. Removes link rows
   * only: the memories, their files and the answer's text are untouched.
   */
  async unlinkMemories(ownerUserId: string, prompt: MyStoryPrompt, ids: string[]): Promise<StoryResponse> {
    const remove = ids.map((id) => id.toLowerCase());
    return this.prisma.$transaction(async (tx) => {
      const live = await tx.myStoryResponse.findFirst({
        where: this.live(ownerUserId, prompt.key),
        select: { id: true, memoryLinks: { select: { memoryVaultItemId: true } } },
      });
      if (!live) throw new NotFoundException(RESPONSE_NOT_FOUND);
      const linked = new Set(live.memoryLinks.map((l) => l.memoryVaultItemId.toLowerCase()));
      if (remove.some((id) => !linked.has(id))) throw new BadRequestException(NOT_LINKED);
      await tx.myStoryMemoryLink.deleteMany({
        where: { myStoryResponseId: live.id, memoryVaultItemId: { in: remove } },
      });
      const saved = toResponse(await tx.myStoryResponse.findUniqueOrThrow({ where: { id: live.id }, select: responseSelect }));
      if (!hasContent(saved)) throw new BadRequestException(EMPTY_ANSWER);
      await recordActivity(tx, { userId: ownerUserId, type: 'STORY_RESPONSE_UPDATED', entityId: prompt.key });
      return saved;
    });
  }

  /**
   * Soft delete of the answer and, in the same transaction, its live files
   * (any status) and its memory links, so nothing of it stays reachable. The
   * files are then removed from the provider, best effort (MediaCleanup
   * retries). No live answer (P2025) is a 404.
   */
  async remove(ownerUserId: string, prompt: MyStoryPrompt): Promise<void> {
    const deletedAt = new Date();
    let media;
    try {
      ({ mediaAssets: media } = await this.prisma.$transaction(async (tx) => {
        const row = await tx.myStoryResponse.update({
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
            id: true,
            // Read after the write: exactly the files this delete just hid.
            mediaAssets: { where: { deletedAt }, select: cleanupRefSelect },
          },
        });
        await tx.myStoryMemoryLink.deleteMany({
          where: { myStoryResponseId: row.id },
        });
        await recordActivity(tx, { userId: ownerUserId, type: 'STORY_RESPONSE_DELETED', entityId: prompt.key });
        return row;
      }));
    } catch (err) {
      if (isNoMatch(err)) throw new NotFoundException(RESPONSE_NOT_FOUND);
      throw err;
    }
    await this.cleanup.purge('myStoryMediaAsset', media);
  }

  private async findLive(ownerUserId: string, promptKey: string) {
    const row = await this.prisma.myStoryResponse.findFirst({
      where: this.live(ownerUserId, promptKey),
      select: responseSelect,
    });
    return row && toResponse(row);
  }
}
