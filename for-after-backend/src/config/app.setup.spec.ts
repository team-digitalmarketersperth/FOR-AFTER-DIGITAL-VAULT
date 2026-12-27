import { Controller, Get, Module, Req } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
// Loaded here, in the import phase: NestFactory.create otherwise imports the Express adapter lazily inside the test,
// so the 5 s test timeout measured module loading (0.3–3.8 s in plain Node, far more under load), not configureApp.
import '@nestjs/platform-express';
import type { Request } from 'express';
import session from 'express-session';
import request from 'supertest';
import { ADMIN_SESSION_COOKIE, configureApp, SESSION_COOKIE } from './app.setup.js';

@Module({ imports: [ConfigModule.forRoot({ ignoreEnvFile: true })] })
class BareModule {}

@Controller()
class ProbeController {
  @Get(['admin/probe', 'admin-auth/probe', 'messages'])
  probe(@Req() req: Request) {
    req.session.userId = 'probe'; // makes express-session set its cookie
    return {};
  }
}

@Module({ imports: [ConfigModule.forRoot({ ignoreEnvFile: true })], controllers: [ProbeController] })
class ProbeModule {}

describe('configureApp', () => {
  it('starts without Nest Observe (no OBSERVE_* keys) under NestFactory', async () => {
    vi.stubEnv('OBSERVE_APP_KEY', '');
    vi.stubEnv('OBSERVE_APP_SECRET', '');
    vi.stubEnv('SESSION_SECRET', 'x'.repeat(32));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);
    // NestFactory (as in main.ts), not Test.createTestingModule: only the
    // factory's abortOnError proxy exits on a missing provider.
    const app = await NestFactory.create<NestExpressApplication>(BareModule, {
      logger: false,
    });
    try {
      expect(() => configureApp(app, new session.MemoryStore())).not.toThrow();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      await app.close();
      exit.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('keeps admin and Customer sessions apart in any letter case, and lets no API answer be stored (Task 25)', async () => {
    vi.stubEnv('SESSION_SECRET', 'x'.repeat(32));
    const app = await NestFactory.create<NestExpressApplication>(ProbeModule, { logger: false });
    try {
      configureApp(app, new session.MemoryStore());
      await app.init();
      const get = (path: string) => request(app.getHttpServer()).get(path);
      for (const [path, cookie] of [
        ['/api/v1/messages', SESSION_COOKIE],
        ['/api/v1/admin/probe', ADMIN_SESSION_COOKIE],
        ['/API/V1/ADMIN/probe', ADMIN_SESSION_COOKIE],
        ['/api/v1/Admin-Auth/probe', ADMIN_SESSION_COOKIE],
      ] as const) {
        const res = await get(path).expect(200);
        expect([path, res.headers['set-cookie']?.[0]?.split('=')[0]]).toEqual([path, cookie]);
        expect([path, res.headers['cache-control']]).toEqual([path, 'no-store']);
      }
      expect((await get('/api/v1/nothing-here').expect(404)).headers['cache-control']).toBe('no-store');
    } finally {
      await app.close();
      vi.unstubAllEnvs();
    }
  });
});
