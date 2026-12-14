import { ConfigService } from '@nestjs/config';
import { ImageKitMediaStorage } from './imagekit-media-storage.service.js';
import { RailwayMediaStorage } from './railway-media-storage.service.js';
import { RoutingMediaStorage } from './routing-media-storage.service.js';

const BUCKET = {
  MEDIA_BUCKET_ENDPOINT: 'https://bucket.test',
  MEDIA_BUCKET_NAME: 'media-x',
  MEDIA_BUCKET_REGION: 'ams',
  MEDIA_BUCKET_ACCESS_KEY_ID: 'id',
  MEDIA_BUCKET_SECRET_ACCESS_KEY: 'secret',
};
const IMAGEKIT = {
  IMAGEKIT_PUBLIC_KEY: 'public_x',
  IMAGEKIT_PRIVATE_KEY: 'private_x',
  IMAGEKIT_URL_ENDPOINT: 'https://ik.test/x',
};
const ref = (storageProvider: 'RAILWAY' | 'IMAGEKIT' | 'B2') => ({
  storageKey: '/for-after/users/u/messages/m/photo/a.jpg',
  storageProvider,
  providerFileId: null,
});

describe('RoutingMediaStorage', () => {
  beforeEach(() => {
    vi.spyOn(RailwayMediaStorage.prototype, 'createAccessUrl').mockResolvedValue('bucket-url');
    vi.spyOn(ImageKitMediaStorage.prototype, 'createAccessUrl').mockResolvedValue('imagekit-url');
    vi.spyOn(RailwayMediaStorage.prototype, 'createUpload').mockResolvedValue({ url: 'bucket', fields: {} });
    vi.spyOn(ImageKitMediaStorage.prototype, 'createUpload').mockResolvedValue({ url: 'imagekit', fields: {} });
  });

  it('cutover: uploads go to the bucket; each row is read from its own provider', async () => {
    const s = new RoutingMediaStorage(new ConfigService({ ...BUCKET, ...IMAGEKIT, MEDIA_STORAGE_PROVIDER: 'RAILWAY' }));
    expect(s.uploadProvider).toBe('RAILWAY');
    expect((await s.createUpload('k', 'image/jpeg', 1, 60)).url).toBe('bucket');
    expect(await s.createAccessUrl(ref('RAILWAY'), 60)).toBe('bucket-url');
    expect(await s.createAccessUrl(ref('IMAGEKIT'), 60)).toBe('imagekit-url');
  });

  it('roll-forward to ImageKit uploads (same build) still serves every bucket file', async () => {
    const s = new RoutingMediaStorage(new ConfigService({ ...BUCKET, ...IMAGEKIT, MEDIA_STORAGE_PROVIDER: 'IMAGEKIT' }));
    expect((await s.createUpload('k', 'image/jpeg', 1, 60)).url).toBe('imagekit');
    expect(await s.createAccessUrl(ref('RAILWAY'), 60)).toBe('bucket-url');
  });

  it('ImageKit removed: starts, serves bucket rows, and refuses ImageKit or B2 rows with a plain 503', async () => {
    const s = new RoutingMediaStorage(new ConfigService({ ...BUCKET }));
    expect(s.uploadProvider).toBe('RAILWAY');
    expect(s.imageKit).toBeNull();
    expect(await s.createAccessUrl(ref('RAILWAY'), 60)).toBe('bucket-url');
    await expect(s.createAccessUrl(ref('IMAGEKIT'), 60)).rejects.toThrow('Media storage is temporarily unavailable.');
    await expect(s.deleteObject(ref('B2'))).rejects.toThrow('Media storage is temporarily unavailable.');
  });

  it('refuses to start when the chosen upload provider is not configured, or the name is unknown', () => {
    expect(() => new RoutingMediaStorage(new ConfigService({ ...BUCKET, MEDIA_STORAGE_PROVIDER: 'IMAGEKIT' }))).toThrow(/not configured/);
    expect(() => new RoutingMediaStorage(new ConfigService({ ...IMAGEKIT, MEDIA_STORAGE_PROVIDER: 'RAILWAY' }))).toThrow(/not configured/);
    expect(() => new RoutingMediaStorage(new ConfigService({ ...BUCKET, MEDIA_STORAGE_PROVIDER: 's3' }))).toThrow(/RAILWAY or IMAGEKIT/);
  });
});
