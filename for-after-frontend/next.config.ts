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

// Step 3 CSP, production builds only (`next dev` needs eval for HMR). The API is same-origin through the /api/v1
// proxy; the browser also talks to the media bucket directly (presigned POST uploads, signed playback URLs), whose
// exact virtual-hosted origin differs per environment: CSP_MEDIA_ORIGINS, read at build time (comma-separated https
// origins). Scripts keep 'unsafe-inline': the App Router's inline bootstrap needs it unless every page renders
// dynamically with a per-request nonce. shortcut: no nonce; move to nonces if an XSS sink ever appears.
const mediaOrigins = (process.env.CSP_MEDIA_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => /^https:\/\/[a-z0-9.-]+$/i.test(s));
// A direct API origin (NEXT_PUBLIC_API_BASE_URL absolute, no /api/v1 proxy) must be reachable too; '/api/v1' adds none.
const apiOrigin = /^https?:\/\//.test(process.env.NEXT_PUBLIC_API_BASE_URL ?? '')
  ? new URL(process.env.NEXT_PUBLIC_API_BASE_URL!).origin
  : '';
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${mediaOrigins.join(' ')}`,
  `media-src 'self' blob: ${mediaOrigins.join(' ')}`,
  `connect-src 'self' ${[apiOrigin, ...mediaOrigins].filter(Boolean).join(' ')}`,
  "font-src 'self' data:",
  "frame-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
].map((d) => d.trim()).join('; ');
if (process.env.NODE_ENV === 'production' && !mediaOrigins.length) {
  console.warn('CSP_MEDIA_ORIGINS is empty: this build blocks every media upload and playback (set the bucket origin).');
}

// The API has its own Helmet.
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
          ...(process.env.NODE_ENV === 'production' ? [{ key: 'Content-Security-Policy', value: csp }] : []),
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
