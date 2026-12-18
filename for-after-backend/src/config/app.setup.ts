import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TracerService } from '@nestjs/observe';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import session, { type SessionData, type Store } from 'express-session';
import helmet from 'helmet';
import { GlobalExceptionFilter } from './global-exception.filter.js';
import { setupSwagger } from './swagger.js';
import { transportSettings } from './transport.js';

export const SESSION_COOKIE = 'for_after_session';
// Admins have their own session (Step 23 follow-up), so a Customer and an admin
// can be signed in in the same browser. Only admin routes ever read it.
export const ADMIN_SESSION_COOKIE = 'for_after_admin_session';
const ADMIN_PATH = /^\/api\/v1\/admin(-auth)?(\/|$)/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * A new session ID (prevents session fixation) holding only `data` and the
 * sign-in time, saved before the response. Used by Customer login, admin MFA
 * completion and Customer password change.
 */
export async function establishSession(
  req: Request,
  data: Partial<SessionData>,
): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    req.session.regenerate((err) => (err ? reject(err) : resolve())),
  );
  Object.assign(req.session, { authenticatedAt: Date.now() }, data);
  await new Promise<void>((resolve, reject) =>
    req.session.save((err) => (err ? reject(err) : resolve())),
  );
}

/**
 * Destroys this request's session and clears its cookie (`name` must be the
 * cookie that session came from). Returns what the session held. Safe without
 * a session.
 */
export async function endSession(
  req: Request,
  res: Response,
  name: string,
): Promise<Partial<SessionData>> {
  const { userId, role, adminMfaVerifiedAt } = req.session;
  const { path, domain, httpOnly, sameSite, secure } = req.session.cookie;
  await new Promise<void>((resolve, reject) =>
    req.session.destroy((err) => (err ? reject(err) : resolve())),
  );
  // Same path/domain/flags as when set, or the browser keeps the cookie.
  res.clearCookie(name, {
    path,
    domain,
    httpOnly,
    sameSite,
    secure: secure === true,
  });
  return { userId, role, adminMfaVerifiedAt };
}

/**
 * HTTP-level setup shared by main.ts and the auth integration test.
 * The session store is a required argument, so there is no path that falls
 * back to express-session's in-memory store. main.ts gives admins their own
 * Redis prefix; tests may share one in-memory store (separate cookies).
 */
export function configureApp(
  app: NestExpressApplication,
  store: Store,
  adminStore: Store = store,
): void {
  const config = app.get(ConfigService);
  // Throws an actionable error on unsafe or contradictory settings (SUS-01/02).
  const { secureCookies, trustProxyHops, warning } = transportSettings(config);
  if (warning) new Logger('Transport').warn(warning);

  const secret = config.get<string>('SESSION_SECRET');
  if (!secret || secret.length < 32) {
    throw new Error(
      'SESSION_SECRET is not set or too short. Add a random value of at least 32 characters to .env.',
    );
  }
  const ttlSeconds = Number(
    config.get<string>('SESSION_TTL_SECONDS') ?? 604800,
  );
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('SESSION_TTL_SECONDS must be a positive whole number.');
  }
  // Each may be a comma-separated list, e.g. WORDPRESS_URL=https://forafter.com.au,https://www.forafter.com.au
  const origins = ['FRONTEND_URL', 'WORDPRESS_URL']
    .flatMap((key) => (config.get<string>(key) ?? '').split(','))
    .map((origin) => origin.trim())
    .filter(Boolean);

  // Health checks stay at /health/* for load balancers.
  app.setGlobalPrefix('api/v1', { exclude: ['health/*path'] });
  app.use(helmet());
  // Admin JSON (every /admin and /admin-auth route, errors included) is
  // private operational data, and support conversations (Step 7) are private
  // too: never stored by a browser or proxy. Other Customer, public and health
  // routes are unaffected.
  app.use(['/api/v1/admin', '/api/v1/admin-auth', '/api/v1/support', '/api/v1/billing'], (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.enableCors({ origin: origins, credentials: true });
  // CSRF defence in depth. SameSite=Lax keeps the cookies off cross-site
  // requests, but not off same-site ones (another subdomain, another localhost
  // port), and a plain HTML form needs no CORS preflight. Browsers send Origin
  // on every state-changing request, so refuse any outside the CORS allowlist.
  // Requests without Origin (curl, Postman, server-to-server) are unaffected.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const { origin } = req.headers;
    if (SAFE_METHODS.has(req.method) || !origin || origins.includes(origin)) {
      return next();
    }
    res
      .status(403)
      .json({ statusCode: 403, message: 'Request origin not allowed.' });
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new GlobalExceptionFilter(app.getHttpAdapter(), currentTracer(app)),
  );
  setupSwagger(app, config);

  // Trust exactly the configured number of appending proxies (TRUST_PROXY_HOPS):
  // that lets Secure cookies be issued and gives the throttler the real client
  // IP. Zero (local HTTP) ignores X-Forwarded-For entirely, so it cannot be forged.
  if (trustProxyHops > 0) app.set('trust proxy', trustProxyHops);

  const sessionFor = (name: string, sessionStore: Store) =>
    session({
      store: sessionStore,
      name,
      secret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: secureCookies,
        sameSite: 'lax',
        path: '/',
        // Leave unset everywhere: host-only on the app host (the frontend proxies /api/v1). A parent domain such
        // as .forafter.com.au would also send the session to the marketing site's server.
        domain: config.get<string>('COOKIE_DOMAIN') || undefined,
        maxAge: ttlSeconds * 1000,
      },
    });
  const customerSession = sessionFor(SESSION_COOKIE, store);
  const adminSession = sessionFor(ADMIN_SESSION_COOKIE, adminStore);
  // Exactly one session per request: /admin/* and /admin-auth/* see only the
  // admin cookie, every other route only the Customer cookie. So neither
  // principal's sign-in, logout or expiry can touch the other's session.
  app.use((req: Request, res: Response, next: NextFunction) =>
    ADMIN_PATH.test(req.path)
      ? adminSession(req, res, next)
      : customerSession(req, res, next),
  );
}

/** Observe's tracer (for the trace id in 500s), or null when Observe is off. */
const currentTracer = (app: NestExpressApplication) => {
  // Same condition as AppModule. In main.ts, app.get() of a missing provider
  // exits the process (Nest's abortOnError) before the catch below can run.
  if (!process.env.OBSERVE_APP_KEY || !process.env.OBSERVE_APP_SECRET) {
    return null;
  }
  try {
    return app.get(TracerService, { strict: false });
  } catch {
    return null;
  }
};
