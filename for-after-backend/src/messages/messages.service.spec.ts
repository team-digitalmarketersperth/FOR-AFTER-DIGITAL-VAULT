import { isNewNonTextFormat } from './message-versions.js';
import { PAID_FEATURE, paidFeatureError } from '../billing/billing-access.js';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { CreateMessageDto } from './dto/create-message.dto.js';
import { UpdateMessageDto } from './dto/update-message.dto.js';
import type { MediaCleanup } from '../media/media-cleanup.service.js';
import {
  MessagesService,
  TEXT_PREVIEW_MAX,
  textPreview,
} from './messages.service.js';
import type { PaidFeatures } from '../billing/paid-features.service.js';

const sofia = {
  id: 'r1',
  firstName: 'Sofia',
  lastName: 'Smith',
  relationship: 'Daughter',
};
const row = {
  id: 'm1',
  title: 'For Sofia',
  contentType: 'TEXT',
  textContent: 'Fictional text.',
  status: 'DRAFT',
  createdAt: new Date(),
  updatedAt: new Date(),
  recipients: [{ recipient: sofia }],
  versions: [{ version: 1 }],
};

// What lockOwnedDraft's SELECT ... FOR UPDATE returns for an owned DRAFT.
const locked = {
  title: row.title,
  contentType: row.contentType,
  textContent: row.textContent,
  status: 'DRAFT',
  revision: 1,
  createdAt: new Date('2026-10-01T00:00:00Z'),
  updatedAt: new Date('2026-10-02T00:00:00Z'),
};
const v1 = { version: 1, title: row.title, contentType: 'TEXT', textContent: row.textContent };

const noMatch = () =>
  new Prisma.PrismaClientKnownRequestError('No record found', {
    code: 'P2025',
    clientVersion: 'test',
  });

// `owned` = how many of the requested recipients belong to the owner.
const setup = (owned = 1) => {
  const message = {
    create: vi.fn().mockResolvedValue(row),
    findMany: vi.fn().mockResolvedValue([row]),
    findFirst: vi.fn().mockResolvedValue(row),
    update: vi.fn().mockResolvedValue(row),
    findUniqueOrThrow: vi.fn().mockResolvedValue(row),
    count: vi.fn().mockResolvedValue(0),
  };
  const recipient = { count: vi.fn().mockResolvedValue(owned) };
  const messageVersion = {
    findFirst: vi.fn().mockResolvedValue(v1),
    create: vi.fn().mockResolvedValue({}),
  };
  const draftRecovery = { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) };
  // The row lock: an owned DRAFT unless a test says otherwise.
  const $queryRaw = vi.fn().mockResolvedValue([locked]);
  // Trial Step 4: media allowed unless a test turns it off (then assertMedia refuses like the real one).
  const features = {
    mediaAllowed: vi.fn(async () => true),
    mediaRefusal: vi.fn(async (): Promise<ConflictException | null> => null),
    assertMedia: vi.fn(async () => undefined),
  };
  // The media cleanup (file purge); named storage for the assertions below.
  const storage = {
    purge: vi.fn().mockResolvedValue({ purged: 0, failed: 0 }),
  };
  const prisma: Record<string, unknown> = {
    message,
    recipient,
    messageVersion,
    draftRecovery,
    $queryRaw,
    // Readiness S2-004: the assignment set before an update, and its history row.
    messageRecipient: { findMany: vi.fn().mockResolvedValue([]) },
    customerActivity: { create: vi.fn().mockResolvedValue({}) },
  };
  // Array form: run the queries as given. Callback form: the same client as tx.
  prisma.$transaction = vi.fn((arg: unknown) =>
    Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(prisma),
  );
  return {
    message,
    recipient,
    messageVersion,
    draftRecovery,
    $queryRaw,
    storage,
    features,
    service: new MessagesService(
      prisma as unknown as PrismaService,
      storage as unknown as MediaCleanup,
      features as unknown as PaidFeatures,
    ),
  };
};

