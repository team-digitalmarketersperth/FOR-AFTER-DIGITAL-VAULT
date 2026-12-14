import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { execFile } from 'node:child_process';
import session from 'express-session';
import pg from 'pg';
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

// Readiness S2-004 cutover/rollback rehearsal for the revision fence, driven through the real operational tool
// (scripts/ops/revision-fence.mjs) on real PostgreSQL. "Old build" writes are the exact shape the previous release
// issues: content changed, `revision` untouched, `updatedAt` set by Prisma. Fictional people only. The tool switches
// the fence for the whole database: run this file on its own.
const DB = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
const tool = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(process.execPath, ['scripts/ops/revision-fence.mjs', ...args, '--confirm', DB], { env: process.env }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
    ),
  );
const FENCED = /for_after_revision_fence/;

describe('Revision fence cutover and rollback rehearsal (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let raw: pg.Client;
  const email = `fencecut.${Date.now()}@example.test`;
  const password = 'StrongPassword123!';
  let ann: ReturnType<typeof request.agent>;
  const api = (p: string) => `/api/v1${p}`;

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
    raw = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await raw.connect();
    expect((await tool('status')).out).toContain('8/8 fence triggers enabled');
  });

  afterAll(async () => {
    await raw?.query('ROLLBACK').catch(() => undefined);
    // Leave the fence on whatever happened above.
    await tool('on', '--since', new Date().toISOString());
    await raw?.end();
    await prisma?.user.deleteMany({ where: { email } });
    await app?.close();
  });

  const draft = async () => {
    const r = (await ann.post(api('/recipients')).send({ firstName: 'Sofia', lastName: 'Test', relationship: 'Friend' }).expect(201)).body.id as string;
    return (await ann.post(api('/messages')).send({ title: 'For you', contentType: 'TEXT', textContent: 'Hello.', recipientIds: [r] }).expect(201)).body as {
      id: string;
      revision: number;
    };
  };
  const oldBuildEdit = (client: pg.Client, id: string, title: string) =>
    client.query(`UPDATE "Message" SET title = $2, "updatedAt" = now() WHERE id = $1`, [id, title]);
  const activityIds = async () => (await prisma.customerActivity.findMany({ where: { user: { email } }, select: { id: true } })).map((a) => a.id);

  it('cutover: switching the fence on waits for an in-flight old-build write, and refuses every later one', async () => {
    const m = await draft();
    const since = new Date(Date.now() - 1000).toISOString();
    expect((await tool('off')).out).toContain('0/8 fence triggers enabled');
    await raw.query('BEGIN');
    await oldBuildEdit(raw, m.id, 'Old build, in flight');
    let settled = false;
    const enabling = tool('on', '--since', since).then((r) => ((settled = true), r));
    await new Promise((r) => setTimeout(r, 1500));
    expect(settled).toBe(false); // blocked behind the open write: no window where an unfenced write slips past
    await raw.query('COMMIT');
    const on = await enabling;
    expect(on.code).toBe(0);
    expect(on.out).toContain('8/8 fence triggers enabled');
    // The in-flight write landed before the fence and was then marked changed.
    expect(await prisma.message.findUniqueOrThrow({ where: { id: m.id }, select: { title: true, revision: true } })).toEqual({
      title: 'Old build, in flight',
      revision: m.revision + 1,
    });
    await expect(oldBuildEdit(raw, m.id, 'Old build, after')).rejects.toThrow(FENCED);
    const stale = await ann.patch(api(`/messages/${m.id}`)).send({ baseRevision: m.revision, title: 'Stale tab' }).expect(409);
    expect(stale.body).toMatchObject({ code: 'STALE_EDIT' });
  });

  it('rollback window: old-build edits do not advance revision; on --since marks them, so a stale client cannot overwrite them; history kept', async () => {
    const m = await draft();
    const historyBefore = await activityIds();
    expect(historyBefore.length).toBeGreaterThan(0);
    const since = new Date(Date.now() - 1000).toISOString();
    expect((await tool('off')).code).toBe(0);
    await oldBuildEdit(raw, m.id, 'Edited by the old build');
    // The gap the roll-forward step closes: the old build changed content at the same revision.
    expect((await prisma.message.findUniqueOrThrow({ where: { id: m.id }, select: { revision: true } })).revision).toBe(m.revision);
    expect((await tool('on', '--since', since)).out).toMatch(/bumped Message: [1-9]/);
    const stale = await ann.patch(api(`/messages/${m.id}`)).send({ baseRevision: m.revision, title: 'Tab opened before the rollback' }).expect(409);
    expect(stale.body).toMatchObject({ code: 'STALE_EDIT' });
    const now = (await ann.get(api(`/messages/${m.id}`)).expect(200)).body as { title: string; revision: number };
    expect(now).toMatchObject({ title: 'Edited by the old build', revision: m.revision + 1 });
    await ann.patch(api(`/messages/${m.id}`)).send({ baseRevision: now.revision, title: 'Reviewed, then saved' }).expect(200);
    // Activity history: nothing from before the cycle was removed.
    expect(await activityIds()).toEqual(expect.arrayContaining(historyBefore));
  });

  it('the tool refuses without the database name, and on without --since', async () => {
    const noConfirm = await new Promise<number>((resolve) =>
      execFile(process.execPath, ['scripts/ops/revision-fence.mjs', 'off'], { env: process.env }, (err) => resolve(err ? 2 : 0)),
    );
    expect(noConfirm).toBe(2);
    expect((await tool('on')).code).toBe(2);
    expect((await tool('status')).out).toContain('8/8 fence triggers enabled');
  });
});
