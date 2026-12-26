import type { PrismaService } from '../prisma/prisma.service.js';

const PAGE = 100;
const NOT_DELETED = { deletedAt: null };
const media = { where: { deletedAt: null, status: 'READY' }, orderBy: { createdAt: 'asc' }, select: { id: true } } as const;
const text = { textContent: true, privateNote: true, createdAt: true, updatedAt: true } as const;

/** Where an attachment is in the download, or why it isn't. */
export type AttachmentPath = (id: string) => string;
export type ContentRecord = { section: string; record: Record<string, unknown> };

/**
 * Everything the owner wrote or saved, a page at a time so memory stays flat. Fields are named one by one: anything not
 * listed here (security data, death verification, billing, AI use, staff notes, storage keys) is never exported.
 */
export async function* contentRecords(prisma: PrismaService, ownerUserId: string, path: AttachmentPath): AsyncGenerator<ContentRecord> {
  const mine = { ownerUserId, ...NOT_DELETED };
  const files = (rows: { id: string }[]) => rows.map((r) => path(r.id));
  const page = { orderBy: { id: 'asc' }, take: PAGE } as const;
  const after = (id?: string): { cursor?: { id: string }; skip?: number } => (id ? { cursor: { id }, skip: 1 } : {});
  async function* all<T extends { id: string }>(find: (id?: string) => Promise<T[]>) {
    for (let rows = await find(); rows.length; rows = rows.length < PAGE ? [] : await find(rows.at(-1)!.id)) yield* rows;
  }

  const { email, firstName, lastName, createdAt } = await prisma.user.findUniqueOrThrow({ where: { id: ownerUserId } });
  yield { section: 'account', record: { firstName, lastName, email, createdAt } };

  for await (const { id: _, photos, birthday, ...r } of all((id) =>
    prisma.recipient.findMany({
      where: mine, ...page, ...after(id),
      select: { id: true, firstName: true, lastName: true, relationship: true, email: true, mobile: true, birthday: true, privateNote: true, createdAt: true, photos: media },
    }),
  )) yield { section: 'recipients', record: { ...r, birthday: birthday?.toISOString().slice(0, 10) ?? null, attachments: files(photos) } };

  for await (const { id: _, ...r } of all((id) =>
    prisma.trustedContact.findMany({
      where: mine, ...page, ...after(id),
      select: { id: true, firstName: true, lastName: true, relationship: true, email: true, mobile: true, createdAt: true },
    }),
  )) yield { section: 'trustedContacts', record: r };

  for await (const { id: _, mediaAssets, recipients, release, ...r } of all((id) =>
    prisma.message.findMany({
      where: mine, ...page, ...after(id),
      select: {
        id: true, title: true, status: true, ...text, mediaAssets: media,
        recipients: { where: { recipient: NOT_DELETED }, select: { recipient: { select: { firstName: true, lastName: true } } } },
        schedule: {
          select: { triggerType: true, scheduledFor: true, afterDeathDays: true, timezone: true, localTime: true, annualMonth: true, annualDay: true, eventDate: true, eventLabel: true, lastYear: true },
        },
        release: { select: { releasedAt: true } },
      },
    }),
  )) {
    yield {
      section: 'messages',
      record: { ...r, releasedAt: release?.releasedAt ?? null, recipients: recipients.map(({ recipient: x }) => [x.firstName, x.lastName].filter(Boolean).join(' ')), attachments: files(mediaAssets) },
    };
  }

  for await (const { id: _, mediaAssets, tags, ...r } of all((id) =>
    prisma.memoryVaultItem.findMany({
      where: mine, ...page, ...after(id),
      select: { id: true, title: true, category: true, ...text, mediaAssets: media, tags: { select: { tag: { select: { name: true } } } } },
    }),
  )) yield { section: 'memoryVault', record: { ...r, tags: tags.map((t) => t.tag.name), attachments: files(mediaAssets) } };

  for await (const { id: _, promptTextSnapshot: question, mediaAssets, memoryLinks, ...r } of all((id) =>
    prisma.myStoryResponse.findMany({
      where: mine, ...page, ...after(id),
      select: { id: true, promptTextSnapshot: true, ...text, mediaAssets: media, memoryLinks: { where: { memoryVaultItem: NOT_DELETED }, select: { memoryVaultItem: { select: { title: true } } } } },
    }),
  )) yield { section: 'myStory', record: { question, ...r, linkedMemories: memoryLinks.map((l) => l.memoryVaultItem.title), attachments: files(mediaAssets) } };

  for await (const { id: _, promptTextSnapshot: question, mediaAssets, ...r } of all((id) =>
    prisma.myWishResponse.findMany({ where: mine, ...page, ...after(id), select: { id: true, promptTextSnapshot: true, ...text, mediaAssets: media } }),
  )) yield { section: 'myWishes', record: { question, ...r, attachments: files(mediaAssets) } };

  for await (const { id: _, ...r } of all((id) =>
    prisma.myWishSong.findMany({
      where: { ownerUserId }, ...page, ...after(id),
      select: { id: true, title: true, link: true, moment: true, momentOther: true, note: true, position: true },
    }),
  )) yield { section: 'songs', record: r };
}

/** The same records as one JSON document: { "section": [ … ] }. */
export async function* asJson(records: AsyncIterable<ContentRecord>) {
  let section: string | undefined;
  yield '{';
  for await (const r of records) {
    yield r.section === section ? ',\n' : `${section ? '\n],' : ''}\n${JSON.stringify(r.section)}: [\n`;
    section = r.section;
    yield JSON.stringify(r.record, null, 2);
  }
  yield '\n]\n}\n';
}

const words = (key: string) => key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
const isEmpty = (v: unknown) => v === null || v === '' || (Array.isArray(v) && !v.length);
const show = (v: unknown): string =>
  v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.map((x) => `\n  - ${show(x)}`).join('') : v && typeof v === 'object' ? lines(v).map((l) => `\n  ${l}`).join('') : String(v);
const lines = (o: object) => Object.entries(o).filter(([, v]) => !isEmpty(v)).map(([k, v]) => `${words(k)}: ${show(v)}`);

/** The same records to read: empty fields left out. */
export async function* asText(records: AsyncIterable<ContentRecord>) {
  let section: string | undefined;
  for await (const r of records) {
    if (r.section !== section) yield `\n==== ${words((section = r.section))} ====\n\n`;
    yield `${lines(r.record).join('\n')}\n\n`;
  }
}