const ownedBy = (ownerUserId: string, id: string) => ({
  id,
  ownerUserId,
  deletedAt: null,
});
const draft = (ownerUserId: string, id: string) => ({
  ...ownedBy(ownerUserId, id),
  status: 'DRAFT',
});

const create = {
  title: 'For Sofia',
  textContent: 'Fictional text.',
  recipientIds: ['r1'],
};

const uuid1 = '0b7a3f6e-2d4c-4b8a-9f1e-3c5d7e9f1a2b';
const uuid2 = '1c8b4a7f-3e5d-4c9b-8a2f-4d6e8f0a2b3c';
const valid = {
  title: 'For Sofia',
  contentType: 'TEXT',
  textContent: 'I love you.',
  recipientIds: [uuid1],
};

// Same options as the global ValidationPipe.
const withRevision = (cls: { name: string }, body: object) =>
  /^(Update|Save)/.test(cls.name) && !('baseRevision' in body) ? { baseRevision: cls.name.startsWith('Save') ? 0 : 1, ...body } : body;
const errorsFor = async (cls: typeof CreateMessageDto, body: object) =>
  (
    // Readiness S2-004: saves need baseRevision; supplied here unless a test sets or omits it on purpose.
    await validate(plainToInstance(cls, withRevision(cls, body)), {
      whitelist: true,
      forbidNonWhitelisted: true,
    })
  ).map((e) => e.property);

describe('CreateMessageDto', () => {
  it.each([
    valid,
    { ...valid, contentType: undefined },
    // Drafts may be incomplete: media types without text, blank text.
    { title: 'A photo', contentType: 'PHOTO', recipientIds: [uuid1] },
    { title: 'Voice', contentType: 'AUDIO', recipientIds: [uuid1] },
    { ...valid, contentType: 'MIXED' },
    { ...valid, textContent: null },
    { ...valid, textContent: '   ' },
  ])('accepts %o', async (body) => {
    expect(await errorsFor(CreateMessageDto, body)).toEqual([]);
  });

  it('trims outer whitespace but keeps inner formatting', () => {
    const dto = plainToInstance(CreateMessageDto, {
      ...valid,
      textContent: '  Line 1\n\n  Line 2  ',
    });
    expect(dto.textContent).toBe('Line 1\n\n  Line 2');
  });

  it('blank text becomes null (no text)', () => {
    const dto = plainToInstance(CreateMessageDto, {
      ...valid,
      textContent: ' \n ',
    });
    expect(dto.textContent).toBeNull();
  });

  it.each([
    ['title', { title: '   ' }],
    ['title', { title: null }],
    ['title', { title: 'x'.repeat(201) }],
    ['textContent', { textContent: 'x'.repeat(20_001) }],
    ['textContent', { textContent: 42 }],
    ['recipientIds', { recipientIds: [] }],
    ['recipientIds', { recipientIds: null }],
    ['recipientIds', { recipientIds: [uuid1, uuid1] }],
    ['recipientIds', { recipientIds: [uuid1, uuid1.toUpperCase()] }],
    ['recipientIds', { recipientIds: ['not-a-uuid'] }],
    ['ownerUserId', { ownerUserId: uuid2 }],
    ['status', { status: 'RELEASED' }],
    ['somethingElse', { somethingElse: 1 }],
    ['contentType', { contentType: 'DOCUMENT' }],
    ['contentType', { contentType: 'video' }],
    ['contentType', { contentType: 'text' }],
    ['contentType', { contentType: null }],
  ])('rejects %s in %o', async (field, patch) => {
    expect(await errorsFor(CreateMessageDto, { ...valid, ...patch })).toContain(
      field,
    );
  });
});

