import { randomUUID } from 'node:crypto';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { MessageStatus, ReleaseTriggerType } from '../src/generated/prisma/client.js';
import { MediaStorage } from '../src/media/storage/media-storage.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RECIPIENT_PAGE_MAX, RecipientMessagesService } from '../src/recipient-portal/recipient-messages.service.js';
import { FakeMediaStorage } from './fake-media-storage.js';

// The Recipient list is keyset-paged in PostgreSQL: complete traversal, each Message once (also when one address holds
// several grants for it), no text in the list, other addresses and deleted/unreleased Messages never listed, and a
// release or deletion between pages neither repeats nor skips what was already listed. Synthetic rows, removed after.
describe('Recipient message list pages (PostgreSQL)', () => {
  let prisma: PrismaService;
  let service: RecipientMessagesService;
  const run = randomUUID().slice(0, 8);
  const EMAIL = `pages.${run}@example.test`;
  const OTHER = `other.${run}@example.test`;
  const owners: string[] = [];
  const base = Date.UTC(2026, 0, 1);

  const owner = async () => {
    const u = await prisma.user.create({ data: { email: `owner.${randomUUID()}@example.test`, passwordHash: 'x', firstName: 'Sender' } });
    owners.push(u.id);
    return u.id;
  };
  // One released Message granted to `emails` (one Recipient row each; the same address twice = two grants).
  const released = async (ownerUserId: string, at: number, emails: string[], extra: { status?: MessageStatus; deletedAt?: Date } = {}) => {
    const m = await prisma.message.create({ data: { ownerUserId, title: `T${at}`, contentType: 'TEXT', textContent: 'x'.repeat(5000), status: extra.status ?? MessageStatus.RELEASED, deletedAt: extra.deletedAt } });
    const rel = await prisma.messageRelease.create({ data: { messageId: m.id, triggerType: ReleaseTriggerType.FIXED_DATE, releasedAt: new Date(base + at * 1000) } });
    for (const email of emails) {
      const r = await prisma.recipient.create({ data: { ownerUserId, firstName: 'R', email } });
      await prisma.recipientMessageAccessGrant.create({ data: { messageReleaseId: rel.id, messageId: m.id, recipientId: r.id, recipientEmailNormalized: email, senderDisplayNameSnapshot: 'Sender' } });
    }
    return m.id;
  };
  const traverse = async (limit: number, between?: (page: number) => Promise<void>) => {
    const seen: string[] = [];
    let cursor: { releasedAt: Date; id: string } | undefined;
    for (let page = 0; page < 1000; page++) {
      const items = await service.findAll({ emailNormalized: EMAIL }, { limit, cursor });
      expect(items.length).toBeLessThanOrEqual(limit);
      seen.push(...items.map((i) => i.id));
      if (items.length < limit) return seen;
      const last = items[items.length - 1];
      cursor = { releasedAt: last.releasedAt, id: last.id };
      await between?.(page);
    }
    throw new Error('did not end');
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule],
      providers: [RecipientMessagesService, { provide: MediaStorage, useValue: new FakeMediaStorage() }],
    }).compile();
    prisma = mod.get(PrismaService);
    service = mod.get(RecipientMessagesService);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: owners } } });
  });

  it('a large list pages completely: newest first, each Message once, ties broken by id, no text in the list', async () => {
    const a = await owner();
    const b = await owner();
    const expected: { id: string; at: number }[] = [];
    for (let i = 0; i < 120; i++) {
      // Every 3rd shares a release second with the previous (tie on releasedAt); every 5th is granted twice.
      const at = i - (i % 3 === 2 ? 1 : 0);
      const emails = i % 5 === 0 ? [EMAIL, EMAIL] : [EMAIL];
      expected.push({ id: await released(i % 2 ? a : b, at, emails), at });
    }
    // Never listed: another address, a deleted Message, a Message not in a grantable state.
    await released(a, 500, [OTHER]);
    await released(a, 501, [EMAIL], { deletedAt: new Date() });
    await released(a, 502, [EMAIL], { status: MessageStatus.DRAFT });
    expected.sort((x, y) => y.at - x.at || (x.id < y.id ? -1 : 1));

    for (const limit of [1, 7, 50, RECIPIENT_PAGE_MAX]) {
      expect(await traverse(limit)).toEqual(expected.map((e) => e.id));
    }
    const first = await service.findAll({ emailNormalized: EMAIL }, { limit: 3 });
    expect(Object.keys(first[0]).sort()).toEqual(['contentType', 'hasMedia', 'id', 'releasedAt', 'senderDisplayName', 'title']);
    expect(await service.findAll({ emailNormalized: OTHER }, { limit: 50 })).toHaveLength(1);
  }, 120_000);

  it('a release or a deletion between pages never repeats or skips an item already behind the cursor', async () => {
    const o = await owner();
    const before = await traverse(50);
    let added = '';
    let removed = '';
    const listed = await traverse(10, async (page) => {
      // Newer than everything: above the cursor, so it is seen on the next refresh, not repeated or inserted mid-list.
      if (page === 0) added = await released(o, 10_000, [EMAIL]);
      if (page === 1) {
        removed = before[before.length - 1]; // not yet reached
        await prisma.message.update({ where: { id: removed }, data: { deletedAt: new Date() } });
      }
    });
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).toEqual(before.filter((id) => id !== removed));
    const now = await traverse(50);
    expect(now).toEqual([added, ...before.filter((id) => id !== removed)]);
  }, 60_000);

  it('an empty address gets an empty page', async () => {
    expect(await service.findAll({ emailNormalized: `nobody.${run}@example.test` }, { limit: 50 })).toEqual([]);
  });
});
