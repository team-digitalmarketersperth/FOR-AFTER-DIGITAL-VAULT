import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AddressInfo } from 'node:net';
import { closeHttpThenApp } from '../src/config/graceful-http.js';
import { PrismaModule } from '../src/prisma/prisma.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

// Readiness (cutover draining), on real HTTP and PostgreSQL: a request that is in flight when shutdown starts (it
// holds a transaction open) must still be answered. Nest's own app.close() closes PostgreSQL first (shown below as the
// defect this guards against); closeHttpThenApp drains HTTP first.
@Controller('drain-probe')
class ProbeController {
  constructor(private readonly prisma: PrismaService) {}
  @Get()
  async probe() {
    // A transaction open across the shutdown, as the app's reads and writes hold them: $disconnect ends it (P2028).
    await this.prisma.$transaction(async (tx) => {
      await new Promise((r) => setTimeout(r, 300));
      return tx.$queryRaw`SELECT 1`;
    });
    return { ok: true };
  }
}
@Module({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule], controllers: [ProbeController] })
class ProbeModule {}

const start = async () => {
  const app: INestApplication = (await Test.createTestingModule({ imports: [ProbeModule] }).compile()).createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/drain-probe`;
  return { app, url };
};
const fire = (url: string, n: number) =>
  Array.from({ length: n }, () => fetch(url).then((r) => r.status, (e: { cause?: { code?: string } }) => e.cause?.code ?? 'network'));

describe('HTTP draining on shutdown (e2e)', () => {
  it('the defect: Nest’s plain app.close() fails requests in flight', async () => {
    const { app, url } = await start();
    const inFlight = fire(url, 5);
    await new Promise((r) => setTimeout(r, 100));
    await app.close();
    expect(await Promise.all(inFlight)).toContain(500);
  });

  it('closeHttpThenApp answers every request in flight, then refuses new connections', async () => {
    const { app, url } = await start();
    const inFlight = fire(url, 5);
    await new Promise((r) => setTimeout(r, 100));
    await closeHttpThenApp(app);
    expect(await Promise.all(inFlight)).toEqual([200, 200, 200, 200, 200]);
    expect(await fire(url, 1)[0]).toBe('ECONNREFUSED');
  });

  it('a request that will not finish is cut off after the drain limit instead of blocking shutdown', async () => {
    const { app, url } = await start();
    const slow = fire(url, 1)[0];
    await new Promise((r) => setTimeout(r, 100));
    const t = Date.now();
    await closeHttpThenApp(app, 50);
    expect(Date.now() - t).toBeLessThan(2_000);
    expect(await slow).not.toBe(200);
  });
});