describe('UpdateMessageDto', () => {
  const errors = (body: object) =>
    errorsFor(UpdateMessageDto as typeof CreateMessageDto, body);

  it('accepts partial bodies', async () => {
    expect(await errors({})).toEqual([]);
    expect(await errors({ title: 'New' })).toEqual([]);
    expect(await errors({ recipientIds: [uuid1, uuid2] })).toEqual([]);
    // VIDEO since Phase 12.
    for (const contentType of ['TEXT', 'PHOTO', 'AUDIO', 'VIDEO', 'MIXED']) {
      expect(await errors({ contentType })).toEqual([]);
    }
    expect(await errors({ textContent: null })).toEqual([]);
  });

  it('missing textContent stays undefined (unchanged); null clears', () => {
    const cls = UpdateMessageDto as typeof CreateMessageDto;
    expect(plainToInstance(cls, { title: 'x' }).textContent).toBeUndefined();
    expect(plainToInstance(cls, { textContent: null }).textContent).toBeNull();
  });

  it.each([
    ['title', { title: null }],
    ['contentType', { contentType: null }],
    ['recipientIds', { recipientIds: [] }],
    ['recipientIds', { recipientIds: null }],
    ['recipientIds', { recipientIds: [uuid1, uuid1] }],
    ['status', { status: 'RELEASED' }],
    ['ownerUserId', { ownerUserId: uuid2 }],
    ['contentType', { contentType: 'DOCUMENT' }],
  ])('rejects %s in %o', async (field, body) => {
    expect(await errors(body)).toContain(field);
  });
});

