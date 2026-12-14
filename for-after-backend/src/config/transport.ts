import type { ConfigService } from '@nestjs/config';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * SUS-01/02: Secure cookies and proxy trust, from explicit settings. Before,
 * both followed NODE_ENV=production alone and the proxy hop count was a fixed
 * guess of 1, so a public HTTPS deployment with another NODE_ENV issued
 * non-Secure cookies and rate-limited every client as the proxy's address.
 *
 * Public = NODE_ENV=production, the explicit signal (never inferred). There:
 * cookies are Secure (COOKIE_SECURE=false is refused) and TRUST_PROXY_HOPS
 * must be set (never guessed). An https FRONTEND_URL on a non-local host
 * outside production only produces a warning: tests and local proxies use such
 * origins over plain HTTP, so it cannot prove the deployment is public. Anywhere: Secure cookies need
 * at least one trusted proxy, because this API serves plain HTTP and would
 * otherwise never see HTTPS, so express-session would silently set no cookie.
 * Local HTTP (development, nothing set) keeps working: not Secure, no proxy.
 */
export const transportSettings = (config: ConfigService) => {
  const env = config.get<string>('NODE_ENV');
  const httpsFrontend = (config.get<string>('FRONTEND_URL') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .some((origin) => {
      try {
        const url = new URL(origin);
        return url.protocol === 'https:' && !LOCAL_HOSTS.has(url.hostname);
      } catch {
        return false;
      }
    });
  const isPublic = env === 'production';
  const why = 'NODE_ENV=production';

  const rawSecure = config.get<string>('COOKIE_SECURE')?.trim();
  if (rawSecure && rawSecure !== 'true' && rawSecure !== 'false') {
    throw new Error(`COOKIE_SECURE must be true or false (got "${rawSecure}").`);
  }
  const rawHops = config.get<string>('TRUST_PROXY_HOPS')?.trim();
  if (rawHops && !/^[0-9]$/.test(rawHops)) {
    throw new Error(`TRUST_PROXY_HOPS must be a whole number from 0 to 9 (got "${rawHops}").`);
  }

  const secureCookies = rawSecure ? rawSecure === 'true' : isPublic;
  if (isPublic && !secureCookies) {
    throw new Error(`COOKIE_SECURE=false is not allowed here (${why}): session cookies must be Secure. Remove COOKIE_SECURE.`);
  }
  if (isPublic && !rawHops) {
    throw new Error(
      `TRUST_PROXY_HOPS is required here (${why}). Set it to the number of trusted X-Forwarded-For entries in front of this API, measured on the ` +
        'deployment (a platform edge may add more than one; Railway needs 2). It is never guessed: too few gives every request a proxy address, so no per-client limits; too many lets clients forge theirs.',
    );
  }
  const trustProxyHops = rawHops ? Number(rawHops) : 0;
  if (secureCookies && trustProxyHops === 0) {
    throw new Error(
      'Secure cookies need TRUST_PROXY_HOPS of at least 1: this API serves plain HTTP behind a TLS proxy, and without trusting it no request looks HTTPS, ' +
        'so no session cookie would ever be set. Set TRUST_PROXY_HOPS, or for local HTTP leave COOKIE_SECURE unset.',
    );
  }
  const warning =
    !isPublic && httpsFrontend && !secureCookies
      ? 'FRONTEND_URL is a public https address but NODE_ENV is not production: session cookies are not Secure and no proxy is trusted. ' +
        'For a public deployment set NODE_ENV=production and TRUST_PROXY_HOPS.'
      : null;
  return { secureCookies, trustProxyHops, warning };
};
