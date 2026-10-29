// The snapshot viewer's capability token (design 10.3): what GET /view-token
// gives the web UI for one snapshot event, and what every /view route checks
// before it serves anything. It names that one event, by its capture's
// project and id, the seq of the events file it was sent with and its own
// id, and when it stops being accepted, 15 minutes after it was made:
//
//   base64url("<project>|<id>|<seq>|<event>|<exp>") "." base64url(MAC[0..16])
//
// MAC is HMAC-SHA-256 of the payload's bytes under K = HKDF-SHA-256 of
// NETCAPTURE_SECRET with the info "netcapture-view": the token is read-only,
// needs no storage, and holds nothing of the secret, which no amount of
// tokens gives back, and a new secret refuses every token made under the
// old one. `exp` is in seconds since the epoch.
//
// The token is in the viewer's URLs, the frame's path, rather than in a
// header, as an iframe and the stylesheets, images and fonts it loads cannot
// send one; Referrer-Policy: no-referrer keeps it from leaving with a
// request. Anyone who has it can read that snapshot until it expires, and
// nothing else (lib/view.ts).

import 'server-only';

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

import { safeName } from './storage/shared';

/** How long a token is accepted for, in seconds. */
export const VIEW_TOKEN_SECONDS = 15 * 60;
/** The bytes of the MAC a token carries: the first 16 of the HMAC. */
const MAC_BYTES = 16;
/** The longest event id a token names. */
const MAX_EVENT_ID = 200;

/** What a token names: one snapshot event of one capture, and until when. */
export interface ViewClaims {
  project: string;
  id: string;
  /** The seq of the events file the event was sent with. */
  seq: number;
  /** The event's own `id`. */
  event: string;
  /** When the token stops being accepted, in seconds since the epoch. */
  exp: number;
}

/** K, the key tokens are made with: HKDF-SHA-256 of the secret, no salt, info "netcapture-view", 32 bytes. */
export function viewKey(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), Buffer.from('netcapture-view', 'utf8'), 32));
}

const mac = (secret: string, payload: Buffer) => createHmac('sha256', viewKey(secret)).update(payload).digest().subarray(0, MAC_BYTES);

/** Whether an event id can be named by a token: a string of 1 to 200 characters, none of them a control character. */
export function isEventId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_EVENT_ID && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * A token for one snapshot event, made with `secret` at `now` (ms), and the
 * time it expires. Throws for a name, a seq or an event id a token cannot
 * hold, which a route has refused before.
 */
export function makeViewToken(
  claims: Omit<ViewClaims, 'exp'>,
  secret: string,
  now: number = Date.now(),
): { token: string; expires: Date } {
  const { project, id, seq, event } = claims;
  if (!secret) throw new Error('makeViewToken: no secret');
  if (safeName(project) !== project || safeName(id) !== id) throw new Error('makeViewToken: a project or capture name a route would refuse');
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('makeViewToken: seq must be an integer of 1 or more');
  if (!isEventId(event)) throw new Error('makeViewToken: an event id a token cannot name');
  const exp = Math.floor(now / 1000) + VIEW_TOKEN_SECONDS;
  const payload = Buffer.from(`${project}|${id}|${seq}|${event}|${exp}`, 'utf8');
  return { token: `${payload.toString('base64url')}.${mac(secret, payload).toString('base64url')}`, expires: new Date(exp * 1000) };
}

/**
 * The claims of `token` when `secret` made it, it has not expired at `now`
 * (ms) and it names what a token can; null for anything else: another
 * secret's, one altered in any character, one expired, or one that says it
 * lasts longer than a token is made to. Each part is read only in the form
 * makeViewToken() writes, so that no other spelling of the same bytes is
 * accepted, and the MAC compared in constant time.
 */
export function readViewToken(token: unknown, secret: string | undefined, now: number = Date.now()): ViewClaims | null {
  if (!secret || typeof token !== 'string' || token.length > 1024) return null;
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!m) return null;
  const payload = Buffer.from(m[1]!, 'base64url');
  const given = Buffer.from(m[2]!, 'base64url');
  if (payload.toString('base64url') !== m[1] || given.toString('base64url') !== m[2] || given.length !== MAC_BYTES) return null;
  if (!timingSafeEqual(given, mac(secret, payload))) return null;
  const text = payload.toString('utf8');
  const parts = text.split('|');
  if (parts.length < 5 || Buffer.from(text, 'utf8').compare(payload) !== 0) return null;
  const [project, id, rawSeq] = parts as [string, string, string];
  const rawExp = parts.at(-1)!;
  const event = parts.slice(3, -1).join('|');
  if (safeName(project) !== project || safeName(id) !== id || !isEventId(event)) return null;
  if (!/^[1-9][0-9]{0,15}$/.test(rawSeq) || !/^[1-9][0-9]{0,15}$/.test(rawExp)) return null;
  const seq = Number(rawSeq);
  const exp = Number(rawExp);
  if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(exp)) return null;
  const at = Math.floor(now / 1000);
  // Expired, or made to last longer than a token is, as by a clock that has gone back since.
  if (exp <= at || exp > at + VIEW_TOKEN_SECONDS + 60) return null;
  return { project, id, seq, event, exp };
}
