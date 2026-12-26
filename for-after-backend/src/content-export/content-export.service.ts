import { ConflictException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import { ZipFile } from 'yazl';
import { Prisma } from '../generated/prisma/client.js';
import { type StorageSource, ownedMedia } from '../media/storage-quota.service.js';
import { MediaStorage, type StoredRef } from '../media/storage/media-storage.service.js';
import { errorCode, PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { asJson, asText, contentRecords } from './content-records.js';

const MB = 1_000_000;
/** One ZIP. Railway ends a request after 15 minutes, so a part must arrive in that time: about 2.5 Mbit/s. */
export const PART_BYTES = 250 * MB;
const PART_FILES = 1000;
export const EXPORT_TTL_SECONDS = 24 * 60 * 60;
export const DOWNLOAD_LIMIT_MS = 14 * 60 * 1000;
// Per API process: each download holds one storage connection and a few buffers.
export const MAX_DOWNLOADS = 3;

type Part = { files: { id: string; source: StorageSource }[]; bytes: number };
type Stored = { id: string; createdAt: string; expiresAt: string; parts: Part[] };
type Failure = { file: string; reason: string };
type Result = { finishedAt: string; complete: boolean; missing: number };

export type ContentExport = {
  id: string;
  createdAt: string;
  expiresAt: string;
  /** One of its parts is being downloaded now. */
  downloading: boolean;
  parts: { number: number; files: number; sizeBytes: number; last: Result | null }[];
};

const SOURCES: Record<StorageSource, { folder: string; table: 'mediaAsset' | 'memoryVaultMediaAsset' | 'myStoryMediaAsset' | 'myWishMediaAsset' | 'recipientPhoto' }> = {
  MESSAGE: { folder: 'messages', table: 'mediaAsset' },
  MEMORY_VAULT: { folder: 'memory-vault', table: 'memoryVaultMediaAsset' },
  MY_STORY: { folder: 'my-story', table: 'myStoryMediaAsset' },
  MY_WISHES: { folder: 'my-wishes', table: 'myWishMediaAsset' },
  RECIPIENT_PHOTO: { folder: 'recipient-photos', table: 'recipientPhoto' },
};
type FileRow = StoredRef & { id: string; originalFileName: string; sizeBytes: number };

/** Safe on every system: no path, no reserved character, no leading dot; the id keeps two files with one name apart. */
export const zipPath = (source: StorageSource, id: string, name: string) => {
  // eslint-disable-next-line no-control-regex
  const safe = name.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/g, '_').replace(/^\.+|[. ]+$/g, '_');
  const dot = safe.lastIndexOf('.');
  const ext = dot > 0 ? safe.slice(dot).slice(0, 10) : '';
  return `files/${SOURCES[source].folder}/${id.slice(0, 13)}-${[...(ext ? safe.slice(0, dot) : safe)].slice(0, 80).join('')}${ext}`;
};

/**
 * Task 24, "Download your content". The owner's own content as ZIP parts, read-only on everything it touches. Nothing is
 * stored: a part is written straight from the private bucket to the owner's signed-in connection, so there is no copy to
 * leak or clean up. Redis keeps only which file ids belong to which part, for a day.
 */
@Injectable()
export class ContentExportService {
  private readonly logger = new Logger(ContentExportService.name);
  private running = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly storage: MediaStorage,
  ) {}

  // The session's user id is in every key, so another account's export can't be named, only guessed at and missed.
  private readonly key = (userId: string) => `for_after:content-export:${userId}`;
  private readonly results = (userId: string, id: string) => `${this.key(userId)}:${id}`;
  private readonly lock = (userId: string) => `${this.key(userId)}:downloading`;

  async create(userId: string, now = new Date()): Promise<ContentExport> {
    const files = await this.prisma.$queryRaw<{ id: string; source: StorageSource; sizeBytes: number }[]>`
      SELECT id, source, "sizeBytes" FROM (${ownedMedia(userId)}) f
      WHERE "deletedAt" IS NULL AND status = 'READY' ORDER BY "createdAt", id`;
    const parts: Part[] = [{ files: [], bytes: 0 }];
    for (const { id, source, sizeBytes } of files) {
      let part = parts.at(-1)!;
      if (part.files.length && (part.bytes + sizeBytes > PART_BYTES || part.files.length >= PART_FILES)) parts.push((part = { files: [], bytes: 0 }));
      part.files.push({ id, source });
      part.bytes += sizeBytes;
    }
    const stored: Stored = { id: randomUUID(), createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + EXPORT_TTL_SECONDS * 1000).toISOString(), parts };
    await this.redis.client.set(this.key(userId), JSON.stringify(stored), { expiration: { type: 'EX', value: EXPORT_TTL_SECONDS } });
    return this.view(userId, stored);
  }

  async status(userId: string): Promise<{ export: ContentExport | null }> {
    const stored = await this.stored(userId);
    return { export: stored && (await this.view(userId, stored)) };
  }

  private async stored(userId: string): Promise<Stored | null> {
    const raw = await this.redis.client.get(this.key(userId));
    return raw ? (JSON.parse(raw) as Stored) : null;
  }

  private async view(userId: string, { id, createdAt, expiresAt, parts }: Stored): Promise<ContentExport> {
    const [results, lock] = await Promise.all([this.redis.client.hGetAll(this.results(userId, id)), this.redis.client.get(this.lock(userId))]);
    return {
      id,
      createdAt,
      expiresAt,
      downloading: !!lock,
      parts: parts.map((p, i) => ({
        number: i + 1,
        files: p.files.length,
        sizeBytes: p.bytes,
        last: results[i + 1] ? (JSON.parse(results[i + 1]) as Result) : null,
      })),
    };
  }

  /** Checked and reserved before the first byte, so a refusal is still an ordinary error response. */
  async open(userId: string, exportId: string, number: number) {
    const stored = await this.stored(userId);
    const part = stored?.id === exportId ? stored.parts[number - 1] : undefined;
    if (!stored || !part) throw new NotFoundException('This download has expired. Prepare a new one.');
    if (this.running >= MAX_DOWNLOADS) throw new HttpException('Too many downloads are running right now. Try again in a few minutes.', 503);
    this.running++;
    const token = randomUUID();
    const release = async () => {
      this.running--;
      if ((await this.redis.client.get(this.lock(userId))) === token) await this.redis.client.del(this.lock(userId));
    };
    try {
      const won = await this.redis.client.set(this.lock(userId), token, { condition: 'NX', expiration: { type: 'EX', value: DOWNLOAD_LIMIT_MS / 1000 + 60 } });
      if (won === null) throw new ConflictException('A download is already running. Wait until it has finished.');
    } catch (err) {
      this.running--;
      throw err;
    }
    return {
      fileName: `for-after-content-${stored.createdAt.slice(0, 10)}-part-${number}-of-${stored.parts.length}.zip`,
      send: (out: Writable) => this.send(userId, stored, number, out).finally(() => release().catch(() => undefined)),
    };
  }

  private async send(userId: string, stored: Stored, number: number, out: Writable): Promise<void> {
    const signal = AbortSignal.timeout(DOWNLOAD_LIMIT_MS);
    // Ends the storage reads as soon as the browser goes away.
    const gone = new AbortController();
    out.once('close', () => gone.abort());
    const failures: Failure[] = [];
    const part = stored.parts[number - 1];
    const zip = new ZipFile();
    // Compressed lightly: a compressed entry may state its size after its data, which every unzip program reads.
    const add = (path: string, read: () => AsyncIterable<string | Uint8Array>) =>
      zip.addReadStreamLazy(path, { compressionLevel: 1 }, (cb) => {
        const entry = Readable.from(read(), { objectMode: false });
        // yazl doesn't listen for this: unheard, one cancelled download would stop the whole process.
        entry.on('error', (err) => (zip.outputStream as Readable).destroy(err));
        cb(null, entry);
      });

    const rows = await this.rows(userId, part);
    if (number === 1) {
      const path = await this.paths(userId, stored);
      add('your-content.txt', () => asText(contentRecords(this.prisma, userId, path)));
      add('your-content.json', () => asJson(contentRecords(this.prisma, userId, path)));
    }
    const listed: string[] = [];
    for (const { id, source } of part.files) {
      const row = rows.get(id);
      if (!row) {
        failures.push({ file: `files/${SOURCES[source].folder}/${id.slice(0, 13)}`, reason: 'deleted after this download was prepared' });
        continue;
      }
      const path = zipPath(source, id, row.originalFileName);
      listed.push(path);
      add(path, () => this.file(row, path, failures, AbortSignal.any([signal, gone.signal])));
    }
    // Last, when every failure is known.
    add(number === 1 ? 'READ-ME-FIRST.txt' : `READ-ME-part-${number}.txt`, async function* () {
      yield readMe(stored, number, listed, failures);
    });
    zip.end();

    let complete = false;
    try {
      await pipeline(zip.outputStream as Readable, out, { signal });
      complete = true;
    } catch (err) {
      // Too slow, cancelled or disconnected: the browser shows a failed download. Never the owner's words or file names.
      this.logger.warn(`content_export_part_failed export ${stored.id} part ${number} (code: ${errorCode(err)})`);
    }
    const result: Result = { finishedAt: new Date().toISOString(), complete, missing: failures.length };
    await this.redis.client
      .multi()
      .hSet(this.results(userId, stored.id), String(number), JSON.stringify(result))
      .expire(this.results(userId, stored.id), EXPORT_TTL_SECONDS)
      .exec()
      .catch(() => undefined); // the file itself says what is missing
    if (complete) this.logger.log(`content_export_part_sent export ${stored.id} part ${number} files ${listed.length} missing ${failures.length}`);
  }

  /** One stored file. A file that can't be read is reported and the rest still arrives. */
  private async *file(row: FileRow, path: string, failures: Failure[], signal: AbortSignal): AsyncGenerator<Uint8Array> {
    let sent = 0;
    try {
      for await (const chunk of await this.storage.openRead(row, signal)) {
        sent += chunk.length;
        yield chunk;
      }
    } catch (err) {
      if (signal.aborted) throw err;
      failures.push({ file: path, reason: sent ? 'only partly copied: it could not be read to the end' : 'could not be read from storage' });
      return;
    }
    if (sent !== row.sizeBytes) failures.push({ file: path, reason: 'only partly copied: its size is not what was stored' });
  }

  /** The files as they are now: still the owner's, still there. */
  private async rows(userId: string, part: Part): Promise<Map<string, FileRow>> {
    const found = await Promise.all(
      (Object.keys(SOURCES) as StorageSource[]).map((source) => {
        const ids = part.files.filter((f) => f.source === source).map((f) => f.id);
        const args = {
          where: { id: { in: ids }, ownerUserId: userId, deletedAt: null, status: 'READY' },
          select: { id: true, originalFileName: true, sizeBytes: true, storageKey: true, storageProvider: true, providerFileId: true },
        } satisfies Prisma.MediaAssetFindManyArgs;
        // The five media tables share these columns.
        return ids.length ? (this.prisma[SOURCES[source].table] as PrismaService['mediaAsset']).findMany(args) : [];
      }),
    );
    return new Map(found.flat().map((r) => [r.id, r]));
  }

  /** Attachment id → where it is, over all parts: the written content is in part 1 and names every file. */
  private async paths(userId: string, stored: Stored) {
    const paths = new Map<string, string>();
    for (const [i, part] of stored.parts.entries()) {
      const rows = await this.rows(userId, part);
      for (const { id, source } of part.files) {
        const row = rows.get(id);
        if (row) paths.set(id, `${zipPath(source, id, row.originalFileName)}${stored.parts.length > 1 ? ` (part ${i + 1})` : ''}`);
      }
    }
    return (id: string) => paths.get(id) ?? 'added after this download was prepared: not included';
  }
}

