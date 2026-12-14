import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import session from 'express-session';
import request from 'supertest';
import { FakeMalwareScanner } from './fake-malware-scanner.js';
import { FakeMediaStorage } from './fake-media-storage.js';
import { verifyEmail } from './verify-email.js';
import { ActivityModule } from '../src/activity/activity.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { DraftRecoveryModule } from '../src/draft-recovery/draft-recovery.module.js';
import { MalwareScanner } from '../src/media/scanner/malware-scanner.service.js';
import { MediaStorage } from '../src/media/storage/media-storage.service.js';
import { MemoryVaultModule } from '../src/memory-vault/memory-vault.module.js';
import { MessagesModule } from '../src/messages/messages.module.js';
import { MyStoryModule } from '../src/my-story/my-story.module.js';
import { MyWishesModule } from '../src/my-wishes/my-wishes.module.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { TrustedContactsModule } from '../src/trusted-contacts/trusted-contacts.module.js';

// Production Readiness S2-004 regression: a save from a stale editor (another tab or device) is refused with
// 409 STALE_EDIT and writes nothing; it never silently restores a removed recipient or older details. Real HTTP and
// PostgreSQL; media fakes only because Memory Vault's module needs them. Fictional people only.
describe('S2-004 Stale edits are refused, never merged (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  const run = Date.now();
  const email = `s2msg.${run}@example.test`;
  const password = 'StrongPassword123!';
  let ann: ReturnType<typeof request.agent>;
  const api = (p: string) => `/api/v1${p}`;
  const base = api('/messages');
  const ids = (body: { recipients: { id: string }[] }) => body.recipients.map((r) => r.id).sort();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        PrismaModule,
        AuthModule,
        RecipientsModule,
        MessagesModule,
        TrustedContactsModule,
        MemoryVaultModule,
        MyStoryModule,
        MyWishesModule,
        DraftRecoveryModule,
        ActivityModule,
      ],
    })
      .overrideProvider(MediaStorage)
      .useValue(new FakeMediaStorage())
      .overrideProvider(MalwareScanner)
      .useValue(new FakeMalwareScanner())
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    await request(app.getHttpServer()).post(api('/auth/register')).send({ email, password, firstName: 'Ann', lastName: 'Test' }).expect(202);
    await verifyEmail(email);
    ann = request.agent(app.getHttpServer());
    await ann.post(api('/auth/login')).send({ email, password }).expect(200);
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email } });
    await app?.close();
  });

  const recipient = async (firstName: string) =>
    (await ann.post(api('/recipients')).send({ firstName, lastName: 'Test', relationship: 'Friend' }).expect(201)).body.id as string;
  const draft = async (recipientIds: string[]) =>
    (await ann.post(base).send({ title: 'For you', contentType: 'TEXT', textContent: 'Hello.', recipientIds }).expect(201)).body as {
      id: string;
      revision: number;
      title: string;
      contentType: string;
      recipients: { id: string }[];
    };

  it('tab B, opened before tab A removed a recipient, saves a typo fix → 409 STALE_EDIT, nothing written, the removal stands', async () => {
    const keep = await recipient('Keep');
    const removed = await recipient('Removed');
    const { id } = await draft([keep, removed]);
    const loaded = (await ann.get(`${base}/${id}`).expect(200)).body; // both tabs loaded this
    const a = await ann.patch(`${base}/${id}`).send({ baseRevision: loaded.revision, recipientIds: [keep] }).expect(200);
    expect(a.body.revision).toBe(loaded.revision + 1);
    const stale = await ann.patch(`${base}/${id}`).send({
      baseRevision: loaded.revision,
      title: loaded.title,
      contentType: loaded.contentType,
      textContent: 'Hello!',
      recipientIds: ids(loaded),
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'STALE_EDIT' });
    const now = (await ann.get(`${base}/${id}`).expect(200)).body;
    expect({ recipients: ids(now), text: now.textContent, revision: now.revision }).toEqual({ recipients: [keep], text: 'Hello.', revision: a.body.revision });
    // After reloading (the current revision), the fix applies.
    await ann.patch(`${base}/${id}`).send({ baseRevision: now.revision, textContent: 'Hello!', recipientIds: [keep] }).expect(200);
  });

  it('simultaneous saves from the same revision: exactly one applies, the other is 409 (repeated)', async () => {
    const r = await recipient('Race');
    for (let i = 0; i < 5; i++) {
      const m = await draft([r]);
      const res = await Promise.all([
        ann.patch(`${base}/${m.id}`).send({ baseRevision: m.revision, textContent: 'Tab one.' }),
        ann.patch(`${base}/${m.id}`).send({ baseRevision: m.revision, textContent: 'Tab two.' }),
      ]);
      expect(res.map((x) => x.status).sort((x, y) => x - y)).toEqual([200, 409]);
      const winner = res.find((x) => x.status === 200)!.body.textContent;
      expect((await ann.get(`${base}/${m.id}`).expect(200)).body).toMatchObject({ textContent: winner, revision: m.revision + 1 });
    }
  });

  it('an old client without baseRevision is refused (400) and nothing changes', async () => {
    const m = await draft([await recipient('Old')]);
    const res = await ann.patch(`${base}/${m.id}`).send({ textContent: 'From a tab opened before the update.' }).expect(400);
    expect(JSON.stringify(res.body)).toMatch(/reload the page/);
    expect((await ann.get(`${base}/${m.id}`).expect(200)).body).toMatchObject({ textContent: 'Hello.', revision: m.revision });
  });

  it('recipient changes are recorded in Recent changes (ids only) and bump the revision; versions still hold no recipients', async () => {
    const a = await recipient('A');
    const b = await recipient('B');
    const m = await draft([a]);
    const res = await ann.patch(`${base}/${m.id}`).send({ baseRevision: m.revision, recipientIds: [a, b] }).expect(200);
    // Same set again: a save, but no recipient-change row.
    await ann.patch(`${base}/${m.id}`).send({ baseRevision: res.body.revision, recipientIds: [b, a] }).expect(200);
    const rows = await prisma.customerActivity.findMany({ where: { entityId: m.id, type: 'MESSAGE_RECIPIENTS_CHANGED' } });
    expect(rows).toHaveLength(1);
    const feed = (await ann.get(api('/users/me/activity')).expect(200)).body;
    expect(JSON.stringify(feed)).toContain('MESSAGE_RECIPIENTS_CHANGED');
    expect(JSON.stringify(feed)).not.toContain('Hello.'); // no message content in history
    expect(JSON.stringify((await ann.get(`${base}/${m.id}/versions`).expect(200)).body)).not.toContain(b);
  });

  it('autosave and draft recovery do not move the revision; a manual save after autosaves applies; a restore makes older tabs stale', async () => {
    const m = await draft([await recipient('Auto')]);
    const url = api(`/users/me/drafts/MESSAGE/${m.id}`);
    await ann.put(url).send({ payload: { title: 'For you', contentType: 'TEXT', textContent: 'Autosaved 1' }, baseRevision: String(m.revision) }).expect(200);
    await ann.put(url).send({ payload: { title: 'For you', contentType: 'TEXT', textContent: 'Autosaved 2' }, baseRevision: String(m.revision) }).expect(200);
    expect((await ann.get(`${base}/${m.id}`).expect(200)).body.revision).toBe(m.revision);
    const saved = await ann.patch(`${base}/${m.id}`).send({ baseRevision: m.revision, textContent: 'Autosaved 2' }).expect(200);
    expect(await prisma.draftRecovery.count({ where: { key: m.id } })).toBe(0); // the save replaced the autosave
    // Restoring an earlier version is a change too: a tab still holding the pre-restore revision is stale.
    const versions = (await ann.get(`${base}/${m.id}/versions`).expect(200)).body as { id: string; version: number }[];
    const first = (Array.isArray(versions) ? versions : (versions as { items: { id: string; version: number }[] }).items).find((v) => v.version === 1)!;
    await ann.post(`${base}/${m.id}/versions/${first.id}/restore`).expect((r) => expect([200, 201]).toContain(r.status));
    await ann.patch(`${base}/${m.id}`).send({ baseRevision: saved.body.revision, textContent: 'Stale after restore' }).expect(409);
  });

  it('recipient details: a stale tab cannot put back an old email address', async () => {
    const id = (await ann.post(api('/recipients')).send({ firstName: 'Rosa', email: `rosa.old.${run}@example.test` }).expect(201)).body;
    await ann.patch(api(`/recipients/${id.id}`)).send({ baseRevision: id.revision, email: `rosa.new.${run}@example.test` }).expect(200);
    const stale = await ann.patch(api(`/recipients/${id.id}`)).send({ baseRevision: id.revision, firstName: 'Rosa', email: `rosa.old.${run}@example.test` });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_EDIT');
    expect((await ann.get(api(`/recipients/${id.id}`)).expect(200)).body.email).toBe(`rosa.new.${run}@example.test`);
  });

  it('Trusted Contact details: a stale tab cannot put back an old email address', async () => {
    const c = (await ann.post(api('/trusted-contacts')).send({ firstName: 'Tom', email: `tom.old.${run}@example.test` }).expect(201)).body;
    await ann.patch(api(`/trusted-contacts/${c.id}`)).send({ baseRevision: c.revision, email: `tom.new.${run}@example.test` }).expect(200);
    const stale = await ann.patch(api(`/trusted-contacts/${c.id}`)).send({ baseRevision: c.revision, email: `tom.old.${run}@example.test` });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_EDIT');
    expect((await ann.get(api(`/trusted-contacts/${c.id}`)).expect(200)).body.email).toBe(`tom.new.${run}@example.test`);
    // Clearing the only contact method is still a 400, and a missing contact still a 404 (not a conflict).
    const now = (await ann.get(api(`/trusted-contacts/${c.id}`)).expect(200)).body;
    await ann.patch(api(`/trusted-contacts/${c.id}`)).send({ baseRevision: now.revision, email: null }).expect(400);
    await ann.patch(api('/trusted-contacts/00000000-0000-4000-8000-000000000000')).send({ baseRevision: 1, firstName: 'X' }).expect(404);
  });

  it('Memory Vault: a stale save writes nothing, tags included', async () => {
    const mem = (await ann.post(api('/memory-vault')).send({ title: 'Trip', category: 'TRAVEL', textContent: 'v1', tags: ['Old'] }).expect(201)).body;
    await ann.patch(api(`/memory-vault/${mem.id}`)).send({ baseRevision: mem.revision, textContent: 'v2' }).expect(200);
    const stale = await ann.patch(api(`/memory-vault/${mem.id}`)).send({ baseRevision: mem.revision, textContent: 'v1 edited', tags: ['StaleTag'] });
    expect(stale.status).toBe(409);
    const now = (await ann.get(api(`/memory-vault/${mem.id}`)).expect(200)).body;
    expect(now.textContent).toBe('v2');
    expect(now.tags.map((t: { name: string }) => t.name)).toEqual(['Old']);
    expect(await prisma.memoryVaultTag.count({ where: { name: 'StaleTag' } })).toBe(0);
  });

  it('My Story and My Wishes: a stale answer save is refused; the first save of a new answer names 0', async () => {
    for (const path of [api('/my-story/prompts/values.guiding-values/response'), api('/my-wishes/prompts/ceremony.style/response')]) {
      const first = (await ann.put(path).send({ baseRevision: 0, textContent: 'First words.' }).expect(200)).body;
      expect(first.revision).toBe(1);
      await ann.put(path).send({ baseRevision: 0, textContent: 'A second tab, also new.' }).expect(409);
      const second = (await ann.put(path).send({ baseRevision: 1, textContent: 'Edited.' }).expect(200)).body;
      expect(second.revision).toBe(2);
      await ann.put(path).send({ baseRevision: 1, textContent: 'Stale.' }).expect(409);
      expect((await ann.get(path.replace(/\/response$/, '')).expect(200)).body.response.textContent).toBe('Edited.');
    }
  });
});
