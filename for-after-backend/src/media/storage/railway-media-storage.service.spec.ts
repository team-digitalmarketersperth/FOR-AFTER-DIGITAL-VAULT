import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3ServiceException,
  S3Client,
} from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import {
  ObjectExists,
  RailwayMediaStorage,
} from './railway-media-storage.service.js';

const config = new ConfigService({
  MEDIA_BUCKET_ENDPOINT: 'https://bucket.test',
  MEDIA_BUCKET_NAME: 'media-x',
  MEDIA_BUCKET_REGION: 'ams',
  MEDIA_BUCKET_ACCESS_KEY_ID: 'id',
  MEDIA_BUCKET_SECRET_ACCESS_KEY: 'secret',
});
const s3Error = (status: number) =>
  new S3ServiceException({ name: `HTTP${status}`, $fault: 'client', $metadata: { httpStatusCode: status } });

/** An in-memory bucket that enforces If-None-Match like the real one (412). */
const setup = () => {
  const objects = new Map<string, number>();
  const send = vi.fn(async (cmd: { input: Record<string, string> }) => {
    const { Key, CopySource, IfNoneMatch } = cmd.input;
    if (cmd instanceof HeadObjectCommand) {
      if (!objects.has(Key)) throw s3Error(404);
      return { ContentLength: objects.get(Key), ContentType: 'image/jpeg', ETag: '"abc"' };
    }
    if (cmd instanceof CopyObjectCommand || cmd instanceof PutObjectCommand) {
      if (IfNoneMatch === '*' && objects.has(Key)) throw s3Error(412);
      objects.set(Key, CopySource ? objects.get(CopySource.slice('media-x/'.length))! : 1);
      return { ETag: '"abc"', CopyObjectResult: { ETag: '"abc"' } };
    }
    if (cmd instanceof DeleteObjectCommand) return void objects.delete(Key);
    throw new Error('unexpected command');
  });
  // A real client signs (presigned POST); only its network calls are replaced.
  const client = new S3Client({ region: 'ams', endpoint: 'https://bucket.test', credentials: { accessKeyId: 'id', secretAccessKey: 'secret' } });
  client.send = send as never;
  const storage = new RailwayMediaStorage(config, client);
  return { objects, send, storage };
};
const KEY = '/for-after/users/u1/messages/m1/photo/p1.jpg';

describe('RailwayMediaStorage', () => {
  it('requires every bucket setting', () => {
    expect(() => new RailwayMediaStorage(new ConfigService({}))).toThrow(/MEDIA_BUCKET_ENDPOINT/);
  });

  it('refuses a region label instead of a region code', () => {
    const settings = { MEDIA_BUCKET_ENDPOINT: 'https://bucket.test', MEDIA_BUCKET_NAME: 'media-x', MEDIA_BUCKET_ACCESS_KEY_ID: 'id', MEDIA_BUCKET_SECRET_ACCESS_KEY: 'secret' };
    expect(() => new RailwayMediaStorage(new ConfigService({ ...settings, MEDIA_BUCKET_REGION: 'EU West (Amsterdam, Netherlands)' }))).toThrow(/region code/);
    expect(() => new RailwayMediaStorage(new ConfigService({ ...settings, MEDIA_BUCKET_REGION: 'auto' }))).not.toThrow();
  });

  it('upload: a presigned POST to the staging key only, capped and typed; complete gets a fixed id', async () => {
    const { storage } = setup();
    const target = await storage.createUpload(KEY, 'image/jpeg', 1234, 600);
    expect(target.fields.key).toBe('staging/for-after/users/u1/messages/m1/photo/p1.jpg');
    expect(target.fields['Content-Type']).toBe('image/jpeg');
    const policy = JSON.parse(Buffer.from(target.fields.Policy, 'base64').toString());
    expect(policy.conditions).toEqual(
      expect.arrayContaining([['content-length-range', 1, 1234], ['eq', '$Content-Type', 'image/jpeg']]),
    );
    expect(target.fileId).toBe('staged');
  });

  it('verify: nothing uploaded → null; staged → finalised once and the staging copy removed', async () => {
    const { storage, objects } = setup();
    expect(await storage.verifyUpload(KEY)).toBeNull();
    objects.set('staging/for-after/users/u1/messages/m1/photo/p1.jpg', 9);
    expect(await storage.verifyUpload(KEY)).toMatchObject({ sizeBytes: 9, isPrivate: true, providerFileId: 'abc' });
    expect([...objects.keys()]).toEqual(['for-after/users/u1/messages/m1/photo/p1.jpg']);
  });

  it('a second POST after verification can never replace the checked file', async () => {
    const { storage, objects } = setup();
    objects.set('staging/for-after/users/u1/messages/m1/photo/p1.jpg', 9);
    await storage.verifyUpload(KEY);
    objects.set('staging/for-after/users/u1/messages/m1/photo/p1.jpg', 666); // replayed policy
    expect(await storage.verifyUpload(KEY)).toMatchObject({ sizeBytes: 9 });
    expect(objects.get('for-after/users/u1/messages/m1/photo/p1.jpg')).toBe(9);
  });

  it('putObject never replaces an object; delete removes the file and any staged upload', async () => {
    const { storage, objects } = setup();
    await storage.putObject(KEY, new Uint8Array([1]), 'image/jpeg', 'x');
    await expect(storage.putObject(KEY, new Uint8Array([2]), 'image/jpeg', 'x')).rejects.toBeInstanceOf(ObjectExists);
    objects.set('staging/for-after/users/u1/messages/m1/photo/p1.jpg', 3);
    await storage.deleteObject({ storageKey: KEY, storageProvider: 'RAILWAY', providerFileId: null });
    expect(objects.size).toBe(0);
  });

  it('provider errors become a generic 503 without details', async () => {
    const { storage, send } = setup();
    send.mockRejectedValueOnce(s3Error(500));
    await expect(storage.verifyUpload(KEY)).rejects.toThrow('Media storage is temporarily unavailable.');
  });
});
