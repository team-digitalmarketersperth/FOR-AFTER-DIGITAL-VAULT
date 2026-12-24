import { staleEditError } from '../common/edit-revision.js';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  billingAccessPolicy,
  type BillingPolicy,
  TRIAL_MEMORY_LIMIT,
  trialCap,
  trialLimitError,
} from '../billing/billing-access.js';
import { paginate } from '../audit/audit-log.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { MediaCleanup, cleanupRefSelect } from '../media/media-cleanup.service.js';
import { isNoMatch } from '../media/media.service.js';
import { noteActivity, recordActivity } from '../activity/customer-activity.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  CreateMemoryVaultItemDto,
  MemoryVaultQueryDto,
  normalizeTag,
} from './dto/create-memory-vault-item.dto.js';
import { UpdateMemoryVaultItemDto } from './dto/update-memory-vault-item.dto.js';

const tagSelect = {
  id: true,
  name: true,
} satisfies Prisma.MemoryVaultTagSelect;

// ownerUserId and deletedAt never leave the API; tags are { id, name } only.
const memorySelect = {
  // Readiness S2-004: the edit token; a save sends it back as baseRevision.
  revision: true,
  id: true,
  title: true,
  category: true,
  textContent: true,
  // Owner-only; never searched or copied into a Message.
  privateNote: true,
  createdAt: true,
  updatedAt: true,
  tags: {
    select: { tag: { select: tagSelect } },
    orderBy: { tag: { normalizedName: 'asc' } },
  },
} satisfies Prisma.MemoryVaultItemSelect;

type MemoryRow = Prisma.MemoryVaultItemGetPayload<{
  select: typeof memorySelect;
}>;
export type MemoryTag = Prisma.MemoryVaultTagGetPayload<{
  select: typeof tagSelect;
}>;
export type MemoryResponse = Omit<MemoryRow, 'tags'> & { tags: MemoryTag[] };
export type MemoryPage = {
  // The list never carries private notes; the detail does.
  items: Omit<MemoryResponse, 'privateNote'>[];
  pagination: ReturnType<typeof paginate>;
};

const toResponse = <R extends Pick<MemoryRow, 'tags'>>({ tags, ...row }: R) => ({
  ...row,
  tags: tags.map((t) => t.tag),
});

// Same message whether the row is missing, deleted or someone else's.
export const MEMORY_NOT_FOUND = 'Memory not found.';

/**
 * Private Memory Vault items. Not Messages: no status, recipients, schedule
 * or release. Ownership is part of every query, never checked afterwards.
 */
