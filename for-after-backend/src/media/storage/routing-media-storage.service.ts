import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { MediaStorageProvider } from '../../generated/prisma/client.js';
import {
  ImageKitMediaStorage,
  imageKitConfigured,
} from './imagekit-media-storage.service.js';
import { legacyB2Configured } from './legacy-b2-media-storage.service.js';
import { MediaStorage, type StoredRef } from './media-storage.service.js';
import {
  RailwayMediaStorage,
  railwayBucketConfigured,
} from './railway-media-storage.service.js';

const UNAVAILABLE = 'Media storage is temporarily unavailable.';

/**
 * The MediaStorage the app uses. New uploads and copies go to
 * MEDIA_STORAGE_PROVIDER (RAILWAY or IMAGEKIT); every read, delete and copy
 * source follows the row's own storageProvider, so ImageKit (and legacy B2)
 * rows stay viewable and deletable for as long as that provider is configured.
 * A provider that is not configured is never called: its rows get a 503.
 */
@Injectable()
export class RoutingMediaStorage extends MediaStorage {
  override readonly uploadProvider: MediaStorageProvider;
  readonly imageKit: ImageKitMediaStorage | null;
  readonly railway: RailwayMediaStorage | null;

  constructor(config: ConfigService) {
    super();
    // ImageKitMediaStorage also serves legacy B2 rows.
    this.imageKit =
      imageKitConfigured(config) ? new ImageKitMediaStorage(config) : null;
    this.railway = railwayBucketConfigured(config)
      ? new RailwayMediaStorage(config)
      : null;
    const wanted =
      config.get<string>('MEDIA_STORAGE_PROVIDER')?.trim().toUpperCase() ||
      (this.imageKit ? 'IMAGEKIT' : 'RAILWAY');
    if (wanted !== 'RAILWAY' && wanted !== 'IMAGEKIT') {
      throw new Error('MEDIA_STORAGE_PROVIDER must be RAILWAY or IMAGEKIT.');
    }
    this.uploadProvider = MediaStorageProvider[wanted];
    if (!this.active()) {
      throw new Error(
        `MEDIA_STORAGE_PROVIDER is ${wanted}, but that provider is not configured.`,
      );
    }
    if (!this.imageKit && legacyB2Configured(config)) {
      throw new Error('Legacy B2 reads need the ImageKit settings.');
    }
  }

  private active() {
    return this.uploadProvider === MediaStorageProvider.RAILWAY
      ? this.railway
      : this.imageKit;
  }

  private for(provider: MediaStorageProvider) {
    const adapter =
      provider === MediaStorageProvider.RAILWAY ? this.railway : this.imageKit;
    if (!adapter) throw new ServiceUnavailableException(UNAVAILABLE);
    return adapter;
  }

  createUpload(key: string, type: string, size: number, ttl: number) {
    return this.active()!.createUpload(key, type, size, ttl);
  }

  verifyUpload(key: string, providerFileId: string) {
    return this.active()!.verifyUpload(key, providerFileId);
  }

  async readStart(ref: StoredRef, bytes: number) {
    return this.for(ref.storageProvider).readStart(ref, bytes);
  }

  async openRead(ref: StoredRef, signal: AbortSignal) {
    return this.for(ref.storageProvider).openRead(ref, signal);
  }

  async copyObject(source: StoredRef, key: string, signal: AbortSignal) {
    const target = this.active()!;
    if (
      source.storageProvider === this.uploadProvider ||
      // ImageKit's adapter copies its own and B2 rows.
      (target === this.imageKit &&
        source.storageProvider === MediaStorageProvider.B2)
    ) {
      return target.copyObject(source, key, signal);
    }
    if (target !== this.railway) {
      // shortcut: no bucket-to-ImageKit copy; only needed if uploads are switched back to ImageKit.
      throw new ServiceUnavailableException(UNAVAILABLE);
    }
    // ImageKit (or B2) → bucket: whole file in memory (≤ the largest media limit).
    const url = await this.createAccessUrl(source, 60);
    const res = await fetch(url, { signal }).catch(() => null);
    if (!res?.ok) throw new ServiceUnavailableException(UNAVAILABLE);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return this.railway.putObject(
      key,
      bytes,
      res.headers.get('content-type') ?? 'application/octet-stream',
      createHash('sha256').update(bytes).digest('base64'),
      signal,
    );
  }

  async createAccessUrl(ref: StoredRef, ttlSeconds: number) {
    return this.for(ref.storageProvider).createAccessUrl(ref, ttlSeconds);
  }

  async deleteObject(ref: StoredRef) {
    return this.for(ref.storageProvider).deleteObject(ref);
  }
}
