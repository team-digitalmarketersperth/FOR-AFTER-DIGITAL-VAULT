import { ConfigModule, ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import argon2 from 'argon2';
import session from 'express-session';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { inflateRawSync } from 'node:zlib';
import request from 'supertest';
import { AuthModule } from '../src/auth/auth.module.js';
import { BillingModule } from '../src/billing/billing.module.js';
import { configureApp } from '../src/config/app.setup.js';
import { ContentExportModule } from '../src/content-export/content-export.module.js';
import { ContentExportService, MAX_DOWNLOADS, PART_BYTES, zipPath } from '../src/content-export/content-export.service.js';
import { EmailProvider } from '../src/email/email-provider.js';
import { MediaStorage } from '../src/media/storage/media-storage.service.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { RecipientsModule } from '../src/recipients/recipients.module.js';
import { RedisModule } from '../src/redis/redis.module.js';
import { RedisService } from '../src/redis/redis.service.js';
import { FakeEmailProvider } from './fake-email.js';
import { FakeMediaStorage } from './fake-media-storage.js';

// "Download your content" on real HTTP, PostgreSQL and Redis with a fake bucket. The owner has no plan (read-only access)
// throughout. Fictional people.
describe('Content export (e2e)', () => {
  type Agent = ReturnType<typeof request.agent>;
  const run = Date.now();
  const password = 'StrongPassword123!';
  const storage = new FakeMediaStorage();
  const email = new FakeEmailProvider();
  const url = '/api/v1/users/me/content-export';
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let owner: { id: string; agent: Agent };
  let other: { id: string; agent: Agent };
  let messageId: string;
  let recipientId: string;
  const files: Record<string, string> = {};

  /** Reads a ZIP the way an unzip program does: from its central directory. */
  const unzip = (zip: Buffer) => {
    const out = new Map<string, Buffer>();
    let at = zip.readUInt32LE(zip.lastIndexOf(Buffer.from('504b0506', 'hex')) + 16);
    while (zip.readUInt32LE(at) === 0x02014b50) {
      const [size, nameLength, extra, comment, local] = [zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)];
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      out.set(zip.toString('utf8', at + 46, at + 46 + nameLength), inflateRawSync(zip.subarray(start, start + size)));
      at += 46 + nameLength + extra + comment;
    }
    return out;
  };
  const account = async (n: string) => {
    const address = `export.${n}.${run}@example.test`;
    const { id } = await prisma.user.create({
      data: { email: address, passwordHash: await argon2.hash(password), firstName: n, emailVerifiedAt: new Date() },
    });
    const agent = request.agent(app.getHttpServer());
    await agent.post('/api/v1/auth/login').send({ email: address, password }).expect(200);
    return { id, agent };
  };
  const stored = (name: string, bytes: string, over: object = {}) => {
    const key = `private/${randomUUID()}`;
    storage.upload({ url: '', fields: { folder: 'private/', fileName: key.slice(8) } }, { sizeBytes: bytes.length, contentType: 'image/png', bytes: Buffer.from(bytes) });
    return { ownerUserId: owner.id, kind: 'PHOTO' as const, status: 'READY' as const, storageKey: key, originalFileName: name, mimeType: 'image/png', sizeBytes: bytes.length, ...over };
  };
  const prepare = async (a: Agent) => (await a.post(url).expect(200)).body.export as { id: string; parts: { number: number; files: number; sizeBytes: number }[] };
  const download = (a: Agent, id: string, n = 1) =>
    a.get(`${url}/${id}/parts/${n}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

  beforeAll(async () => {
    const env = { ...process.env, BILLING_ENABLED: 'false', BILLING_REQUIRE_PLAN: '' };
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, RedisModule, AuthModule, BillingModule, RecipientsModule, ContentExportModule],
    })
      .overrideProvider(ConfigService).useValue(new ConfigService(env))
      .overrideProvider(MediaStorage).useValue(storage)
      .overrideProvider(EmailProvider).useValue(email)
      .overrideGuard(ThrottlerGuard).useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureApp(app, new session.MemoryStore(), new session.MemoryStore());
    await app.init();
    prisma = app.get(PrismaService);
    owner = await account('owner');
    other = await account('other');

    const rita = await prisma.recipient.create({ data: { ownerUserId: owner.id, firstName: 'Rita', birthday: new Date('1990-02-03'), privateNote: 'my note on Rita' } });
    recipientId = rita.id;
    await prisma.recipient.create({ data: { ownerUserId: owner.id, firstName: 'DeletedPerson', deletedAt: new Date() } });
    await prisma.recipient.create({ data: { ownerUserId: other.id, firstName: 'SomeoneElses' } });
    await prisma.recipient.createMany({ data: Array.from({ length: 205 }, (_, i) => ({ ownerUserId: owner.id, firstName: `Bulk-${i}-` })) });
    const message = await prisma.message.create({
      data: {
        ownerUserId: owner.id, title: 'For Rita', textContent: 'Dear Rita — “héllo”', status: 'SCHEDULED',
        recipients: { create: { recipientId: rita.id } },
        schedule: { create: { triggerType: 'FIXED_DATE', scheduledFor: new Date('2031-01-02T03:04:05Z') } },
      },
    });
    messageId = message.id;
    await prisma.message.create({ data: { ownerUserId: owner.id, title: 'DeletedMessage', deletedAt: new Date() } });
    const memory = await prisma.memoryVaultItem.create({ data: { ownerUserId: owner.id, title: 'The beach', category: 'OTHER', textContent: 'Sand' } });
    await prisma.myWishSong.create({ data: { ownerUserId: owner.id, title: 'A song', position: 1 } });
    files.photo = (await prisma.mediaAsset.create({ data: { ...stored('../../evil:name.png', 'photo-bytes'), messageId } })).id;
    files.same = (await prisma.memoryVaultMediaAsset.create({ data: { ...stored('beach.png', 'beach-bytes'), memoryVaultItemId: memory.id } })).id;
    await prisma.mediaAsset.create({ data: { ...stored('deleted.png', 'gone', { deletedAt: new Date() }), messageId } });
    await prisma.mediaAsset.create({ data: { ...stored('unchecked.png', 'unscanned', { status: 'PENDING_UPLOAD' }), messageId } });
  });
  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { id: { in: [owner?.id, other?.id].filter(Boolean) } } });
    await app?.close();
  });

  it('holds all of the owner’s content and originals, nothing deleted, secret or anyone else’s, on read-only access', async () => {
    await owner.agent.post('/api/v1/recipients').send({ firstName: 'No' }).expect(402); // read-only
    const before = await prisma.message.findUniqueOrThrow({ where: { id: messageId }, include: { schedule: true, release: true } });
    const made = await prepare(owner.agent);
    expect(made.parts).toEqual([{ number: 1, files: 2, sizeBytes: 22, last: null }]);
    const res = await download(owner.agent, made.id).expect(200);
    expect(res.headers).toMatchObject({ 'content-type': 'application/zip', 'cache-control': 'private, no-store', 'content-disposition': expect.stringMatching(/^attachment; filename="for-after-content-[\d-]+-part-1-of-1\.zip"$/) });
    const zip = unzip(res.body as Buffer);
    const photo = zipPath('MESSAGE', files.photo, '../../evil:name.png');
    expect(photo).not.toMatch(/\.\.\/|:/);
    expect([...zip.keys()].sort()).toEqual([photo, zipPath('MEMORY_VAULT', files.same, 'beach.png'), 'READ-ME-FIRST.txt', 'your-content.json', 'your-content.txt'].sort());
    expect(zip.get(photo)!.toString()).toBe('photo-bytes');

    const json = JSON.parse(zip.get('your-content.json')!.toString());
    expect(json.messages).toEqual([expect.objectContaining({ title: 'For Rita', textContent: 'Dear Rita — “héllo”', recipients: ['Rita'], attachments: [photo], schedule: expect.objectContaining({ scheduledFor: '2031-01-02T03:04:05.000Z' }) })]);
    expect(json.recipients).toHaveLength(206); // more than two pages
    expect(json.recipients).toContainEqual(expect.objectContaining({ firstName: 'Rita', birthday: '1990-02-03', privateNote: 'my note on Rita' }));
    expect(json.songs).toEqual([expect.objectContaining({ title: 'A song' })]);
    expect(zip.get('your-content.txt')!.toString()).toContain('Text Content: Dear Rita — “héllo”');
    expect(zip.get('READ-ME-FIRST.txt')!.toString()).toContain('No file is missing from this part.');
    const everything = [...zip.entries()].map(([k, v]) => k + v.toString()).join('\n');
    expect(everything).not.toMatch(/DeletedPerson|DeletedMessage|SomeoneElses|deleted\.png|unchecked|argon2|private\/|storageKey|passwordHash/);

    // Nothing about the message, and nobody was told.
    expect(await prisma.message.findUniqueOrThrow({ where: { id: messageId }, include: { schedule: true, release: true } })).toEqual(before);
    expect(await prisma.recipientMessageAccessGrant.count({ where: { recipientId } })).toBe(0);
    expect(email.sent).toHaveLength(0);
    const { export: seen } = (await owner.agent.get(url).expect(200)).body;
    expect(seen).toMatchObject({ id: made.id, downloading: false, parts: [{ last: { complete: true, missing: 0 } }] });
  });

  it('belongs to its owner: signed out 401, another account sees and gets nothing', async () => {
    const made = await prepare(owner.agent);
    await request(app.getHttpServer()).get(`${url}/${made.id}/parts/1`).expect(401);
    await request(app.getHttpServer()).get(url).expect(401);
    expect((await other.agent.get(url).expect(200)).body).toEqual({ export: null });
    await other.agent.get(`${url}/${made.id}/parts/1`).expect(404);
    await prepare(other.agent); // having one of their own changes nothing
    await other.agent.get(`${url}/${made.id}/parts/1`).expect(404);
    // The account is passed or suspended: its session ends, so nobody can use it.
    await prisma.user.update({ where: { id: other.id }, data: { status: 'PASSED' } });
    await other.agent.post(url).expect(401);
  });

  it('a file that can’t be read is named in the download, and the rest still arrives', async () => {
    const made = await prepare(owner.agent);
    storage.openRead.mockRejectedValueOnce(new Error('bucket down'));
    storage.openRead.mockImplementationOnce(async () => (async function* () { yield Buffer.from('half'); throw new Error('cut off'); })());
    const zip = unzip((await download(owner.agent, made.id).expect(200)).body as Buffer);
    const readMe = zip.get('READ-ME-FIRST.txt')!.toString();
    expect(readMe).toContain('2 FILE(S) MISSING OR INCOMPLETE');
    expect(readMe).toMatch(/could not be read from storage[\s\S]*only partly copied/);
    expect(readMe).not.toMatch(/bucket down|cut off/);
    expect(zip.has('your-content.json')).toBe(true);
    expect((await owner.agent.get(url)).body.export.parts[0].last).toMatchObject({ complete: true, missing: 2 });
  });

  it('expires, and a wrong part or an older download is refused', async () => {
    const old = await prepare(owner.agent);
    const made = await prepare(owner.agent);
    await owner.agent.get(`${url}/${old.id}/parts/1`).expect(404);
    for (const n of [0, 2]) await owner.agent.get(`${url}/${made.id}/parts/${n}`).expect(404);
    const redis = app.get(RedisService).client;
    const key = `for_after:content-export:${owner.id}`;
    expect(await redis.ttl(key)).toBeGreaterThan(86_000);
    await redis.del(key); // what the expiry does
    await owner.agent.get(`${url}/${made.id}/parts/1`).expect(404);
    expect((await owner.agent.get(url)).body).toEqual({ export: null });
  });

  it('one download at a time for an account, a few for the server, and both are free again when the browser leaves', async () => {
    const exports = app.get(ContentExportService);
    const made = await exports.create(owner.id);
    const running = await exports.open(owner.id, made.id, 1);
    await owner.agent.get(`${url}/${made.id}/parts/1`).expect(409);
    expect((await owner.agent.get(url)).body.export.downloading).toBe(true);
    const others = [];
    for (let i = 1; i < MAX_DOWNLOADS; i++) {
      const id = randomUUID();
      const e = await exports.create(id);
      others.push(await exports.open(id, e.id, 1));
    }
    const late = await exports.create(other.id);
    await expect(exports.open(other.id, late.id, 1)).rejects.toMatchObject({ status: 503 });

    // The browser goes away while a file is on its way: the storage read ends and everything is released.
    let aborted: AbortSignal | undefined;
    storage.openRead.mockImplementationOnce(async (_ref, signal) => {
      aborted = signal;
      return (async function* () {
        for (;;) {
          signal.throwIfAborted();
          yield Buffer.alloc(64 * 1024, 1);
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
    });
    const browser = new PassThrough();
    browser.on('data', () => aborted && browser.destroy());
    await running.send(browser);
    expect(aborted!.aborted).toBe(true);
    expect((await owner.agent.get(url)).body.export).toMatchObject({ downloading: false, parts: [{ last: { complete: false } }] });
    await download(owner.agent, made.id).expect(200);
    for (const o of others) {
      const gone = new PassThrough();
      gone.destroy();
      await o.send(gone);
    }
    await expect(exports.open(other.id, late.id, 1)).resolves.toMatchObject({ fileName: expect.any(String) });
  });

  it('large content is split, so no part is bigger than one request can carry', async () => {
    const big = Array.from({ length: 5 }, (_, i) => stored(`big-${i}.png`, 'x', { sizeBytes: 100_000_000, messageId }));
    await prisma.mediaAsset.createMany({ data: big as never });
    const { parts } = await prepare(owner.agent);
    expect(parts.length).toBe(3);
    for (const p of parts) expect(p.sizeBytes).toBeLessThanOrEqual(PART_BYTES);
    expect(parts.reduce((n, p) => n + p.files, 0)).toBe(7);
  });
});
