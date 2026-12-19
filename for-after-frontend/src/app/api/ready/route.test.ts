import { afterEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

const answer = async (api: () => Promise<Response>) => {
  vi.stubEnv('API_PROXY_TARGET', 'http://api.internal:4000/');
  const fetchMock = vi.fn(api);
  vi.stubGlobal('fetch', fetchMock);
  const res = await GET();
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json(), fetchMock };
};

describe('/api/ready', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('is 200 only when the private API reports ready', async () => {
    const r = await answer(async () => new Response(null, { status: 200 }));
    expect(r).toMatchObject({ status: 200, cache: 'no-store', body: { status: 'ok' } });
    expect(r.fetchMock).toHaveBeenCalledWith('http://api.internal:4000/health/ready', expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));
  });

  it('is 503 without details when a store is down, the API is unreachable or too slow', async () => {
    const down = { status: 503, cache: 'no-store', body: { status: 'unavailable' } };
    expect(await answer(async () => new Response('database', { status: 503 }))).toMatchObject(down);
    expect(await answer(async () => Promise.reject(new TypeError('connect ECONNREFUSED 10.0.0.1')))).toMatchObject(down);
    expect(await answer(async () => Promise.reject(new DOMException('timeout', 'TimeoutError')))).toMatchObject(down);
  });
});