describe('MessagesService', () => {
  it('create: owner from the argument, always DRAFT + TEXT, one nested (transactional) write', async () => {
    const { message, service } = setup();
    await service.create('owner-a', {
      ...create,
      // Smuggled fields (the ValidationPipe rejects these first in HTTP).
      ...({ ownerUserId: 'owner-b', status: 'RELEASED' } as object),
    });
    expect(message.create).toHaveBeenCalledTimes(1);
    const { data } = message.create.mock.calls[0][0];
    expect(data).toEqual({
      ownerUserId: 'owner-a',
      title: 'For Sofia',
      textContent: 'Fictional text.',
      contentType: 'TEXT',
      privateNote: null,
      status: 'DRAFT',
      recipients: { create: [{ recipientId: 'r1' }] },
      // Version 1 is written with the message (explicit save = checkpoint).
      versions: {
        create: {
          version: 1,
          reason: 'CREATED',
          title: 'For Sofia',
          contentType: 'TEXT',
          textContent: 'Fictional text.',
        },
      },
    });
  });

  it('create clears only the new-message autosave it names, in the same transaction', async () => {
    const { draftRecovery, service } = setup();
    await service.create('owner-a', { ...create, recoveryDraftKey: 'k1' });
    expect(draftRecovery.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'owner-a', type: 'NEW_MESSAGE', key: 'k1' },
    });
  });

  it.each(['PHOTO', 'AUDIO', 'MIXED'] as const)(
    'create %s draft without media or text',
    async (contentType) => {
      const { message, service } = setup();
      await service.create('owner-a', {
        title: 'Draft',
        contentType,
        recipientIds: ['r1'],
      });
      const { data } = message.create.mock.calls[0][0];
      expect(data).toMatchObject({ contentType, textContent: null });
      expect(data.status).toBe('DRAFT');
    },
  );

  it('create with several owned recipients assigns each once', async () => {
    const { message, recipient, service } = setup(2);
    await service.create('owner-a', { ...create, recipientIds: ['r1', 'r2'] });
    expect(recipient.count).toHaveBeenCalledWith({
      where: {
        id: { in: ['r1', 'r2'] },
        ownerUserId: 'owner-a',
        deletedAt: null,
      },
    });
    expect(message.create.mock.calls[0][0].data.recipients.create).toEqual([
      { recipientId: 'r1' },
      { recipientId: 'r2' },
    ]);
  });

  // Another owner's, deleted and unknown recipients all fail the owner-scoped
  // count, so none is created and the error is the same generic 400.
  it.each([
    ['another user’s recipient', ['r-john'], 0],
    ['a deleted recipient', ['r-deleted'], 0],
    ['an unknown recipient', ['r-missing'], 0],
    ['a mix of own and foreign', ['r1', 'r-john'], 1],
  ])('create rejects %s without writing', async (_, recipientIds, owned) => {
    const { message, service } = setup(owned);
    await expect(
      service.create('owner-a', { ...create, recipientIds }),
    ).rejects.toThrow(
      new BadRequestException('One or more recipients are invalid.'),
    );
    expect(message.create).not.toHaveBeenCalled();
  });

  it('lists one page of the owner’s live messages, newest first, as summaries', async () => {
    const { message, service } = setup();
    const { createdAt: _, versions: __, ...summaryRow } = row;
    message.findMany.mockResolvedValue([summaryRow]);
    message.count.mockResolvedValue(30);
    const res = await service.findPageForOwner('owner-a', 2, 10);
    const where = { ownerUserId: 'owner-a', deletedAt: null };
    const args = message.findMany.mock.calls[0][0];
    expect(args).toMatchObject({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 10,
      take: 10,
    });
    expect(message.count).toHaveBeenCalledWith({ where });
    for (const hidden of [
      'ownerUserId',
      'deletedAt',
      'mediaAssets',
      'createdAt',
    ]) {
      expect(args.select).not.toHaveProperty(hidden);
    }
    expect(res.pagination).toEqual({ page: 2, limit: 10, total: 30, pages: 3 });
    expect(res.items[0]).toEqual({
      id: 'm1',
      title: 'For Sofia',
      contentType: 'TEXT',
      status: 'DRAFT',
      updatedAt: expect.any(Date),
      textPreview: 'Fictional text.',
      recipients: [sofia],
    });
    expect(res.items[0]).not.toHaveProperty('textContent');
  });

  it('textPreview keeps short text, cuts long text without splitting emoji', () => {
    expect(textPreview(null)).toBeNull();
    expect(textPreview('Short.')).toBe('Short.');
    const exact = 'a'.repeat(TEXT_PREVIEW_MAX);
    expect(textPreview(exact)).toBe(exact);
    expect(textPreview('a'.repeat(TEXT_PREVIEW_MAX + 1))).toBe(`${exact}…`);
    // 200 emoji = 400 code units but 200 characters: not cut.
    const emoji = '💛'.repeat(TEXT_PREVIEW_MAX);
    expect(textPreview(emoji)).toBe(emoji);
    expect(textPreview(`${emoji}x`)).toBe(`${emoji}…`);
  });

  it('findOwnedById is owner-scoped and returns a safe shape', async () => {
    const { message, service } = setup();
    const res = await service.findOwnedById('owner-a', 'm1');
    const { where, select } = message.findFirst.mock.calls[0][0];
    expect(where).toEqual(ownedBy('owner-a', 'm1'));
    expect(select).not.toHaveProperty('ownerUserId');
    expect(select).not.toHaveProperty('deletedAt');
    expect(res).not.toHaveProperty('ownerUserId');
    expect(res).not.toHaveProperty('deletedAt');
    expect(res.recipients).toEqual([sofia]);
  });

  it('findOwnedById: another owner’s or a deleted message is 404', async () => {
    const { message, service } = setup();
    message.findFirst.mockResolvedValue(null);
    await expect(service.findOwnedById('owner-b', 'm1')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('update title/text locks the owned DRAFT row first, then writes', async () => {
    const { message, recipient, $queryRaw, service } = setup();
    await service.update('owner-a', 'm1', { baseRevision: 1,
      title: 'New',
      textContent: 'New text',
    });
    // SELECT ... WHERE id = $1 AND ownerUserId = $2 AND deletedAt IS NULL FOR UPDATE
    const [sql, ...values] = $queryRaw.mock.calls[0];
    expect(sql.join('?')).toMatch(/"ownerUserId" = \?::uuid AND "deletedAt" IS NULL\s+FOR UPDATE/);
    expect(values).toEqual(['m1', 'owner-a']);
    const { where, data } = message.update.mock.calls[0][0];
    expect(where).toEqual({ id: 'm1' });
    expect(data).toEqual({
      title: 'New',
      textContent: 'New text',
      recipients: undefined,
      revision: { increment: 1 },
    });
    expect(recipient.count).not.toHaveBeenCalled();
  });

  it('Readiness S2-004: a save based on an older revision is refused under the lock and writes nothing', async () => {
    const { message, service } = setup();
    await expect(service.update('owner-a', 'm1', { baseRevision: 0 + 2, title: 'Stale' })).rejects.toMatchObject({
      response: { code: 'STALE_EDIT' },
    });
    expect(message.update).not.toHaveBeenCalled();
  });

  it.each([
    ['TEXT → PHOTO', 'PHOTO'],
    ['PHOTO → AUDIO', 'AUDIO'],
    ['AUDIO → MIXED', 'MIXED'],
  ] as const)(
    'update changes contentType %s and never touches media',
    async (_, contentType) => {
      const { message, service } = setup();
      await service.update('owner-a', 'm1', { baseRevision: 1, contentType });
      const { data } = message.update.mock.calls[0][0];
      expect(data.contentType).toBe(contentType);
      expect(data).not.toHaveProperty('mediaAssets');
      expect(data.textContent).toBeUndefined();
    },
  );

  it('update: textContent null clears, missing leaves it unchanged', async () => {
    const { message, service } = setup();
    await service.update('owner-a', 'm1', { baseRevision: 1, textContent: null });
    expect(message.update.mock.calls[0][0].data.textContent).toBeNull();
    await service.update('owner-a', 'm1', { baseRevision: 1, title: 'Only title' });
    const { data } = message.update.mock.calls[1][0];
    expect(data.textContent).toBeUndefined();
    expect(data.contentType).toBeUndefined();
  });

  it('update replaces assignments in the same write', async () => {
    const { message, service } = setup(2);
    await service.update('owner-a', 'm1', { baseRevision: 1, recipientIds: ['r1', 'r2'] });
    expect(message.update.mock.calls[0][0].data.recipients).toEqual({
      deleteMany: {},
      create: [{ recipientId: 'r1' }, { recipientId: 'r2' }],
    });
  });

  it('update with an invalid recipient changes nothing', async () => {
    const { message, service } = setup(0);
    await expect(
      service.update('owner-a', 'm1', { baseRevision: 1, recipientIds: ['r-john'] }),
    ).rejects.toThrow(BadRequestException);
    expect(message.update).not.toHaveBeenCalled();
  });

  it('cross-user update and delete are 404', async () => {
    const { message, $queryRaw, service } = setup();
    $queryRaw.mockResolvedValue([]);
    message.update.mockRejectedValue(noMatch());
    await expect(
      service.update('owner-b', 'm1', { baseRevision: 1, title: 'X' }),
    ).rejects.toThrow(NotFoundException);
    await expect(service.remove('owner-b', 'm1')).rejects.toThrow(
      NotFoundException,
    );
    expect(message.count).toHaveBeenCalledWith({
      where: ownedBy('owner-b', 'm1'),
    });
  });

  it('an owned message that is not DRAFT is 409 on update and delete', async () => {
    const { message, $queryRaw, service } = setup();
    $queryRaw.mockResolvedValue([{ ...locked, status: 'SCHEDULED' }]);
    message.update.mockRejectedValue(noMatch());
    message.count.mockResolvedValue(1);
    await expect(
      service.update('owner-a', 'm1', { baseRevision: 1, title: 'X' }),
    ).rejects.toThrow(ConflictException);
    await expect(service.remove('owner-a', 'm1')).rejects.toThrow(
      ConflictException,
    );
  });

  it('remove soft-deletes an owned draft and its live media in one write', async () => {
    const { message, storage, service } = setup();
    message.update.mockResolvedValue({ mediaAssets: [] });
    await service.remove('owner-a', 'm1');
    const { where, data, select } = message.update.mock.calls[0][0];
    expect(where).toEqual(draft('owner-a', 'm1'));
    const deletedAt = data.deletedAt;
    expect(deletedAt).toBeInstanceOf(Date);
    expect(data.mediaAssets).toEqual({
      updateMany: { where: { deletedAt: null }, data: { deletedAt } },
    });
    expect(select.mediaAssets.where).toEqual({ deletedAt });
    expect(storage.purge).toHaveBeenCalledWith('mediaAsset', []);
  });

  it('remove purges exactly the media it hid', async () => {
    const { message, storage, service } = setup();
    const hidden = [
      { id: 'p1', storageKey: '/for-after/u/messages/m1/photo/p1.jpg' },
      { id: 'a1', storageKey: '/for-after/u/messages/m1/audio/a1.mp3' },
    ];
    message.update.mockResolvedValue({ mediaAssets: hidden });
    await expect(service.remove('owner-a', 'm1')).resolves.toBeUndefined();
    expect(storage.purge).toHaveBeenCalledWith('mediaAsset', hidden);
  });

  it('remove of a missing/foreign/non-draft message touches no storage', async () => {
    const { message, storage, service } = setup();
    message.update.mockRejectedValue(noMatch());
    await expect(service.remove('owner-a', 'm1')).rejects.toThrow(
      NotFoundException,
    );
    expect(storage.purge).not.toHaveBeenCalled();
  });

  it('does not turn unexpected database errors into 404s', async () => {
    const { message, service } = setup();
    message.update.mockRejectedValue(new Error('boom'));
    await expect(service.remove('owner-a', 'm1')).rejects.toThrow('boom');
    message.create.mockRejectedValue(new Error('boom'));
    await expect(service.create('owner-a', create)).rejects.toThrow('boom');
    expect(message.count).not.toHaveBeenCalled();
  });
});

describe('MessagesService formats (Trial Step 4)', () => {
  const create = (contentType?: 'TEXT' | 'PHOTO' | 'AUDIO' | 'VIDEO' | 'MIXED') => ({ title: 'T', textContent: 'x', recipientIds: ['r1'], contentType });

  it.each([undefined, 'TEXT'] as const)('create %s: text needs no paid access', async (contentType) => {
    const t = setup();
    await t.service.create('owner-a', create(contentType));
    expect(t.features.assertMedia).not.toHaveBeenCalled();
  });

  it.each(['PHOTO', 'AUDIO', 'VIDEO', 'MIXED'] as const)('create %s: refused (PAID_FEATURE) before anything is written', async (contentType) => {
    const t = setup();
    t.features.assertMedia.mockRejectedValue(paidFeatureError());
    const err = await t.service.create('owner-a', create(contentType)).catch((e: unknown) => e);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: PAID_FEATURE });
    expect(t.message.create).not.toHaveBeenCalled();
  });

  it('update: text-only edits and keeping the current (non-text) format are never checked; nothing attached changes', async () => {
    const t = setup();
    t.$queryRaw.mockResolvedValue([{ ...locked, contentType: 'PHOTO' }]);
    await t.service.update('owner-a', 'm1', { baseRevision: 1, textContent: 'New words' });
    await t.service.update('owner-a', 'm1', { baseRevision: 1, contentType: 'PHOTO', title: 'Renamed' });
    await t.service.update('owner-a', 'm1', { baseRevision: 1, contentType: 'TEXT' });
    expect(t.features.assertMedia).not.toHaveBeenCalled();
    for (const [{ data }] of t.message.update.mock.calls) expect(data).not.toHaveProperty('mediaAssets');
  });

  it('update to a different non-text format is checked under the row lock; refused writes nothing', async () => {
    const t = setup();
    t.features.assertMedia.mockRejectedValue(paidFeatureError());
    await expect(t.service.update('owner-a', 'm1', { baseRevision: 1, contentType: 'AUDIO' })).rejects.toThrow(ConflictException);
    expect(t.features.assertMedia).toHaveBeenCalledWith('owner-a', ['AUDIO'], expect.anything());
    expect(t.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(t.features.assertMedia.mock.invocationCallOrder[0]);
    expect(t.message.update).not.toHaveBeenCalled();
  });

  it('isNewNonTextFormat: only a switch to a non-text format the message does not have', () => {
    expect(isNewNonTextFormat(undefined, 'TEXT')).toBe(false);
    expect(isNewNonTextFormat('TEXT', 'PHOTO')).toBe(false);
    expect(isNewNonTextFormat('PHOTO', 'PHOTO')).toBe(false);
    expect(isNewNonTextFormat('PHOTO', 'TEXT')).toBe(true);
    expect(isNewNonTextFormat('MIXED', 'PHOTO')).toBe(true);
  });
});

