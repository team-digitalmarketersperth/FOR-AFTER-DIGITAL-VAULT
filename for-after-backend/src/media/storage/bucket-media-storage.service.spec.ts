import { ConfigService } from '@nestjs/config';
import { BucketMediaStorage } from './bucket-media-storage.service.js';
import { RailwayMediaStorage } from './railway-media-storage.service.js';

const BUCKET = {
  MEDIA_BUCKET_ENDPOINT: 'https://bucket.test',
  MEDIA_BUCKET_NAME: 'media-x',
  MEDIA_BUCKET_REGION: 'ams',
  MEDIA_BUCKET_ACCESS_KEY_ID: 'id',
  MEDIA_BUCKET_SECRET_ACCESS_KEY: 'secret',
};
const ref = (storageProvider: 'RAILWAY' | 'IMAGEKIT' | 'B2') => ({
  storageKey: '/for-after/users/u/messages/m/photo/a.jpg',
  storageProvider,
  providerFileId: 'ik_file_id',
});

describe('BucketMediaStorage', () => {
  let bucketDelete: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.spyOn(RailwayMediaStorage.prototype, 'createAccessUrl').mockResolvedValue('bucket-url');
    bucketDelete = vi.spyOn(RailwayMediaStorage.prototype, 'deleteObject').mockResolvedValue(undefined);
    vi.spyOn(RailwayMediaStorage.prototype, 'createUpload').mockResolvedValue({ url: 'bucket', fields: {} });
  });

  it('uploads and serves the bucket only', async () => {
    const s = new BucketMediaStorage(new ConfigService({ ...BUCKET }));
    expect(s.uploadProvider).toBe('RAILWAY');
    expect((await s.createUpload('k', 'image/jpeg', 1, 60)).url).toBe('bucket');
    expect(await s.createAccessUrl(ref('RAILWAY'), 60)).toBe('bucket-url');
  });

  it('a retired ImageKit or B2 row is never read or deleted through the bucket (no key reinterpretation)', async () => {
    const s = new BucketMediaStorage(new ConfigService({ ...BUCKET }));
    for (const p of ['IMAGEKIT', 'B2'] as const) {
      await expect(s.createAccessUrl(ref(p), 60)).rejects.toThrow('Media storage is temporarily unavailable.');
      await expect(s.deleteObject(ref(p))).rejects.toThrow('Media storage is temporarily unavailable.');
      await expect(s.copyObject(ref(p), 'k', AbortSignal.timeout(1000))).rejects.toThrow('Media storage is temporarily unavailable.');
    }
    expect(bucketDelete).not.toHaveBeenCalled();
  });

  it('refuses a retired provider name or a missing bucket at startup', () => {
    expect(() => new BucketMediaStorage(new ConfigService({ ...BUCKET, MEDIA_STORAGE_PROVIDER: 'IMAGEKIT' }))).toThrow(/retired/);
    expect(new BucketMediaStorage(new ConfigService({ ...BUCKET, MEDIA_STORAGE_PROVIDER: 'railway' })).uploadProvider).toBe('RAILWAY');
    expect(() => new BucketMediaStorage(new ConfigService({}))).toThrow(/not configured/);
  });
});
