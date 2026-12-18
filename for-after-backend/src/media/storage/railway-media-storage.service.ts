import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Readable } from 'node:stream';
import {
  MediaStorageThrottled,
  type StoredObject,
  type StoredRef,
  type UploadTarget,
} from './media-storage.service.js';

const REQUIRED = [
  'MEDIA_BUCKET_ENDPOINT',
  'MEDIA_BUCKET_NAME',
  'MEDIA_BUCKET_REGION',
  'MEDIA_BUCKET_ACCESS_KEY_ID',
  'MEDIA_BUCKET_SECRET_ACCESS_KEY',
] as const;

/** Whether the Railway bucket's settings are present. */
export const railwayBucketConfigured = (config: ConfigService) =>
  REQUIRED.every((key) => config.get<string>(key)?.trim());

/** The browser never writes a final key: uploads land here and the server finalises them. */
export const STAGING_PREFIX = 'staging/';
// Bucket keys have no leading slash; the stored path (mediaKey) does.
const objectKey = (storageKey: string) => storageKey.replace(/^\/+/, '');
const stagingKey = (storageKey: string) =>
  STAGING_PREFIX + objectKey(storageKey);
/** What complete() sends back for a bucket upload (the POST response has no file id). */
export const STAGED_FILE_ID = 'staged';

const status = (err: unknown) =>
  err instanceof S3ServiceException ? err.$metadata.httpStatusCode : undefined;
// Only these reach logs: the provider's error name and HTTP status.
const errorInfo = (err: unknown) =>
  err instanceof S3ServiceException
    ? `${err.name}, HTTP ${status(err) ?? '?'}`
    : err instanceof Error
      ? err.name
      : 'UNKNOWN';