describe('MessagesService version checkpoints (explicit save only)', () => {
  it('a changed title/text becomes the next version, EDITED', async () => {
    const { message, messageVersion, service } = setup();
    message.update.mockResolvedValue({ ...row, textContent: 'New text' });
    await service.update('owner-a', 'm1', { baseRevision: 1, textContent: 'New text' });
    expect(messageVersion.create).toHaveBeenCalledTimes(1);
    expect(messageVersion.create.mock.calls[0][0].data).toEqual({
      messageId: 'm1',
      version: 2,
      reason: 'EDITED',
      title: 'For Sofia',
      contentType: 'TEXT',
      textContent: 'New text',
    });
  });

  it('a save that changes nothing versioned (same text, recipients only) writes no version', async () => {
    const { messageVersion, service } = setup(2);
    await service.update('owner-a', 'm1', { baseRevision: 1, recipientIds: ['r1', 'r2'] });
    await service.update('owner-a', 'm1', { baseRevision: 1, textContent: row.textContent });
    expect(messageVersion.create).not.toHaveBeenCalled();
  });

  it('a message from before version history keeps its old content as version 1 first', async () => {
    const { message, messageVersion, service } = setup();
    messageVersion.findFirst.mockResolvedValue(null);
    message.update.mockResolvedValue({ ...row, title: 'Renamed' });
    await service.update('owner-a', 'm1', { baseRevision: 1, title: 'Renamed' });
    const [baseline, edit] = messageVersion.create.mock.calls.map((c) => c[0].data);
    expect(baseline).toEqual({
      messageId: 'm1',
      version: 1,
      // updatedAt is a day after createdAt: it had been edited before.
      reason: 'EDITED',
      createdAt: locked.updatedAt,
      title: 'For Sofia',
      contentType: 'TEXT',
      textContent: 'Fictional text.',
    });
    expect(edit).toMatchObject({ version: 2, reason: 'EDITED', title: 'Renamed' });
  });

  it("an explicit save clears this message's autosave", async () => {
    const { draftRecovery, service } = setup();
    await service.update('owner-a', 'm1', { baseRevision: 1, title: 'New' });
    expect(draftRecovery.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'owner-a', type: 'MESSAGE', key: 'm1' },
    });
  });

  it('a rejected save (not DRAFT) writes no version and keeps the autosave', async () => {
    const { $queryRaw, messageVersion, draftRecovery, service } = setup();
    $queryRaw.mockResolvedValue([{ ...locked, status: 'RELEASED' }]);
    await expect(service.update('owner-a', 'm1', { baseRevision: 1, title: 'X' })).rejects.toThrow(ConflictException);
    expect(messageVersion.create).not.toHaveBeenCalled();
    expect(draftRecovery.deleteMany).not.toHaveBeenCalled();
  });
});
