import type { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { createServer, type Server, type Socket } from 'node:net';
import { REDIS_COMMAND_TIMEOUT_MS, RedisService } from './redis.service.js';

// Readiness (Redis outage): a Redis that stays connected but stops answering (frozen, partitioned) must not hold a
// command forever. A local stand-in answers +OK to everything until frozen, then reads and never replies.
describe('RedisService command bound', () => {
  let server: Server;
  let frozen = false;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    server = createServer((socket) => {
      sockets.add(socket);
      socket.on('data', (chunk) => {
        if (frozen) return;
        // One +OK per command in the chunk (each RESP command starts with '*').
        const commands = chunk.toString('latin1').split('\r\n').filter((l) => l.startsWith('*')).length;
        socket.write('+OK\r\n'.repeat(Math.max(1, commands)));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
  });

  it(`a Redis that stops answering: the command in flight fails within ${REDIS_COMMAND_TIMEOUT_MS} ms, later ones at once, then it recovers`, async () => {
    const { port } = server.address() as { port: number };
    const config = { get: (k: string) => (k === 'REDIS_URL' ? `redis://127.0.0.1:${port}` : undefined) } as unknown as ConfigService;
    const service = new RedisService(config);
    await service.onModuleInit();
    expect(await service.client.set('k', 'v')).toBe('OK');
    frozen = true;
    const t = Date.now();
    await expect(service.client.set('k', 'v')).rejects.toThrow();
    expect(Date.now() - t).toBeLessThan(REDIS_COMMAND_TIMEOUT_MS + 2000);
    const t2 = Date.now();
    await expect(service.client.set('k', 'v')).rejects.toThrow(); // reconnecting: no queueing
    expect(Date.now() - t2).toBeLessThan(1000);
    frozen = false;
    await vi.waitFor(() => expect(service.client.isReady).toBe(true), { timeout: 5000, interval: 100 });
    expect(await service.client.set('k', 'v')).toBe('OK');
    // A healthy idle connection is kept (pings), not dropped by the inactivity bound.
    await new Promise((r) => setTimeout(r, REDIS_COMMAND_TIMEOUT_MS + 1000));
    expect(service.client.isReady).toBe(true);
    service.client.destroy();
  }, 20_000);
});
