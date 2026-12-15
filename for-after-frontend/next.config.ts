import { readFileSync } from 'node:fs';
import type { NextConfig } from 'next';

// Step 3 deploy provenance: `git archive` writes the commit into REVISION (.gitattributes export-subst); a checkout
// keeps the placeholder, so no header is sent.
const revision = (() => {
  try {
    const value = readFileSync('REVISION', 'utf8').trim();
    return /^[0-9a-f]{40}$/.test(value) ? value.slice(0, 12) : null;
  } catch {
    return null;
  }
})();

// Conservative headers only. A Content-Security-Policy is deferred until the
// staging domains are known (it must allow api.forafter.com.au and the media bucket);
// an untested CSP would silently break API calls. The API has its own Helmet.
const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Staging on two *.up.railway.app hosts: that suffix is a public suffix, so
  // the API's SameSite=Lax cookies would be cross-site. API_PROXY_TARGET (the
  // API origin, read at build time) serves /api/v1 from this origin instead;
  // pair it with NEXT_PUBLIC_API_BASE_URL=/api/v1. Unset: no proxy.
  async rewrites() {
    const target = process.env.API_PROXY_TARGET?.replace(/\/+$/, '');
    return target
      ? [{ source: '/api/v1/:path*', destination: `${target}/api/v1/:path*` }]
      : [];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          ...(revision ? [{ key: 'X-Revision', value: revision }] : []),
        ],
      },
      {
        // HSTS only when the request reached the edge over HTTPS (Railway sets X-Forwarded-Proto), so plain-HTTP
        // localhost never gets it. Same max-age as the API's Helmet default; no includeSubDomains/preload until
        // the production domain scope is confirmed.
        source: '/:path*',
        has: [{ type: 'header', key: 'x-forwarded-proto', value: 'https' }],
        headers: [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }],
      },
    ];
  },
};

export default nextConfig;
