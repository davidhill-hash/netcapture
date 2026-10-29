// What a report masks of the values it keeps (docs/export.md, What is
// kept): a digest holds facts, and of values only a few examples per leaf
// and the few values of a field that has few, each masked here first. The
// rules are the network masker's (extension/mask.js), whose words name a
// credential, and its card rule, with those of a token added: a value under
// a name that says csrf, xsrf, nonce, token, secret, session, signature,
// auth or an API key, a JWT, and a long hex or base64 string. A UUID is an
// identifier, and kept. Pure.

// A classic script that defines globalThis.netcaptureMask (see its header).
import '../../extension/mask.js';

const MASK = globalThis.netcaptureMask;

const TOKEN_WORDS = new Set(['csrf', 'xsrf', 'nonce', 'token', 'secret', 'session', 'sessid', 'sid', 'signature', 'sig', 'apikey', 'auth', 'authorization', 'bearer', 'jwt', 'cookie']);
const TOKEN_PHRASES = [
  ['api', 'key'],
  ['access', 'key'],
  ['client', 'secret'],
];
const MARKER = /^\[masked:([a-z-]+)\]$/;
const JWT = /^eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*$/;
const HEX = /^[0-9a-f]{32,}$/i;
const BASE64 = /^[A-Za-z0-9+/_-]{24,}={0,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `name` or `parent` names a token: its words, as the masker splits them. */
function namesToken(name, parent) {
  for (const key of [name, parent]) {
    if (!key) continue;
    const words = MASK.words(key);
    if (words.some((w) => TOKEN_WORDS.has(w))) return true;
    for (const phrase of TOKEN_PHRASES) for (let i = 0; i + 1 < words.length; i++) if (words[i] === phrase[0] && words[i + 1] === phrase[1]) return true;
  }
  return false;
}

/** Whether a string looks like a token whatever its name: a JWT, long hex, or base64 that mixes letters and digits. */
export function looksLikeToken(text) {
  if (UUID.test(text)) return false;
  if (JWT.test(text) || HEX.test(text)) return true;
  if (!BASE64.test(text)) return false;
  return text.endsWith('=') || (/[A-Z]/.test(text) && /[a-z]/.test(text) && /\d/.test(text));
}

/**
 * `value` as a report may keep it: { value, masked }, the value itself and
 * null, or `[masked:<reason>]` and the reason. `name` is the key, field or
 * header it was sent under, and `parent` the one that holds it. Only
 * strings and numbers are ever masked.
 */
export function maskedValue(name, parent, value) {
  if (typeof value !== 'string' && typeof value !== 'number') return { value, masked: null };
  const text = String(value);
  const marker = MARKER.exec(text);
  if (marker) return { value: text, masked: marker[1] };
  if (text === '') return { value, masked: null };
  const reason =
    MASK.keyReason(name ?? '', parent ?? '', text) ??
    (MASK.cardsAllowed(name ?? '', parent ?? '') && MASK.cardIn(text) ? 'card' : null) ??
    (namesToken(name, parent) || (typeof value === 'string' && looksLikeToken(text)) ? 'token' : null);
  return reason ? { value: `[masked:${reason}]`, masked: reason } : { value, masked: null };
}

/**
 * A resource's URL as a report prints it: its origin and path, a segment
 * that is a token masked, and each value of its query masked as a value
 * sent under its name is (maskedValue()), as a signed URL carries one;
 * without its fragment. What is not a URL is given back as it is.
 */
export function maskedUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return String(url);
  }
  const path = parsed.pathname
    .split('/')
    .map((segment) => {
      let text = segment;
      try {
        text = decodeURIComponent(segment);
      } catch {
        /* as written */
      }
      return segment && looksLikeToken(text) ? '[masked:token]' : segment;
    })
    .join('/');
  const query = parsed.search
    ? `?${parsed.search
        .slice(1)
        .split('&')
        .map((pair) => {
          const eq = pair.indexOf('=');
          if (eq === -1) return pair;
          let name = pair.slice(0, eq);
          let value = pair.slice(eq + 1);
          try {
            name = decodeURIComponent(name.replace(/\+/g, ' '));
            value = decodeURIComponent(value.replace(/\+/g, ' '));
          } catch {
            /* as written */
          }
          const masked = maskedValue(name, '', value);
          return masked.masked ? `${pair.slice(0, eq)}=${masked.value}` : pair;
        })
        .join('&')}`
    : '';
  return `${parsed.origin}${path}${query}`;
}