const etagId = (etag: string | undefined) => etag?.replace(/"/g, '') || null;

/**
 * Private Railway Storage Bucket (S3-compatible, Tigris). Browser uploads are a
 * presigned POST to `staging/<key>`, capped at the declared size and pinned to
 * the declared type. verifyUpload then copies the staged object to `<key>`
 * with If-None-Match (the bucket enforces it: 412), so a file that was checked
 * and scanned can never be replaced by a second POST with the same policy.
 * Reads are short-lived presigned GETs (Range supported). The bucket refuses
 * anonymous reads. Credentials, keys and signed URLs never leave this class.
 */
export class RailwayMediaStorage {
  private readonly logger = new Logger(RailwayMediaStorage.name);
  private readonly bucket: string;

  constructor(
    config: ConfigService,
    private readonly client?: S3Client,
  ) {
    const missing = REQUIRED.filter((key) => !config.get<string>(key)?.trim());
    if (missing.length) {
      throw new Error(
        `Media bucket is not configured. Set ${missing.join(', ')}.`,
      );
    }
    const get = (key: (typeof REQUIRED)[number]) =>
      config.get<string>(key)!.trim();
    // A dashboard label (e.g. "EU West (Amsterdam, Netherlands)") makes the SDK refuse every request: fail at startup.
    if (!/^[a-z0-9-]+$/.test(get('MEDIA_BUCKET_REGION'))) {
      throw new Error('MEDIA_BUCKET_REGION must be a region code such as auto (the bucket REGION variable), not a label.');
    }
    this.bucket = get('MEDIA_BUCKET_NAME');
    this.client ??= new S3Client({
      region: get('MEDIA_BUCKET_REGION'),
      endpoint: get('MEDIA_BUCKET_ENDPOINT'),
      credentials: {
        accessKeyId: get('MEDIA_BUCKET_ACCESS_KEY_ID'),
        secretAccessKey: get('MEDIA_BUCKET_SECRET_ACCESS_KEY'),
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private get s3() {
    return this.client!;
  }

  async createUpload(
    key: string,
    contentType: string,
    sizeBytes: number,
    ttlSeconds: number,
  ): Promise<UploadTarget> {
    try {
      const { url, fields } = await createPresignedPost(this.s3, {
        Bucket: this.bucket,
        Key: stagingKey(key),
        Conditions: [
          ['content-length-range', 1, sizeBytes],
          ['eq', '$Content-Type', contentType],
        ],
        Fields: { 'Content-Type': contentType },
        Expires: ttlSeconds,
      });
      return { url, fields, fileId: STAGED_FILE_ID };
    } catch (err) {
      throw this.unavailable('sign', err);
    }
  }

  /**
   * Finalises the staged upload (once) and reports the final object. Repeated
   * calls (retries, a second tab) see the final object and change nothing.
   */
  async verifyUpload(key: string): Promise<StoredObject | null> {
    const final = await this.head(objectKey(key));
    if (final) return final;
    const staged = await this.head(stagingKey(key));
    if (!staged) return null;
    try {
      await this.s3.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: objectKey(key),
          CopySource: `${this.bucket}/${encodeURI(stagingKey(key))}`,
          IfNoneMatch: '*',
        }),
      );
    } catch (err) {
      // Finalised meanwhile by a concurrent call: report that object.
      if (status(err) !== 412) throw this.unavailable('finalise', err);
    }
    await this.deleteKey(stagingKey(key)).catch(() => undefined);
    return this.head(objectKey(key));
  }

  async readStart(ref: StoredRef, bytes: number): Promise<Uint8Array> {
    try {
      const res = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey(ref.storageKey),
          Range: `bytes=0-${bytes - 1}`,
        }),
      );
      return (await res.Body!.transformToByteArray()).slice(0, bytes);
    } catch (err) {
      throw this.unavailable('read', err);
    }
  }

  async openRead(
    ref: StoredRef,
    signal: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    try {
      const res = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: objectKey(ref.storageKey),
        }),
        { abortSignal: signal },
      );
      return res.Body as Readable;
    } catch (err) {
      throw this.unavailable('read', err);
    }
  }

  /** Bucket-internal copy to a new key, never replacing one. */
  async copyObject(
    source: StoredRef,
    key: string,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const res = await this.s3.send(
        new CopyObjectCommand({
          Bucket: this.bucket,
          Key: objectKey(key),
          CopySource: `${this.bucket}/${encodeURI(objectKey(source.storageKey))}`,
          IfNoneMatch: '*',
        }),
        { abortSignal: signal },
      );
      return etagId(res.CopyObjectResult?.ETag) ?? STAGED_FILE_ID;
    } catch (err) {
      throw this.unavailable('copy', err);
    }
  }

  /**
   * Writes bytes to a new final key (never replacing one); the bucket checks
   * the SHA-256 on receipt. Used for copies from another provider.
   */
  async putObject(
    key: string,
    body: Uint8Array,
    contentType: string,
    sha256Base64: string,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      const res = await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: objectKey(key),
          Body: body,
          ContentType: contentType,
          ChecksumSHA256: sha256Base64,
          IfNoneMatch: '*',
        }),
        { abortSignal: signal },
      );
      return etagId(res.ETag) ?? STAGED_FILE_ID;
    } catch (err) {
      if (status(err) === 412) throw new ObjectExists();
      throw this.unavailable('write', err);
    }
  }

  createAccessUrl(ref: StoredRef, ttlSeconds: number): Promise<string> {
    return getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: objectKey(ref.storageKey),
      }),
      { expiresIn: ttlSeconds },
    );
  }

  /** The final object and any staged upload left at its path. Missing counts as deleted. */
  async deleteObject(ref: StoredRef): Promise<void> {
    await this.deleteKey(objectKey(ref.storageKey));
    await this.deleteKey(stagingKey(ref.storageKey));
  }

  /** HEAD of the final object, or null. */
  async stat(storageKey: string): Promise<StoredObject | null> {
    return this.head(objectKey(storageKey));
  }

  private async head(key: string): Promise<StoredObject | null> {
    try {
      const res = await this.s3.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        sizeBytes: res.ContentLength ?? 0,
        contentType: res.ContentType,
        // The bucket has no public access at all (anonymous GET: 403).
        isPrivate: true,
        providerFileId: etagId(res.ETag) ?? STAGED_FILE_ID,
      };
    } catch (err) {
      if (status(err) === 404) return null;
      throw this.unavailable('verify', err);
    }
  }

  private async deleteKey(key: string): Promise<void> {
    try {
      await this.s3.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (err) {
      if (status(err) === 404) return;
      throw this.unavailable('delete', err);
    }
  }

  // Raw SDK errors can carry bucket, key or endpoint details: log the category
  // only and give the client a generic 503.
  private unavailable(operation: string, err: unknown) {
    this.logger.error(`Media bucket ${operation} failed (${errorInfo(err)})`);
    const Err =
      status(err) === 429 || status(err) === 503
        ? MediaStorageThrottled
        : ServiceUnavailableException;
    return new Err('Media storage is temporarily unavailable.');
  }
}

/** putObject found an object already at the key (If-None-Match refused it). */
export class ObjectExists extends Error {
  override name = 'ObjectExists';
}
