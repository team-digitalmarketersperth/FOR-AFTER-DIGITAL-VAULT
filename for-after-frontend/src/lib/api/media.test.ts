import { describe, expect, it } from 'vitest';
import { fakeStorage, FAKE_PROVIDER_FILE_ID } from '@/test/utils';
import { uploadToProvider } from './media';

describe('uploadToProvider', () => {
  const file = new Blob(['x'], { type: 'image/jpeg' });

  it('ImageKit: reports the file id from the provider reply', async () => {
    fakeStorage();
    await expect(uploadToProvider({ url: 'https://upload.test', fields: { token: 't' } }, file)).resolves.toBe(FAKE_PROVIDER_FILE_ID);
  });

  it('bucket: an empty reply uses the id the server issued with the upload policy', async () => {
    const posts = fakeStorage(200, null);
    await expect(
      uploadToProvider({ url: 'https://bucket.test/', fields: { key: 'staging/k', Policy: 'p' }, fileId: 'staged' }, file),
    ).resolves.toBe('staged');
    expect(posts[0].method).toBe('POST');
    const form = posts[0].body as FormData;
    expect([...form.keys()]).toEqual(['key', 'Policy', 'file']); // the file comes last, as S3 requires
  });

  it('an empty reply without an issued id is refused', async () => {
    fakeStorage(200, null);
    await expect(uploadToProvider({ url: 'https://upload.test', fields: {} }, file)).rejects.toThrow('The upload was not accepted');
  });
});
