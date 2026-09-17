// Request authorisation. One shared secret, sent in a request header, guards
// every API route. The secret is not accepted in the query string, because URLs
// are recorded in access logs and browser history.

import 'server-only';

import { createHash, timingSafeEqual } from 'node:crypto';

import { SECRET_HEADER } from './protocol';

/**
 * Compares SHA-256 digests with timingSafeEqual. timingSafeEqual throws on a
 * length mismatch, and a length check before it would leak the secret's length.
 * Hashing both sides makes every comparison 32 bytes against 32 bytes, so
 * neither the length nor the first differing byte affects the response time.
 */
export function sameSecret(supplied: string, expected: string): boolean {
  const a = createHash('sha256').update(supplied, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function authorized(req: Request): boolean {
  const expected = process.env.NETCAPTURE_SECRET;
  // An unset secret denies all access rather than allowing it.
  if (!expected) return false;
  return sameSecret(req.headers.get(SECRET_HEADER) ?? '', expected);
}
