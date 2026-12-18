import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MediaStorageProvider } from '../../generated/prisma/client.js';
import { MediaStorage, type StoredRef } from './media-storage.service.js';
import { RailwayMediaStorage } from './railway-media-storage.service.js';

const UNAVAILABLE = 'Media storage is temporarily unavailable.';

/**
 * The MediaStorage the app uses: the private Railway Storage Bucket only. ImageKit and Backblaze B2 are retired
 * (Step 3): a row still recorded on either is never read, copied or deleted here (its provider id or path is never
 * treated as a bucket key) and gets the same plain 503. Such rows are counted by legacy-media-check before deploys.
 */
@Injectable()
export class BucketMediaStorage extends MediaStorage {
  override readonly uploadProvider = MediaStorageProvider.RAILWAY;
  private readonly bucket: RailwayMediaStorage;

  constructor(config: ConfigService) {
    super();
    const wanted = config.get<string>('MEDIA_STORAGE_PROVIDER')?.trim().toUpperCase();
    if (wanted && wanted !== 'RAILWAY') {
      throw new Error('MEDIA_STORAGE_PROVIDER must be RAILWAY (or unset): ImageKit and B2 are retired.');
    }
    this.bucket = new RailwayMediaStorage(config);
  }

  private own(ref: StoredRef) {
    if (ref.storageProvider !== MediaStorageProvider.RAILWAY) throw new ServiceUnavailableException(UNAVAILABLE);
    return ref;
  }

  createUpload(key: string, type: string, size: number, ttl: number) {
    return this.bucket.createUpload(key, type, size, ttl);
  }

  verifyUpload(key: string) {
    return this.bucket.verifyUpload(key);
  }

  async readStart(ref: StoredRef, bytes: number) {
    return this.bucket.readStart(this.own(ref), bytes);
  }

  async openRead(ref: StoredRef, signal: AbortSignal) {
    return this.bucket.openRead(this.own(ref), signal);
  }

  async copyObject(source: StoredRef, key: string, signal: AbortSignal) {
    return this.bucket.copyObject(this.own(source), key, signal);
  }

  async createAccessUrl(ref: StoredRef, ttlSeconds: number) {
    return this.bucket.createAccessUrl(this.own(ref), ttlSeconds);
  }

  async deleteObject(ref: StoredRef) {
    return this.bucket.deleteObject(this.own(ref));
  }
}
