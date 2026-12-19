// Public readiness for the outside uptime monitor: this server, then the private API with PostgreSQL and Redis
// (its /health/ready). Answers only healthy or not; any failure or a slow answer is 503.
export const dynamic = 'force-dynamic';

export async function GET() {
  const target = process.env.API_PROXY_TARGET?.replace(/\/+$/, '');
  let ready = false;
  try {
    const res = await fetch(`${target}/health/ready`, { method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) });
    ready = res.ok;
  } catch {
    // Unreachable, too slow or not configured.
  }
  return Response.json({ status: ready ? 'ok' : 'unavailable' }, { status: ready ? 200 : 503, headers: { 'Cache-Control': 'no-store' } });
}
