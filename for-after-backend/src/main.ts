import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { RedisStore } from 'connect-redis';
import { AppModule, ObserveInstrument } from './app.module.js';
import { AppLogger } from './config/app-logger.js';
import { configureApp } from './config/app.setup.js';
import { drainOnSignals } from './config/graceful-http.js';
import { RedisService } from './redis/redis.service.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    instrument: ObserveInstrument,
    logger: new AppLogger(),
    // The Stripe webhook verifies its signature over the exact bytes received.
    rawBody: true,
  });
  const redis = app.get(RedisService).client;
  configureApp(
    app,
    new RedisStore({ client: redis, prefix: 'for_after:sess:' }),
    new RedisStore({ client: redis, prefix: 'for_after:admin_sess:' }),
  );
  // SIGTERM/SIGINT: stop accepting, let requests in flight finish, then onModuleDestroy (Postgres pool, Redis).
  drainOnSignals(app);
  await app.listen(process.env.PORT ?? 4000);
  // Producer only: queue jobs are consumed by the worker process (src/worker.ts).
  new Logger('Api').log('API started');
}
await bootstrap();
