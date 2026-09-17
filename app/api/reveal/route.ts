// POST /api/reveal: returns NETCAPTURE_SECRET to a caller that knows
// NETCAPTURE_REVEAL_PASSWORD, so a machine without the repo can configure the
// extension. Not part of the protocol.
//
// The check runs on the server, so the secret is never in the page's HTML.
// Attempts are rate limited per IP. The endpoint is disabled when either
// environment variable is unset; it never falls back to a default password.

import { sameSecret } from '../../../lib/auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 15;

const NO_STORE = { 'Cache-Control': 'no-store' };

const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 8;

/**
 * Per-IP attempt counter, in memory. It lives only as long as the instance
 * does, so each instance counts separately and a cold start resets the count.
 * That is enough to slow an unattended script.
 */
const attempts = new Map<string, { count: number; resetAt: number }>();

function rateLimit(ip: string): boolean {
  const now = Date.now();
  const record = attempts.get(ip);
  if (!record || now > record.resetAt) {
    attempts.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  record.count += 1;
  return record.count <= MAX_ATTEMPTS;
}


export async function POST(req: Request): Promise<Response> {
  const expected = process.env.NETCAPTURE_REVEAL_PASSWORD;
  const secret = process.env.NETCAPTURE_SECRET;
  if (!expected || !secret) {
    return Response.json({ error: 'reveal is not configured' }, { status: 503, headers: NO_STORE });
  }

  const ip = (req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0]!.trim();
  if (!rateLimit(ip)) {
    return Response.json(
      { error: 'Too many attempts. Try again in ten minutes.' },
      { status: 429, headers: NO_STORE },
    );
  }

  let password = '';
  try {
    password = String(((await req.json()) as { password?: unknown })?.password ?? '');
  } catch {
    return Response.json({ error: 'bad request' }, { status: 400, headers: NO_STORE });
  }

  if (!sameSecret(password, expected)) {
    // A fixed delay on failure, so a sweep cannot run at full request rate.
    await new Promise((r) => setTimeout(r, 600));
    return Response.json({ error: 'wrong password' }, { status: 401, headers: NO_STORE });
  }

  return Response.json({ secret }, { headers: NO_STORE });
}