@Injectable()
export class MemoryVaultService {
  private readonly policy: BillingPolicy;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cleanup: MediaCleanup,
    config: ConfigService,
  ) {
    this.policy = billingAccessPolicy((key) => config.get<string>(key));
  }

  private owned(ownerUserId: string, id: string) {
    return { id, ownerUserId, deletedAt: null };
  }

  /**
   * The owner's tags for these names, created when new (first spelling kept).
   * Only ever looks at this owner's tags, so another Customer's tag can never
   * be attached. skipDuplicates absorbs a concurrent create of the same name.
   */
  private async tagLinks(
    tx: Prisma.TransactionClient,
    ownerUserId: string,
    names: string[],
  ) {
    const byKey = new Map<string, string>();
    for (const name of names) {
      const key = normalizeTag(name);
      if (!byKey.has(key)) byKey.set(key, name);
    }
    if (!byKey.size) return [];
    await tx.memoryVaultTag.createMany({
      data: [...byKey].map(([normalizedName, name]) => ({
        ownerUserId,
        name,
        normalizedName,
      })),
      skipDuplicates: true,
    });
    const tags = await tx.memoryVaultTag.findMany({
      where: { ownerUserId, normalizedName: { in: [...byKey.keys()] } },
      select: { id: true },
    });
    return tags.map((t) => ({ tagId: t.id }));
  }

  /**
   * The only path that creates a memory (no copy or restore exists). Trial Step 7: billing on, lock the Customer's
   * User row, then the trial cap and the live count in the same transaction, so parallel creates cannot pass it.
   * Live = not soft-deleted, whatever its content, so existing excess blocks new ones. Billing off: no lock.
   */
  async create(
    ownerUserId: string,
    dto: CreateMemoryVaultItemDto,
  ): Promise<MemoryResponse> {
    const row = await this.prisma.$transaction(async (tx) => {
      if (this.policy.enabled) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerUserId}::uuid FOR UPDATE`;
        const cap = await trialCap(tx, ownerUserId, this.policy, 'memories');
        if (cap !== null && (await tx.memoryVaultItem.count({ where: { ownerUserId, deletedAt: null } })) >= cap) {
          throw trialLimitError(TRIAL_MEMORY_LIMIT);
        }
      }
      const created = await tx.memoryVaultItem.create({
        data: {
          ownerUserId,
          title: dto.title,
          category: dto.category,
          textContent: dto.textContent,
          privateNote: dto.privateNote,
          tags: {
            create: await this.tagLinks(tx, ownerUserId, dto.tags ?? []),
          },
        },
        select: memorySelect,
      });
      await recordActivity(tx, { userId: ownerUserId, type: 'MEMORY_ADDED', entityId: created.id });
      return created;
    });
    return toResponse(row);
  }

  /**
   * One page of the owner's live memories, newest first (id breaks ties, so
   * pages never overlap or skip). Category, tag and search all narrow the
   * same WHERE, which the count uses too: totals never include other
   * Customers, deleted items or other filters' rows. A page past the end is
   * empty. Search: title or text, case-insensitive substring.
   */
  // ponytail: ILIKE substring scan per owner; add pg_trgm/full-text if vaults grow to thousands.
  async findPageForOwner(
    ownerUserId: string,
    q: MemoryVaultQueryDto,
  ): Promise<MemoryPage> {
    const tag = q.tag ? normalizeTag(q.tag) : undefined;
    // Prisma's contains does not escape LIKE wildcards: "%" or "_" typed in
    // the box must match themselves, not everything.
    const search = q.search?.replace(/[\\%_]/g, '\\$&');
    const where: Prisma.MemoryVaultItemWhereInput = {
      ownerUserId,
      deletedAt: null,
      category: q.category,
      tags: tag
        ? { some: { tag: { ownerUserId, normalizedName: tag } } }
        : undefined,
      OR: search
        ? (['title', 'textContent'] as const).map((field) => ({
            [field]: { contains: search, mode: 'insensitive' as const },
          }))
        : undefined,
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.memoryVaultItem.count({ where }),
      this.prisma.memoryVaultItem.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: { ...memorySelect, privateNote: false },
      }),
    ]);
    return {
      items: rows.map(toResponse),
      pagination: paginate(q.page, q.limit, total),
    };
  }

  // The owner's tags, for the filter and suggestions; unused ones included.
  // ponytail: unpaginated; a Customer's tag list is small.
  findTags(ownerUserId: string): Promise<MemoryTag[]> {
    return this.prisma.memoryVaultTag.findMany({
      where: { ownerUserId },
      orderBy: { normalizedName: 'asc' },
      select: tagSelect,
    });
  }

  async findOwnedById(
    ownerUserId: string,
    id: string,
  ): Promise<MemoryResponse> {
    const row = await this.prisma.memoryVaultItem.findFirst({
      where: this.owned(ownerUserId, id),
      select: memorySelect,
    });
    if (!row) throw new NotFoundException(MEMORY_NOT_FOUND);
    return toResponse(row);
  }

  /**
   * Explicit field list, so nothing else from a request reaches the database.
   * One conditional UPDATE (no gap between the ownership check and the
   * write); tags present = the tag set is replaced in the same transaction.
   * No matching row (P2025) rolls back and becomes a plain 404.
   */
  async update(
    ownerUserId: string,
    id: string,
    dto: UpdateMemoryVaultItemDto,
  ): Promise<MemoryResponse> {
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        // Readiness S2-004: the revision is in the conditional UPDATE: a stale save writes nothing (tags included).
        const updated = await tx.memoryVaultItem.update({
          where: { ...this.owned(ownerUserId, id), revision: dto.baseRevision },
          data: {
            revision: { increment: 1 },
            title: dto.title,
            category: dto.category,
            textContent: dto.textContent,
            privateNote: dto.privateNote,
            tags: dto.tags && {
              deleteMany: {},
              create: await this.tagLinks(tx, ownerUserId, dto.tags),
            },
          },
          select: memorySelect,
        });
        await recordActivity(tx, { userId: ownerUserId, type: 'MEMORY_UPDATED', entityId: id });
        return updated;
      });
      return toResponse(row);
    } catch (err) {
      if (isNoMatch(err)) {
        if (await this.prisma.memoryVaultItem.count({ where: this.owned(ownerUserId, id) })) throw staleEditError();
        throw new NotFoundException(MEMORY_NOT_FOUND);
      }
      throw err;
    }
  }

  // Soft delete, with its live media soft-deleted in the same UPDATE (Phase
  // 12, like a message); their files are then removed, best effort. Tags stay.
  async remove(ownerUserId: string, id: string): Promise<void> {
    const deletedAt = new Date();
    let deleted;
    try {
      deleted = await this.prisma.memoryVaultItem.update({
        where: this.owned(ownerUserId, id),
        data: {
          deletedAt,
          mediaAssets: {
            updateMany: { where: { deletedAt: null }, data: { deletedAt } },
          },
        },
        // Read after the write: exactly the media this delete just hid.
        select: {
          mediaAssets: { where: { deletedAt }, select: cleanupRefSelect },
        },
      });
    } catch (err) {
      if (isNoMatch(err)) throw new NotFoundException(MEMORY_NOT_FOUND);
      throw err;
    }
    await noteActivity(this.prisma, { userId: ownerUserId, type: 'MEMORY_DELETED', entityId: id });
    await this.cleanup.purge('memoryVaultMediaAsset', deleted.mediaAssets);
  }
}
