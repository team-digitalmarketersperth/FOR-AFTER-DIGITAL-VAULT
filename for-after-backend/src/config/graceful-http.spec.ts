import { Controller, Get, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeHttpThenApp } from './graceful-http.js';

const events: string[] = [];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Resolved when a handler starts: the request is on the server (a fixed sleep raced under load).
let arrived: () => void = () => {};
const arrival = () => new Promise<void>((r) => (arrived = r));

@Injectable()
class Pool implements OnModuleDestroy {
  onModuleDestroy() {
    events.push('pool closed'); // stands in for PostgreSQL / Redis
  }
}

@Controller()
class SlowController {
  constructor(private readonly pool: Pool) {}
  @Get('slow')
  async slow() {
    arrived();
    await wait(300);
    events.push('slow answered');
    return { ok: true };
  }
  @Get('stuck')
  async stuck() {
    arrived();
    await wait(5_000);
    return { ok: true };
  }
}

@Module({ controllers: [SlowController], providers: [Pool] })
class TestModule {}

const start = async () => {
  const app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}` };
};

// Booting Nest took up to 7.6 s on a loaded machine (full suite); it gets its own allowance so the test timeout
// only covers the drain itself.
describe('closeHttpThenApp (cutover draining)', { timeout: 5_000 }, () => {
  let app: Awaited<ReturnType<typeof start>>['app'];
  let url: string;
  beforeEach(async () => {
    events.length = 0;
    ({ app, url } = await start());
  }, 60_000);
  afterEach(async () => {
    if ((app.getHttpServer() as { listening: boolean }).listening) await app.close();
  });

  it('lets a request in flight finish before the destroy hooks run, and refuses new connections', async () => {
    const onServer = arrival();
    const inFlight = fetch(`${url}/slow`);
    await onServer;
    const t = Date.now();
    const closing = closeHttpThenApp(app, 2_000);
    await wait(20);
    await expect(fetch(`${url}/slow`)).rejects.toThrow(); // no longer accepting
    const res = await inFlight;
    expect(res.status).toBe(200);
    await closing;
    // The answered request's keep-alive connection must not hold the close until the 2 s deadline.
    expect(Date.now() - t).toBeLessThan(1_000);
    expect(events).toEqual(['slow answered', 'pool closed']);
  });

  it('drops a request that outlives the drain window, then still closes', async () => {
    const onServer = arrival();
    const stuck = fetch(`${url}/stuck`).then(
      (r) => r.status,
      () => 'dropped',
    );
    await onServer;
    const t = Date.now();
    await closeHttpThenApp(app, 200);
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(await stuck).toBe('dropped');
    expect(events).toEqual(['pool closed']);
  });
});
