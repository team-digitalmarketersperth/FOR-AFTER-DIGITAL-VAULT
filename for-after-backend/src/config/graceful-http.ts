import type { INestApplication } from '@nestjs/common';
import type { Server } from 'node:http';

/** How long requests in flight may take to finish after SIGTERM before their connections are dropped. */
export const HTTP_DRAIN_MS = 10_000;

/**
 * Readiness (cutover draining): Nest's own shutdown runs the destroy hooks (PostgreSQL and Redis close) before it
 * closes the HTTP server, so requests in flight at SIGTERM failed with 500. This stops accepting connections first,
 * lets requests in flight finish (at most `drainMs`, then open connections are dropped), and only then runs
 * app.close().
 */
export async function closeHttpThenApp(app: INestApplication, drainMs = HTTP_DRAIN_MS): Promise<void> {
  const server = app.getHttpServer() as Server;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => server.closeAllConnections(), drainMs);
    force.unref();
    // A keep-alive connection (the proxy's) goes idle once its request is answered and would otherwise hold close()
    // open until `force`: close each as it goes idle.
    const idle = setInterval(() => server.closeIdleConnections(), 50);
    idle.unref();
    server.close(() => {
      clearTimeout(force);
      clearInterval(idle);
      resolve();
    });
    server.closeIdleConnections();
  });
  await app.close();
}

/** Use instead of app.enableShutdownHooks() for an app with an HTTP server. */
export function drainOnSignals(app: INestApplication, drainMs = HTTP_DRAIN_MS): void {
  let closing: Promise<void> | undefined;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      closing ??= closeHttpThenApp(app, drainMs).then(
        () => process.exit(0),
        (err: unknown) => {
          console.error(`shutdown failed (${err instanceof Error ? err.name : 'unknown'})`);
          process.exit(1);
        },
      );
    });
  }
}