const readMe = (stored: Stored, number: number, listed: string[], failures: Failure[]) => `For After: your content
Prepared ${stored.createdAt}. Part ${number} of ${stored.parts.length}.

${
  number === 1
    ? `your-content.txt   everything you wrote, to read
your-content.json  the same, for other programs
`
    : `Everything you wrote is in part 1.
`
}files/             your original photos, audio and videos

INCLUDED
Your name and email address, recipients and their photos, trusted contacts, messages (drafts, scheduled and shared, with
their recipients and timing), Memory Vault, My Story, My Wishes and songs, and your own private notes on them.

NOT INCLUDED
Anything you deleted, changes not saved yet, earlier versions of a message, support requests, activity history, billing and
payment records, passwords and security settings, and records of any death verification.

Downloading changes nothing: your messages, their timing and your account stay as they are.
Keep this file somewhere safe. It is not protected by a password.

${
  failures.length
    ? `${failures.length} FILE(S) MISSING OR INCOMPLETE IN THIS PART
${failures.map((f) => `- ${f.file}: ${f.reason}`).join('\n')}
Prepare a new download to try again. If a file is still missing, contact support.`
    : 'No file is missing from this part.'
}

FILES IN THIS PART (${listed.length})
${listed.map((f) => `- ${f}`).join('\n') || '- none'}
`;
