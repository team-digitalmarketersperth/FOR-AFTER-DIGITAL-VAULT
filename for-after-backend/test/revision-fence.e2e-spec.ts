import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// Readiness S2-004 cutover fence (migration 20261210090000_revision_write_fence), on real PostgreSQL.
// "Old build" writes are the exact statement shapes the previous release issues (no `revision`); fictional rows only.
describe('Revision write fence (e2e, PostgreSQL)', () => {
  let prisma: PrismaService;
  let close: () => Promise<void>;
  const userIds: string[] = [];
  const FENCED = /for_after_revision_fence/;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule] }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    close = () => app.close();
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { id: { in: userIds } } });
    await close?.();
  });

  const seed = async () => {
    const { id: userId } = await prisma.user.create({ data: { email: `fence.${randomUUID()}@example.test`, passwordHash: 'x' }, select: { id: true } });
    userIds.push(userId);
    const [a, b] = await Promise.all(
      ['Sofia', 'Lena'].map((firstName) => prisma.recipient.create({ data: { ownerUserId: userId, firstName }, select: { id: true } })),
    );
    const message = await prisma.message.create({
      data: { ownerUserId: userId, title: 'Original', contentType: 'TEXT', textContent: 'Words', recipients: { create: [{ recipientId: a!.id }] } },
      select: { id: true, revision: true },
    });
    return { userId, a: a!.id, b: b!.id, messageId: message.id };
  };
  const recipientsOf = async (messageId: string) =>
    (await prisma.messageRecipient.findMany({ where: { messageId }, select: { recipientId: true } })).map((r) => r.recipientId).sort();

  it('an old-build edit (content without revision) is refused and writes nothing', async () => {
    const { messageId, a } = await seed();
    await expect(prisma.message.update({ where: { id: messageId }, data: { title: 'Overwritten' } })).rejects.toThrow(FENCED);
    await expect(prisma.recipient.update({ where: { id: a }, data: { firstName: 'Changed' } })).rejects.toThrow(FENCED);
    expect(await prisma.message.findUniqueOrThrow({ where: { id: messageId }, select: { title: true, revision: true } })).toEqual({ title: 'Original', revision: 1 });
  });

  it('an old-build recipient change (the S2-004 overwrite) is refused, even with unchanged text', async () => {
    const { messageId, a, b } = await seed();
    await expect(
      prisma.message.update({ where: { id: messageId }, data: { title: 'Original', recipients: { deleteMany: {}, create: [{ recipientId: b }] } } }),
    ).rejects.toThrow(FENCED);
    expect(await recipientsOf(messageId)).toEqual([a]);
  });

  it('the current build’s save shape passes, with exactly one revision step', async () => {
    const { messageId, b } = await seed();
    const saved = await prisma.message.update({
      where: { id: messageId },
      data: { title: 'Edited', recipients: { deleteMany: {}, create: [{ recipientId: b }] }, revision: { increment: 1 } },
      select: { title: true, revision: true },
    });
    expect(saved).toEqual({ title: 'Edited', revision: 2 });
    expect(await recipientsOf(messageId)).toEqual([b]);
  });

  it('non-content writes, creates and cascaded deletes pass; a deleted row can be reset', async () => {
    const { userId, messageId, a } = await seed();
    await prisma.message.update({ where: { id: messageId }, data: { status: 'SCHEDULED' } });
    await prisma.message.update({ where: { id: messageId }, data: { status: 'DRAFT' } });
    // Hard-deleting a recipient cascades to its message links.
    await prisma.recipient.delete({ where: { id: a } });
    expect(await recipientsOf(messageId)).toEqual([]);
    // Soft-deleted rows are not live content.
    await prisma.message.update({ where: { id: messageId }, data: { deletedAt: new Date() } });
    await prisma.message.update({ where: { id: messageId }, data: { textContent: null } });
    // Memory Vault: create with tags (same transaction), then account deletion cascades everything.
    const tag = await prisma.memoryVaultTag.create({ data: { ownerUserId: userId, name: 'Family', normalizedName: 'family' }, select: { id: true } });
    await prisma.memoryVaultItem.create({ data: { ownerUserId: userId, title: 'T', category: 'OTHER', tags: { create: [{ tagId: tag.id }] } } });
    await prisma.user.delete({ where: { id: userId } });
    expect(await prisma.message.count({ where: { id: messageId } })).toBe(0);
  });

  it('the switch: with the fence disabled an old build can write again (rollback), and re-enabling restores it', async () => {
    const { messageId } = await seed();
    // One transaction: PostgreSQL DDL is transactional, so files running alongside never see the fence off.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('ALTER TABLE "Message" DISABLE TRIGGER for_after_revision_fence');
      await tx.message.update({ where: { id: messageId }, data: { title: 'Rollback build edit' } });
      await tx.$executeRawUnsafe('ALTER TABLE "Message" ENABLE TRIGGER for_after_revision_fence');
    });
    await expect(prisma.message.update({ where: { id: messageId }, data: { title: 'Again' } })).rejects.toThrow(FENCED);
  });

  it('a pooled connection does not carry one transaction’s marks into the next', async () => {
    const { messageId, b } = await seed();
    await prisma.message.update({ where: { id: messageId }, data: { revision: { increment: 1 } } });
    // A later, separate statement on the same pool: no mark survives, so an old-build link change is still refused.
    await expect(prisma.messageRecipient.create({ data: { messageId, recipientId: b } })).rejects.toThrow(FENCED);
  });
});
