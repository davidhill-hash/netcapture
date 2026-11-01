// Translates CDP Network events into HAR 1.2 entries. Records are keyed by the
// target that reported them, so navigations, new tabs, popups, iframes and
// workers all land in one timeline.
//
// Two CDP details this file depends on:
//
//   - The *ExtraInfo events carry the headers as they went on the wire,
//     cookies included. Chrome sends them from the network service, out of
//     step with the other events: before requestWillBeSent, or after
//     loadingFinished. They are matched to requests by order, not arrival,
//     and a finished request whose response says they are coming waits a
//     moment for them before it is emitted.
//   - A redirect reuses the same requestId. Chrome reports the previous
//     response on the next requestWillBeSent, so each hop ends at that point
//     and a new one starts.

import { byteSize, utf8Length } from './batch.js';
// Whether a tab's document has a title of its own, and its title masked.
import { documentTitle, maskTitle } from './title.js';
// A classic script that defines globalThis.netcaptureMask (see its header).
import './mask.js';

const MASK = globalThis.netcaptureMask;
/** The version of the masking rules, which a capture's policy pins (see resolvePolicy() in policy.js). */
export const MASK_RULES = MASK.RULES;

const SENSITIVE = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
]);

/**
 * How long a finished request waits for its ExtraInfo events. They come from
 * the network service and can arrive a few milliseconds after
 * loadingFinished; the entry is emitted without what has not come by then.
 */
const EXTRA_INFO_WAIT_MS = 500;
/** How long ExtraInfo events are kept for a request Chrome has not reported yet. */
const ORPHAN_EXTRA_INFO_MS = 30_000;

/** The most live values a capture keeps for the URLs of the documents they masked. See Capture.pinned. */
const PINNED_MAX = 100;

/**
 * A live channel's frames go out as a segment once there are `frames` of
 * them, or `bytes` of their data, or `ms` after the first of them, and a
 * frame larger than `frameBytes` bytes is clipped to them. See queueFrame().
 */
export const SEGMENTS = Object.freeze({ ms: 10_000, bytes: 262_144, frames: 500, frameBytes: 65_536 });

/**
 * The most response body bytes the worker holds at once: from when a body is
 * asked of Chrome, through masking, until its entry is stored, which with
 * the blobs feature includes hashing the body (see fileBlobs() in
 * background.js). A body that would take more waits for those ahead of it,
 * and one Chrome discards meanwhile is kept as unavailable. Under No limit a
 * page can load many bodies of up to 32 MiB at once, which the worker would
 * otherwise hold together. See BodyBudget.
 */
export const BODIES_IN_FLIGHT = 128 * 1024 * 1024;

/**
 * A semaphore counted in bytes: acquire(n) resolves to a permit once n bytes
 * fit beside those of the permits not yet released, or no other permit is
 * held, so that a body larger than the whole budget still goes, alone.
 * Waiters are served in turn, so a large body is not passed over for ever by
 * small ones. A permit's resize() counts it again, as the size a body turns
 * out to have once read, without waiting; release() frees it, once.
 */
export class BodyBudget {
  constructor(limit = BODIES_IN_FLIGHT) {
    this.limit = limit;
    this.used = 0;
    this.held = 0;
    this.queue = [];
    /** The most bytes held at once, and the most permits waiting at once, for the tests. */
    this.peak = 0;
    this.peakWaiting = 0;
  }

  acquire(bytes) {
    const want = Math.max(0, Number(bytes) || 0);
    return new Promise((resolve) => {
      this.queue.push({ want, resolve });
      this.peakWaiting = Math.max(this.peakWaiting, this.queue.length - 1);
      this.pump();
    });
  }

  pump() {
    while (this.queue.length) {
      const { want, resolve } = this.queue[0];
      if (this.held && this.used + want > this.limit) return;
      this.queue.shift();
      this.grant(want, resolve);
    }
  }

  grant(want, resolve) {
    let size = want;
    let released = false;
    this.used += size;
    this.held += 1;
    this.peak = Math.max(this.peak, this.used);
    resolve({
      get size() {
        return size;
      },
      resize: (bytes) => {
        if (released) return;
        const next = Math.max(0, Number(bytes) || 0);
        this.used += next - size;
        size = next;
        this.peak = Math.max(this.peak, this.used);
        this.pump();
      },
      release: () => {
        if (released) return;
        released = true;
        this.used -= size;
        this.held -= 1;
        this.pump();
      },
    });
  }
}

/**
 * How long a body read Chrome has not answered holds its room in the
 * budget, in milliseconds. Chrome does not answer a read of a tab whose page
 * shows a dialog, or is stuck in a script, until it is free again, and the
 * budget is the worker's, every tab's together: a stuck tab's reads would
 * otherwise hold up every other tab's bodies, and their entries, for as long.
 * After this their room is lent back, and the tab reads no more bodies until
 * they answer; a body that comes late counts again once it is read. So a
 * stuck tab holds back at most what it was granted before, which can come
 * in beside what other tabs hold, at most twice the budget at once.
 *
 * A read lent back also asks whether the tab answers at all (see
 * PROBE_REQUEST_ID). One that does, while the read has not answered, lost
 * that answer: rather than holding the tab's bodies up until Stop, the tab
 * reads on, and the body is asked for once more.
 */
export const BODY_LEND_MS = 5_000;

/**
 * The request id of the question a lent read asks of its tab: a body read of
 * a request no page has, which Chrome answers at once, with an error, on a
 * page that is free, and not while the page shows a dialog or runs a
 * script, as it does a body read. Measured in Chrome 156: no answer within 3
 * s while alert() was open or a script ran for 4 s, the error at once
 * otherwise, and a body read asked before it answered first once the dialog
 * closed or the script ended. So an answer to it that comes first means the
 * tab is free and the read's answer was lost; a read that was only slow is
 * asked once more for nothing, the first of its two answers kept.
 */
export const PROBE_REQUEST_ID = 'netcapture.probe';

/**
 * The most a request body asked of Chrome once its request is done can hold
 * (see fetchPostData()), in bytes, which one of unknown length is counted as
 * until it is read: Chrome 156 hands over none of 32 MiB or more, at any
 * maxPostDataSize (measured in headless Chrome, design 2.5).
 */
const POST_READ_MAX = 33_554_432;

/** A request's Content-Length, as its headers on the wire or as the page set them say, or 0. */
function postLength(record) {
  for (const headers of [record.extraRequestHeaders, record.requestHeaders]) {
    const value = headers?.find((h) => h.name.toLowerCase() === 'content-length')?.value;
    const n = Number(value);
    if (value != null && Number.isSafeInteger(n) && n > 0) return Math.min(n, POST_READ_MAX);
  }
  return 0;
}

/** A page's title is clipped to this many characters, as a navigate event's is (page.js). */
const PAGE_TITLE_MAX_CHARS = 300;
/**
 * How long a read of a tab (chrome.tabs.get, for its title) is waited for,
 * in milliseconds. Chrome answers at once; one that does not is given up, so
 * that neither the page's timings nor Stop wait on it.
 */
const TAB_READ_MS = 2000;

/**
 * The response types whose bodies are text, which bodies: 'text' keeps:
 * every text/ type; JSON and JavaScript under their every name; XML, forms
 * and GraphQL; newline-delimited JSON; and every type with a +json or +xml
 * suffix, such as application/problem+json, application/manifest+json,
 * application/atom+xml and image/svg+xml. Chrome gives a response's type
 * without its parameters.
 */
const TEXTUAL =
  /^(?:text\/|application\/(?:json|javascript|x-javascript|ecmascript|x-ecmascript|xml|x-www-form-urlencoded|graphql|(?:x-)?ndjson)|[\w.+-]+\/[\w.+-]*\+(?:json|xml)\s*(?:;|$))/i;
/**
 * A body of no type at all is read up to this size, and kept as text when
 * its bytes are text (see readBody()): a server that sends JSON or a script
 * without a Content-Type is common, and such a body is small.
 */
const UNTYPED_TEXT_MAX_BYTES = 65_536;

/**
 * The origin of `url`, such as https://example.com:8443, or null for a URL
 * without one (about:blank, data:) or one that does not parse. A blob: URL has
 * the origin of the page that made it, and a WebSocket URL that of the same
 * server over HTTP: wss://example.com/socket is https://example.com.
 */
function originOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      parsed.protocol = parsed.protocol === 'ws:' ? 'http:' : 'https:';
    }
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

/**
 * The header netcapture's own clients send the server's secret in. A page that
 * talks to a netcapture server sends it too, as the server's web UI does with
 * every request, and the secret grants every capture on that server, so its
 * value is never recorded, whatever the redaction setting says. Matched
 * within a header's name, so a variant such as x-netcapture-secret-previous
 * is covered too.
 */
const SECRET_HEADER = 'x-netcapture-secret';

const withoutHash = (url) => {
  const text = String(url ?? '');
  const hash = text.indexOf('#');
  return hash === -1 ? text : text.slice(0, hash);
};

/** `text` cut to at most `max` characters, never inside a surrogate pair. */
function clipChars(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** How long the `_error` of a WebSocket that failed is, in characters. */
const SOCKET_ERROR_MAX_CHARS = 200;

/**
 * What `_error` says of a WebSocket that failed, from Chrome's message for
 * it (Network.webSocketFrameError): the message, up to the colon before the
 * first value it quotes, or before a control or format character. Chrome
 * quotes in it the server's response headers as they were sent, bytes and
 * all ("Error during WebSocket handshake: 'Sec-WebSocket-Protocol' header
 * value '…' in response does not match any of sent values"), which the
 * error frame keeps; `_error` holds Chrome's own words, clipped, as it does
 * Chrome's error names for a request that failed.
 */
function socketError(message) {
  if (typeof message !== 'string' || !message) return undefined;
  let end = message.search(/['"\p{Cc}\p{Cf}]/u);
  if (end !== -1) {
    const colon = message.lastIndexOf(':', end);
    if (colon > 0) end = colon;
  }
  const text = clipChars((end === -1 ? message : message.slice(0, end)).trimEnd(), SOCKET_ERROR_MAX_CHARS);
  return text || undefined;
}

/** CDP returns headers as an object whose values may be "\n"-joined duplicates. */
function headerArray(headers, redact) {
  const out = [];
  for (const [name, raw] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    const hidden = lower.includes(SECRET_HEADER) || (redact && SENSITIVE.has(lower));
    const values = String(raw).split('\n');
    for (const value of values) {
      out.push({ name, value: hidden ? '[redacted]' : value });
    }
  }
  return out;
}

function headersSize(headerList) {
  // HAR wants the byte length of the header block, which CDP reports for only
  // some requests, so reconstruct an approximation from the parsed headers.
  return headerList.reduce((sum, h) => sum + h.name.length + h.value.length + 4, 0) + 2;
}

function parseRequestCookies(headerList) {
  const cookieHeader = headerList.find((h) => h.name.toLowerCase() === 'cookie');
  if (!cookieHeader || cookieHeader.value === '[redacted]') return [];
  return cookieHeader.value
    .split(';')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      return eq === -1
        ? { name: pair, value: '' }
        : { name: pair.slice(0, eq), value: pair.slice(eq + 1) };
    });
}

function parseResponseCookies(headerList) {
  return headerList
    .filter((h) => h.name.toLowerCase() === 'set-cookie' && h.value !== '[redacted]')
    .map((h) => {
      const [pair, ...attrs] = h.value.split(';');
      const eq = pair.indexOf('=');
      const cookie = {
        name: eq === -1 ? pair.trim() : pair.slice(0, eq).trim(),
        value: eq === -1 ? '' : pair.slice(eq + 1).trim(),
      };
      for (const attr of attrs) {
        const [k, v] = attr.split('=');
        const key = k.trim().toLowerCase();
        if (key === 'path') cookie.path = (v || '').trim();
        else if (key === 'domain') cookie.domain = (v || '').trim();
        else if (key === 'expires') cookie.expires = (v || '').trim();
        else if (key === 'httponly') cookie.httpOnly = true;
        else if (key === 'secure') cookie.secure = true;
      }
      return cookie;
    });
}

// --- cookie attributes (the Storage stream) ---------------------------------------
//
// With Storage on, the cookies of an entry say more than its headers do:
// those a request sent gain their attributes as Chrome holds them
// (Network.requestWillBeSentExtraInfo's associatedCookies), those Chrome
// withheld from it are listed apart with why, never with their values, and
// those a response set gain their SameSite, their partition when they are
// partitioned, and why Chrome refused to store them
// (responseReceivedExtraInfo's blockedCookies). Values follow Redact cookies
// and auth headers, as the headers do.

/** The most cookies withheld from one request that an entry lists. */
const WITHHELD_MAX = 50;
/** A reason Chrome gives for blocking a cookie (Network.CookieBlockedReason and its kin). */
const COOKIE_REASON = /^[A-Za-z]{1,60}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Chrome's reasons, those that read as one, at most 10. */
function cookieReasons(list) {
  return (Array.isArray(list) ? list : []).filter((r) => typeof r === 'string' && COOKIE_REASON.test(r)).slice(0, 10);
}

/** A cookie's partition key as Chrome gives it: { topLevelSite, hasCrossSiteAncestor }, or a site, in older versions. */
function partitionKeyOf(key) {
  if (typeof key === 'string') return key ? key.slice(0, 2048) : undefined;
  if (!isObject(key) || typeof key.topLevelSite !== 'string') return undefined;
  return { topLevelSite: key.topLevelSite.slice(0, 2048), hasCrossSiteAncestor: key.hasCrossSiteAncestor === true };
}

/** What HAR keeps of a cookie Chrome describes (Network.Cookie), its value aside: expires as an ISO date, none for a session cookie. */
function cookieAttributes(cookie) {
  const out = {};
  if (typeof cookie.domain === 'string' && cookie.domain) out.domain = cookie.domain.slice(0, 253);
  if (typeof cookie.path === 'string' && cookie.path) out.path = cookie.path.slice(0, 2048);
  if (cookie.session !== true && Number.isFinite(cookie.expires) && cookie.expires > 0 && cookie.expires < 8.64e12) out.expires = new Date(cookie.expires * 1000).toISOString();
  out.httpOnly = cookie.httpOnly === true;
  out.secure = cookie.secure === true;
  if (['Strict', 'Lax', 'None'].includes(cookie.sameSite)) out.sameSite = cookie.sameSite;
  const partitionKey = partitionKeyOf(cookie.partitionKey);
  if (partitionKey) out.partitionKey = partitionKey;
  return out;
}

/** The cookies Chrome considered for a request, as associatedCookies gives them: those it sent, and those it withheld. */
function associatedOf(list) {
  const sent = [];
  const withheld = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!isObject(item?.cookie) || typeof item.cookie.name !== 'string') continue;
    (Array.isArray(item.blockedReasons) && item.blockedReasons.length ? withheld : sent).push(item);
  }
  return { sent, withheld };
}

/**
 * A request's cookies with what Chrome said of them (`associated`): each one
 * its Cookie header sent, by name and value, then by name, gains its
 * attributes; with the header redacted, they are those Chrome sent, values
 * redacted. Those it withheld go in `_blockedCookies`, without values.
 */
function detailRequestCookies(request, associated, redact) {
  if (!Array.isArray(associated)) return;
  const { sent, withheld } = associatedOf(associated);
  if (request.cookies.length) {
    const used = new Set();
    for (const cookie of request.cookies) {
      let i = sent.findIndex((item, j) => !used.has(j) && item.cookie.name === cookie.name && item.cookie.value === cookie.value);
      if (i === -1) i = sent.findIndex((item, j) => !used.has(j) && item.cookie.name === cookie.name);
      if (i === -1) continue;
      used.add(i);
      Object.assign(cookie, cookieAttributes(sent[i].cookie));
    }
  } else if (redact && sent.length) {
    request.cookies = sent.map((item) => ({ name: item.cookie.name, value: '[redacted]', ...cookieAttributes(item.cookie) }));
  }
  if (withheld.length) {
    request._blockedCookies = withheld.slice(0, WITHHELD_MAX).map((item) => ({ name: item.cookie.name, ...cookieAttributes(item.cookie), _blocked: cookieReasons(item.blockedReasons) }));
  }
}

/** A SameSite attribute as a Set-Cookie line writes it, as Chrome names it. */
function sameSiteOf(line) {
  const raw = /;\s*samesite\s*=\s*([^;]*)/i.exec(line)?.[1]?.trim().toLowerCase();
  return raw === 'strict' ? 'Strict' : raw === 'lax' ? 'Lax' : raw === 'none' ? 'None' : undefined;
}

/**
 * A response's cookies with what Chrome said of them (`extra`): each one a
 * Set-Cookie line set gains its SameSite, its partition when the line is
 * Partitioned, and why Chrome refused to store it. With Set-Cookie
 * redacted, they are those its lines set, as redactedSetCookies() read
 * them before the lines were redacted, values redacted; without any line,
 * those Chrome said it refused or exempted.
 */
function detailResponseCookies(response, headers, extra, redact) {
  if (!isObject(extra)) return;
  const blocked = (Array.isArray(extra.blocked) ? extra.blocked : []).filter(isObject);
  const exempted = (Array.isArray(extra.exempted) ? extra.exempted : []).filter(isObject);
  if (redact && Array.isArray(extra.redacted) && extra.redacted.length) {
    response.cookies = extra.redacted.map((cookie) => ({ ...cookie }));
  } else if (response.cookies.length) {
    const lines = headers.filter((h) => h.name.toLowerCase() === 'set-cookie' && h.value !== '[redacted]').map((h) => h.value);
    response.cookies.forEach((cookie, i) => {
      const line = lines[i] ?? '';
      const sameSite = sameSiteOf(line);
      if (sameSite) cookie.sameSite = sameSite;
      const refused = blocked.find((b) => b.cookieLine === line);
      const said = refused?.cookie ?? exempted.find((e) => e.cookieLine === line)?.cookie;
      if (/;\s*partitioned\s*(?:;|$)/i.test(line)) {
        const key = partitionKeyOf(said?.partitionKey) ?? partitionKeyOf(extra.partitionKey);
        if (key) cookie.partitionKey = key;
      }
      const reasons = cookieReasons(refused?.blockedReasons);
      if (reasons.length) cookie._blocked = reasons;
    });
  } else if (redact) {
    response.cookies = [...blocked, ...exempted]
      .filter((item) => isObject(item.cookie) && typeof item.cookie.name === 'string')
      .map((item) => {
        const reasons = cookieReasons(item.blockedReasons);
        return { name: item.cookie.name, value: '[redacted]', ...cookieAttributes(item.cookie), ...(reasons.length ? { _blocked: reasons } : {}) };
      });
  }
}

/**
 * With Redact cookies and auth headers on, what the Set-Cookie lines of a
 * response's raw headers (`headers`, as Network.responseReceivedExtraInfo
 * gives them) set, read before they are redacted: each cookie's name and
 * attributes, as detailResponseCookies() gives them, its value redacted.
 * Null without any line. Nothing of a value is kept.
 */
function redactedSetCookies(headers, extra) {
  const lines = [];
  for (const [name, raw] of Object.entries(headers || {})) if (name.toLowerCase() === 'set-cookie') lines.push(...String(raw).split('\n').filter((line) => line.trim()));
  if (!lines.length) return null;
  const list = lines.map((value) => ({ name: 'set-cookie', value }));
  const response = { cookies: parseResponseCookies(list) };
  detailResponseCookies(response, list, extra, false);
  return response.cookies.map((cookie) => ({ ...cookie, value: '[redacted]' }));
}

function queryString(url) {
  try {
    const parsed = new URL(url);
    return [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

// --- request bodies ------------------------------------------------------------
//
// Chrome hands a request body over in requestWillBeSent twice: as postData, a
// string in which a body that is not valid UTF-8 has one character per byte,
// or, for a form a page submits, loses its bytes that are not UTF-8 (each
// with the bytes after it that a sequence would take), and as
// postDataEntries, the exact bytes in base64. A body it did not hand
// over there (too large, or partly a file) is read with getRequestPostData,
// whose base64Encoded says whether the answer is base64. A binary body is
// stored as base64 and marked postData._encoding: 'base64', the way a binary
// response body is marked content.encoding. Before, it was stored unmarked,
// as base64 or one character per byte, and could not be told from text.

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** What `base64` decodes to, as text, when it is UTF-8 with no NUL character in it; else null. */
function utf8Text(base64) {
  try {
    const text = utf8Strict.decode(base64ToBytes(base64));
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/** The number of bytes base64 `text` holds. */
function base64Bytes(text) {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((text.length * 3) / 4) - padding);
}

/**
 * A request body handed over in requestWillBeSent, as { text, base64 }, or
 * null when Chrome did not hand it over there. Without postDataEntries, as
 * from a Chrome that does not send them, the text is kept as it came.
 */
function inlinePostData(request) {
  const text = request?.postData;
  if (text == null) return null;
  const parts = request.postDataEntries;
  const entries = Array.isArray(parts) && parts.length > 0 && parts.every((p) => typeof p?.bytes === 'string');
  // ASCII, which is UTF-8 whatever else it is, when it holds every byte: as
  // many as the entries hold, which their base64 says without decoding it.
  if (!/[^\x00-\x7f]/.test(text) && (!entries || parts.reduce((n, p) => n + base64Bytes(p.bytes), 0) === text.length)) return { text, base64: false };
  if (!entries) return { text, base64: false };
  try {
    const chunks = parts.map((p) => base64ToBytes(p.bytes));
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    try {
      utf8Strict.decode(bytes);
      return { text, base64: false };
    } catch {
      return { text: parts.length === 1 ? parts[0].bytes : bytesToBase64(bytes), base64: true };
    }
  } catch {
    return { text, base64: false }; // entries that are not base64: keep what came
  }
}

function postDataObject(rec) {
  if (rec.postData == null) return undefined;
  const contentType =
    (rec.requestHeaders.find((h) => h.name.toLowerCase() === 'content-type') || {}).value || '';
  const post = { mimeType: contentType, text: rec.postData };
  if (rec.postBase64) {
    post._encoding = 'base64';
  } else if (/x-www-form-urlencoded/i.test(contentType)) {
    post.params = rec.postData
      .split('&')
      .filter(Boolean)
      .map((pair) => {
        const eq = pair.indexOf('=');
        const name = eq === -1 ? pair : pair.slice(0, eq);
        const value = eq === -1 ? '' : pair.slice(eq + 1);
        try {
          return { name: decodeURIComponent(name), value: decodeURIComponent(value) };
        } catch {
          return { name, value };
        }
      });
  }
  return post;
}

// --- operation names ---------------------------------------------------------
//
// GraphQL and JSON-RPC send every operation to one URL, so an entry's URL and
// method say little about what it did. _operation names it, as
// graphql:<name> or jsonrpc:<method>, from the request body, or for GraphQL
// over GET from the query string. Read-time tools can then tell operations on
// one endpoint apart without parsing every body again.

/** A body longer than this is not parsed for an operation name. */
const OPERATION_PARSE_CHARS = 1_000_000;
/** Each name is clipped to this many characters. */
const OPERATION_NAME_CHARS = 100;
/** A batch lists this many names, then counts the rest: graphql:A,B,C(+2). */
const OPERATION_BATCH_NAMES = 3;

const isPlainObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);
const clipName = (name) => name.slice(0, OPERATION_NAME_CHARS);

function joinNames(names) {
  const shown = names.slice(0, OPERATION_BATCH_NAMES).join(',');
  const more = names.length - OPERATION_BATCH_NAMES;
  return more > 0 ? `${shown}(+${more})` : shown;
}

/**
 * Whether `text` reads as a GraphQL document: after any whitespace, commas
 * and comments, a selection set, or an operation or a fragment that goes on
 * to one. Every document has a selection set, and one never opens as a JSON
 * object does, so a field called query that holds a search term ("query
 * builder") or a JSON query (a search API's) does not.
 */
const GRAPHQL_DOCUMENT = /^[\s,]*(?:#[^\n]*\n[\s,]*)*(?:(?:query|mutation|subscription|fragment)\b[^{]*)?\{(?![\s,]*["}])/;
const GRAPHQL_WORD = /[_A-Za-z][_0-9A-Za-z]*/y;

/**
 * The name of the first operation a GraphQL document defines, or null when it
 * is anonymous or there is none. Only the top level is read: comments and
 * strings are skipped, and nothing inside braces, parentheses or brackets is
 * looked at, so a field, an argument or a string that says "query Name" is
 * not taken for an operation.
 */
function graphqlDocumentName(doc) {
  const end = Math.min(doc.length, OPERATION_PARSE_CHARS);
  let depth = 0;
  let operation = false; // an operation keyword was just read: its name, if any, comes next
  let skipWord = false; // a fragment's name, or a variable's or a directive's, comes next
  for (let i = 0; i < end; ) {
    const c = doc[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',' || c === '\uFEFF') {
      i += 1;
    } else if (c === '#') {
      const eol = doc.indexOf('\n', i);
      i = eol === -1 ? end : eol + 1;
    } else if (c === '"') {
      if (operation && depth === 0) return null;
      if (doc.startsWith('"""', i)) {
        let close = doc.indexOf('"""', i + 3);
        while (close !== -1 && doc[close - 1] === '\\') close = doc.indexOf('"""', close + 3);
        i = close === -1 ? end : close + 3;
      } else {
        let j = i + 1;
        while (j < end && doc[j] !== '"' && doc[j] !== '\n') j += doc[j] === '\\' ? 2 : 1;
        i = j + 1;
      }
    } else if (c === '{' || c === '(' || c === '[') {
      // `query {` or `query ($id: ID)`: an operation without a name.
      if (operation && depth === 0) return null;
      depth += 1;
      i += 1;
    } else if (c === '}' || c === ')' || c === ']') {
      depth = Math.max(0, depth - 1);
      i += 1;
    } else if (c === '$' || c === '@') {
      if (operation && depth === 0) return null;
      // Only at the top level, where words are read: a variable or a
      // directive inside a fragment's braces would otherwise leave the flag
      // set after them, and it would swallow the operation keyword after the
      // fragment.
      if (depth === 0) skipWord = true;
      i += 1;
    } else {
      GRAPHQL_WORD.lastIndex = i;
      const word = GRAPHQL_WORD.exec(doc)?.[0];
      if (!word) {
        i += 1;
        continue;
      }
      i += word.length;
      if (depth > 0) continue;
      if (skipWord) {
        skipWord = false;
      } else if (operation) {
        return word;
      } else if (word === 'query' || word === 'mutation' || word === 'subscription') {
        operation = true;
      } else if (word === 'fragment') {
        skipWord = true;
      }
    }
  }
  return null;
}

/**
 * Whether a parsed JSON value is a GraphQL request: a query that reads as
 * GraphQL, a persisted-query hash, or an operationName with the variables
 * or extensions that go with it.
 */
function isGraphqlRequest(request) {
  if (!isPlainObject(request)) return false;
  if (typeof request.query === 'string') return GRAPHQL_DOCUMENT.test(request.query);
  if (isPlainObject(request.extensions?.persistedQuery)) return true;
  return typeof request.operationName === 'string' && request.operationName !== '' && ('variables' in request || 'extensions' in request);
}

/** The name of a GraphQL request: its operationName, the name in its query, its persisted-query hash prefix, or anonymous. */
function graphqlName(request) {
  if (typeof request.operationName === 'string' && request.operationName) return clipName(request.operationName);
  const inQuery = typeof request.query === 'string' ? graphqlDocumentName(request.query) : null;
  if (inQuery) return clipName(inQuery);
  const hash = request.extensions?.persistedQuery?.sha256Hash;
  if (typeof hash === 'string' && hash) return `#${clipName(hash.slice(0, 8))}`;
  return 'anonymous';
}

const isJsonRpcRequest = (request) => isPlainObject(request) && request.jsonrpc === '2.0' && typeof request.method === 'string';

/** The operation a request body performs, or undefined. */
function operationInBody(text, contentType) {
  if (text.length > OPERATION_PARSE_CHARS) return undefined;
  if (/^\s*application\/graphql\s*(?:;|$)/i.test(contentType)) {
    return GRAPHQL_DOCUMENT.test(text) ? `graphql:${clipName(graphqlDocumentName(text) ?? 'anonymous')}` : undefined;
  }
  // Read whatever type the body is declared as: GraphQL clients often send
  // their JSON as text/plain. Cheap tests first, since most bodies are neither.
  if (!/^\s*[[{]/.test(text) || !/"(?:query|operationName|extensions|jsonrpc)"/.test(text)) return undefined;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  const requests = Array.isArray(body) ? body : [body];
  if (!requests.length) return undefined;
  if (requests.every(isGraphqlRequest)) return `graphql:${joinNames(requests.map(graphqlName))}`;
  if (requests.every(isJsonRpcRequest)) return `jsonrpc:${joinNames(requests.map((r) => clipName(r.method)))}`;
  return undefined;
}

/** The GraphQL operation a URL's query string carries, as GraphQL over GET sends it, or undefined. */
function operationInQuery(url) {
  if (!/[?&](?:query|operationName|extensions)=/.test(url)) return undefined;
  let params;
  try {
    params = new URL(url).searchParams;
  } catch {
    return undefined;
  }
  const request = {};
  if (params.has('query')) request.query = params.get('query');
  if (params.has('operationName')) request.operationName = params.get('operationName');
  if (params.has('variables')) request.variables = params.get('variables');
  if (params.has('extensions')) {
    try {
      request.extensions = JSON.parse(params.get('extensions'));
    } catch {
      request.extensions = params.get('extensions');
    }
  }
  return isGraphqlRequest(request) ? `graphql:${graphqlName(request)}` : undefined;
}

/** An entry's _operation, from its request body (HAR postData) or its URL. */
function operationOf(url, post) {
  const text = post?.text && !post._encoding ? post.text : null;
  return (text ? operationInBody(text, post.mimeType || '') : undefined) ?? operationInQuery(url);
}

// --- method overrides --------------------------------------------------------
//
// Forms can only GET and POST, so server-rendered apps send an update or a
// delete as a POST that names the method in a _method field, and some APIs
// name it in an X-HTTP-Method-Override header. _methodOverride records it.

const METHOD_NAME = /^[A-Za-z]{1,16}$/;

/** The value of a plain field of a urlencoded or multipart form body (HAR postData), or undefined. */
function formField(post, name) {
  if (!post?.text) return undefined;
  if (post.params) return post.params.find((p) => p.name === name)?.value;
  const boundary = /^\s*multipart\/form-data\s*;.*?\bboundary=(?:"([^"]+)"|([^\s;]+))/i.exec(post.mimeType || '');
  if (!boundary) return undefined;
  let text = post.text;
  if (post._encoding === 'base64') {
    // A form with a binary file. The fields' names and values are read from
    // its bytes, one character per byte, which leaves ASCII as it is.
    try {
      text = atob(text);
    } catch {
      return undefined;
    }
  }
  for (const part of text.split(`--${boundary[1] ?? boundary[2]}`)) {
    const headEnd = part.indexOf('\r\n\r\n');
    if (headEnd === -1) continue;
    const disposition = /^content-disposition:\s*form-data\s*;(.*)$/im.exec(part.slice(0, headEnd))?.[1];
    // A file part is no field, whatever it is called.
    if (!disposition || /\bfilename\*?=/i.test(disposition)) continue;
    if (/\bname="([^"]*)"/i.exec(disposition)?.[1] !== name) continue;
    return part.slice(headEnd + 4).replace(/\r\n$/, '');
  }
  return undefined;
}

/** An entry's _methodOverride: the method a request asks the server to apply instead of its own, upper-cased, or undefined. */
function methodOverrideOf(method, headers, post) {
  const header = headers.find((h) => h.name.toLowerCase() === 'x-http-method-override')?.value;
  const value = (header ?? formField(post, '_method'))?.trim();
  if (!value || !METHOD_NAME.test(value)) return undefined;
  const override = value.toUpperCase();
  return override === String(method).toUpperCase() ? undefined : override;
}

/**
 * Fill or update a target, as kept in Capture.targets, from a CDP TargetInfo,
 * in place. A frame attached before it has loaded anything has no URL yet,
 * and Chrome reports it with Target.targetInfoChanged once its document
 * commits; an empty URL never replaces one known.
 */
function describeTarget(target, info) {
  target.targetId = info.targetId ?? target.targetId;
  target.type = info.type ?? target.type;
  target.subtype = info.subtype;
  if (info.url) target.url = info.url;
}

/**
 * An entry's _target: { type, url } of the out-of-process frame or the worker
 * (dedicated, shared, service) whose session reported the request, or
 * undefined for the tab's own page. `urlThen` is the target's URL when the
 * request started; a frame attached before it had loaded anything had none
 * yet, and then the URL Chrome reported since is taken. A page target (a
 * prerendering page) is no frame or worker, and is marked by _prerender.
 */
function targetField(target, urlThen) {
  if (!target?.type || target.type === 'page') return undefined;
  const url = urlThen || target.url;
  return url ? { type: target.type, url } : { type: target.type };
}

/** CDP ResourceTiming (offsets in ms from timing.requestTime) to HAR timings. */
function harTimings(timing, totalMs) {
  if (!timing) {
    return {
      timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 0, receive: Math.max(0, totalMs) },
      time: Math.max(0, totalMs),
    };
  }
  const at = (v) => (v == null || v < 0 ? -1 : v);
  const dns = at(timing.dnsEnd) >= 0 && at(timing.dnsStart) >= 0 ? timing.dnsEnd - timing.dnsStart : -1;
  const connect =
    at(timing.connectEnd) >= 0 && at(timing.connectStart) >= 0 ? timing.connectEnd - timing.connectStart : -1;
  const ssl = at(timing.sslEnd) >= 0 && at(timing.sslStart) >= 0 ? timing.sslEnd - timing.sslStart : -1;
  const send = at(timing.sendEnd) >= 0 && at(timing.sendStart) >= 0 ? timing.sendEnd - timing.sendStart : 0;

  const firstNetworkStart = [timing.dnsStart, timing.connectStart, timing.sendStart]
    .filter((v) => v != null && v >= 0)
    .sort((a, b) => a - b)[0];
  const blocked = firstNetworkStart == null ? -1 : Math.max(0, firstNetworkStart);

  const wait =
    at(timing.receiveHeadersEnd) >= 0 && at(timing.sendEnd) >= 0
      ? Math.max(0, timing.receiveHeadersEnd - timing.sendEnd)
      : 0;
  const receive =
    at(timing.receiveHeadersEnd) >= 0 ? Math.max(0, totalMs - timing.receiveHeadersEnd) : Math.max(0, totalMs);

  const timings = { blocked, dns, connect, ssl, send, wait, receive };
  const time = Object.values(timings).reduce((sum, v) => sum + (v > 0 ? v : 0), 0);
  return { timings, time: time || Math.max(0, totalMs) };
}

export class Capture {
  /**
   * @param {object} opts
   * @param {object} opts.config          resolved config (see config.js)
   * @param {(url: string) => boolean} opts.matches  URL filter
   * @param {(url: string) => boolean} [opts.excluded]  whether the exclude
   *        filter leaves out a document at `url`, whose page is then untitled
   * @param {(entry: object) => void} opts.onEntry
   * @param {(page: object) => void} opts.onPage
   * @param {(target: object, method: string, params?: object) => Promise<any>} opts.send
   * @param {() => Array<{value: string, reason: string}>|null} [opts.secrets]
   *        the values the page agent reported for fields whose value is a
   *        credential, which the live-value rule masks (see page.js)
   * @param {() => Promise<void>|null} [opts.synced]
   *        settled once the page agents have handed over every value they
   *        sent before it was asked for, or null when there is none to wait
   *        for (see syncAgents() in background.js)
   * @param {{entry: (entry: object, places: string[]) => void, frame: (frame: object) => void}|null} [opts.links]
   *        value links (links.js), handed each entry and each text frame a
   *        page sends as they were sent, so that what a person typed is
   *        found in them, with where masking replaced values in them
   * @param {(tabId: number) => Promise<{url: string, title: string}|null>} [opts.tabInfo]
   *        chrome.tabs.get, which gives a page its document's title
   * @param {number} [opts.tabReadMs]  see TAB_READ_MS
   * @param {{ms: number, bytes: number, frames: number, frameBytes: number}} [opts.segments]  see SEGMENTS
   * @param {BodyBudget|null} [opts.budget]  the response bodies the worker
   *        holds at once (see BODIES_IN_FLIGHT); a body's permit is released
   *        once what onEntry() returned for its entry has settled. None
   *        counts nothing.
   * @param {number} [opts.lendAfterMs]  see BODY_LEND_MS
   * @param {boolean} [opts.cookies]  the Storage stream is on: each entry's cookies
   *        gain the attributes Chrome reports, and those it withheld or refused
   *        are said so
   */
  constructor({ config, matches, excluded = () => false, onEntry, onPage, send, secrets = () => null, synced = () => null, links = null, tabInfo = async () => null, tabReadMs = TAB_READ_MS, segments = SEGMENTS, budget = null, lendAfterMs = BODY_LEND_MS, cookies = false }) {
    this.config = config;
    /** With Storage on: cookies gain what Chrome says of them (see detailRequestCookies()). */
    this.cookieDetails = Boolean(cookies);
    this.matches = matches;
    this.excluded = excluded;
    this.onEntry = onEntry;
    this.onPage = onPage;
    this.send = send;
    this.secrets = secrets;
    this.synced = synced;
    this.links = links;
    this.tabInfo = tabInfo;
    this.tabReadMs = tabReadMs;
    this.segments = segments;
    this.budget = budget;
    this.lendAfterMs = lendAfterMs;
    /**
     * By tab, its body reads Chrome has not answered for lendAfterMs, whose
     * room was lent back to the budget: { count, done }, `done` settling
     * once they all have. The tab's next reads wait for it (see readBody()).
     */
    this.stalled = new Map();
    /**
     * The hops that ended and whose entries are not stored yet, each with
     * what it waits for (`phase`, since `phaseAt`), for unfiled().
     */
    this.filing = new Set();
    /**
     * The URL each page was opened at, as the tab reported it, unmasked: a
     * title is taken only while the tab still shows it. Kept apart from the
     * page, which is stored and uploaded as it is.
     */
    this.pageUrls = new WeakMap();
    /**
     * The values that masked the URL of a document, and their reasons, at
     * most PINNED_MAX. They stay masked for the rest of the capture: what
     * the page loads carries its URL as a Referer and an initiator long after
     * the page agent forgets the field's value. See liveValues().
     */
    this.pinned = new Map();
    /** What liveValues() last made, and from what. */
    this.liveCache = { from: null, pinned: -1, live: null };

    /**
     * Requests by requestId, namespaced by the target that reported them, from
     * their first event until shortly after they end (see request()).
     */
    this.requests = new Map();
    /** tabId to current page ref, so entries can be grouped by navigation. */
    this.pages = new Map();
    /** Open WebSockets, as live channels (see queueFrame()). */
    this.sockets = new Map();
    /** Open EventSource streams, as live channels, by the key of their request. */
    this.streams = new Map();
    /**
     * The targets Chrome auto-attached in recorded tabs (out-of-process
     * frames, workers, prerendering pages), by `${tabId}:${sessionId}`, as
     * { targetId, type, subtype, url, parent }, `parent` being the target
     * whose session it was attached through, or null for the tab's. Their
     * requests come on their own session, and this says what made them.
     * Kept up to date by Target.targetInfoChanged, and dropped when Chrome
     * detaches the target.
     */
    this.targets = new Map();
    this.pageSeq = 0;
    /**
     * Page ids must be unique for the whole capture, which can outlive this
     * object: a worker restarted mid-capture resumes it with a new Capture,
     * whose count starts again at 1, and every reader keeps the last page per
     * id. The tag stops its page_1 replacing the first worker's.
     */
    this.pageTag = crypto.randomUUID().slice(0, 8);
    this.stats = { entries: 0, dropped: 0, bytes: 0 };
    /**
     * The credential masker (mask.js), unless Mask credentials is off. What
     * it masks is masked here, before an entry or a page leaves this object,
     * so the secrets it covers never reach IndexedDB, an upload or Save .har.
     * A missing setting, as from a version before it, means on.
     */
    this.mask = config.maskCredentials === false ? null : MASK;
    /** The origin of the netcapture server this capture uploads to, or null. See onServer(). */
    this.serverOrigin = originOf(config.serverBase);
    /**
     * Every origin of netcapture's own that nothing is recorded on: the
     * server's, and the origin it serves its snapshot viewer from when it
     * names another (the handshake's viewOrigin), added once it is known
     * (addServerOrigin()). See onServer().
     */
    this.serverOrigins = new Set(this.serverOrigin ? [this.serverOrigin] : []);
    /** The origin each page of the capture opened on, by its id, for what a late addServerOrigin() takes back (pagesOnServer()). */
    this.pageOrigins = new Map();
  }

  /**
   * Whether `url` is on an origin of the netcapture server this capture
   * uploads to: its own, or its snapshot viewer's (serverOrigins). Nothing
   * there is recorded, whatever the URL filters say: the server's web UI
   * sends the secret with every request, and the application's /api/reveal
   * returns it in a body, which header redaction cannot reach; the viewer
   * shows what earlier captures recorded, and a capture of it would be a
   * copy of them. This also leaves out the extension's own requests to the
   * server, should they ever reach a capture: the service worker makes them,
   * and it is never attached. background.js does not attach a tab showing
   * either, and lets go of one that goes there.
   */
  onServer(url) {
    if (!this.serverOrigins.size) return false;
    const origin = originOf(url);
    return origin != null && this.serverOrigins.has(origin);
  }

  /**
   * Record nothing on `origin` either, an http(s) origin of netcapture's own,
   * such as the one its server serves its snapshot viewer from. True when it
   * is new, so that the caller lets go of what it holds there and takes back
   * what was queued from it; false for one known, or for anything that is not
   * an origin as `scheme://host[:port]`. What is under way there when it is
   * added is emitted no more.
   */
  addServerOrigin(origin) {
    if (typeof origin !== 'string' || !/^https?:\/\//.test(origin) || originOf(origin) !== origin || this.serverOrigins.has(origin)) return false;
    this.serverOrigins.add(origin);
    return true;
  }

  /** The ids of the capture's pages that opened on one of the origins of onServer(), as one added late can have. */
  pagesOnServer() {
    return new Set([...this.pageOrigins].filter(([, origin]) => this.serverOrigins.has(origin)).map(([id]) => id));
  }

  /** Hand a page on to be queued, unless what it opened on is onServer() by now (addServerOrigin()). */
  filePage(page) {
    if (!this.onServer(this.pageUrls.get(page))) this.onPage({ ...page });
  }

  key(source, requestId) {
    return `${source.tabId}:${source.sessionId || 'root'}:${requestId}`;
  }

  target(source) {
    return source.sessionId
      ? { tabId: source.tabId, sessionId: source.sessionId }
      : { tabId: source.tabId };
  }

  /** A URL as the capture records it: masked, unless masking is off. */
  maskUrl(url) {
    return this.mask ? this.mask.maskUrl(url, this.liveValues()) : url;
  }

  /** A page's title masked as a URL is (see maskTitle() in title.js). */
  maskTitle(title) {
    return maskTitle(title, (url) => this.maskUrl(url));
  }

  /**
   * The values the live-value rule masks now, made ready by mask.js: those
   * the page agent reported, which `secrets` gives, and those pinned. Made
   * again only when either changed. Null with masking off.
   */
  liveValues() {
    if (!this.mask) return null;
    let from = null;
    try {
      from = this.secrets();
    } catch (err) {
      console.warn('[har] live values', String(err));
    }
    const cache = this.liveCache;
    if (cache.live && cache.from === from && cache.pinned === this.pinned.size) return cache.live;
    const list = Array.isArray(from) ? [...from] : [];
    for (const [value, reason] of this.pinned) list.push({ value, reason });
    this.liveCache = { from, pinned: this.pinned.size, live: this.mask.liveValues(list) };
    return this.liveCache.live;
  }

  /**
   * What to wait for before masking what a page sent, or null when there is
   * nothing to wait for: masking is off, or no page agent is armed or on its
   * way. Never rejects.
   *
   * The agent sends a credential's value over its port before the page's
   * own listeners run, and so before the page can send it, but the debugger
   * reports what the page sends on a channel of its own, which may reach
   * the worker first: a one-time code a page sends the moment its last digit
   * is typed would be masked by the values known without it. Once this has
   * settled, every value the agents sent before it was asked for is known,
   * those of every tab's agents, which mask what every tab sends.
   */
  agentsSynced() {
    if (!this.mask) return null;
    let wait = null;
    try {
      wait = this.synced();
    } catch (err) {
      console.warn('[har] agent sync', String(err));
    }
    return wait ? Promise.resolve(wait).catch((err) => console.warn('[har] agent sync', String(err))) : null;
  }

  /**
   * Hand value links what a request or frame sent, as it was sent, with
   * where masking replaced values in it: an entry and its `_masked` places,
   * or { tabId, req, index, text, t, places } of a frame. A masked value
   * links there only, and nothing else does. A failure there costs the
   * links, never the entry.
   */
  link(kind, ...args) {
    if (typeof this.links?.[kind] !== 'function') return;
    try {
      this.links[kind](...args);
    } catch (err) {
      console.warn('[har] links', String(err));
    }
  }

  /**
   * Mask an entry (see maskEntry()), and hand value links its request as it
   * was sent, the URL and body masking replaces taken before, with where it
   * was masked.
   */
  maskAndLink(entry, opts) {
    const request = this.links ? entry.request : null;
    const post = request?.postData;
    const sent = request && {
      startedDateTime: entry.startedDateTime,
      _tabId: entry._tabId,
      _requestId: entry._requestId,
      request: { url: request.url, postData: post && { text: post.text, mimeType: post.mimeType, _encoding: post._encoding } },
    };
    this.maskEntry(entry, opts);
    if (sent) this.link('entry', sent, (entry._masked ?? []).map((m) => m.at));
  }

  /** Mask an entry in place, and keep the live values that masked a document's URL. */
  maskEntry(entry, opts = {}) {
    if (!this.mask) return;
    const live = this.liveValues();
    const document = entry._resourceType === 'Document';
    this.mask.maskEntry(entry, {
      ...opts,
      live,
      onLive: (value, at) => {
        if (!document || !at.startsWith('url') || this.pinned.has(value) || this.pinned.size >= PINNED_MAX) return;
        const reason = live.exact.get(value)?.reason;
        if (reason) this.pinned.set(value, reason);
      },
    });
  }

  pageRef(tabId) {
    const page = this.pages.get(tabId);
    return page ? page.id : null;
  }

  /**
   * The document request a navigation loaded, for the navigate event that
   * names it (see page.js): the request `source` made whose id is the
   * navigation's loader id, as { requestId, wallTime } of its last hop, the
   * one the page was loaded from. Null when the capture holds none, as when
   * the URL filters left it out, or it was emitted and forgotten.
   */
  documentRequest(source, loaderId) {
    if (!loaderId) return null;
    const hop = this.requests.get(this.key(source, loaderId))?.hops.findLast((h) => !h.skipped);
    return hop ? { requestId: hop.requestId, wallTime: hop.wallTime } : null;
  }

  async handleEvent(source, method, params) {
    // A session's first event says what it is, should the capture not know.
    if (source.sessionId) this.sessionTarget(source);
    switch (method) {
      case 'Network.requestWillBeSent':
        return this.onRequestWillBeSent(source, params);
      case 'Network.requestWillBeSentExtraInfo':
        return this.onRequestExtraInfo(source, params);
      case 'Network.responseReceived':
        return this.onResponseReceived(source, params);
      case 'Network.responseReceivedExtraInfo':
        return this.onResponseExtraInfo(source, params);
      case 'Network.dataReceived':
        return this.onDataReceived(source, params);
      case 'Network.loadingFinished':
        return this.onLoadingFinished(source, params);
      case 'Network.loadingFailed':
        return this.onLoadingFailed(source, params);
      case 'Network.requestServedFromCache':
        return this.onServedFromCache(source, params);
      case 'Network.eventSourceMessageReceived':
        return this.onEventSourceMessage(source, params);
      case 'Network.webSocketCreated':
      case 'Network.webSocketWillSendHandshakeRequest':
      case 'Network.webSocketHandshakeResponseReceived':
      case 'Network.webSocketFrameSent':
      case 'Network.webSocketFrameReceived':
      case 'Network.webSocketFrameError':
      case 'Network.webSocketClosed':
        return this.onWebSocket(source, method, params);
      case 'Target.attachedToTarget':
        return this.onAttachedToTarget(source, params);
      case 'Target.targetInfoChanged':
        return this.onTargetInfoChanged(source, params);
      case 'Target.detachedFromTarget':
        return this.onDetachedFromTarget(source, params);
      case 'Page.frameNavigated':
        return this.onFrameNavigated(source, params);
      case 'Page.domContentEventFired':
      case 'Page.loadEventFired':
        return this.onPageTiming(source, method, params);
      default:
        return undefined;
    }
  }

  // --- targets -------------------------------------------------------------
  //
  // Chrome reports an auto-attached target's attach and detach on the
  // session it was attached through (the tab's, or for a worker of an
  // out-of-process frame, the frame's), and its changes on that session too.
  // Session ids are unique, so a target is looked up by tab and session.
  //
  // A worker restarted mid-capture resumes it with a new Capture, which saw
  // none of those attaches, and Chrome does not report them again: the
  // auto-attach the resume sets on a tab it adopts is on already, and
  // Chrome 155 reports no target attached before. Their sessions go on
  // sending events, since the old worker enabled the network on them. So a
  // session the capture does not know is looked up when its first event
  // comes (see sessionTarget).

  /**
   * The auto-attached target that `source` is a session of, or null for the
   * tab's own page.
   *
   * For a session not seen attaching, a placeholder is put in the map at
   * once, and Target.getTargetInfo, sent to the session itself, describes
   * it. It is filled in place, as Target.targetInfoChanged updates a target:
   * a request that started meanwhile refers to this object, and its entry
   * reads it when it is emitted (see targetField). Until Chrome answers,
   * `pending` holds the question. Should Chrome not answer, the target stays
   * undescribed, and its requests look like the page's, as they did before.
   */
  sessionTarget(source) {
    if (!source.sessionId) return null;
    const key = `${source.tabId}:${source.sessionId}`;
    let target = this.targets.get(key);
    if (!target) {
      // The session it was attached through is not known: Chrome does not
      // say, so a worker or a frame of a prerendering page looked up this way
      // is not marked _prerender (see prerendering).
      target = { targetId: undefined, type: undefined, subtype: undefined, url: '', parent: null, pending: null };
      this.targets.set(key, target);
      target.pending = this.learnTarget(source, target).finally(() => {
        target.pending = null;
      });
    }
    return target;
  }

  async learnTarget(source, target) {
    try {
      // Without a targetId, the target of the session it is sent to.
      const info = (await this.send(this.target(source), 'Target.getTargetInfo'))?.targetInfo;
      if (info) describeTarget(target, info);
    } catch {
      /* the session is gone, or busy: its requests carry no _target */
    }
  }

  onAttachedToTarget(source, params) {
    if (!params?.sessionId) return;
    const key = `${source.tabId}:${params.sessionId}`;
    // A target already looked up keeps its object, which requests refer to.
    const target = this.targets.get(key) ?? { url: '', pending: null };
    describeTarget(target, params.targetInfo || {});
    // A worker or a frame that a frame or a prerendering page started is
    // attached through that target's session.
    target.parent = this.sessionTarget(source);
    this.targets.set(key, target);
  }

  /**
   * Whether `target` belongs to a page Chrome is prerendering: the nearest
   * page target at or above it, through the sessions it was attached
   * through, has the subtype prerender. A worker or an out-of-process frame
   * of a prerendering page is then its traffic too, and is no longer once
   * the page is shown, when Target.targetInfoChanged drops the subtype.
   * Null while a target on the way is still being looked up (see
   * sessionTarget); false for the tab's own page.
   */
  prerendering(target) {
    for (let t = target; t; t = t.parent) {
      if (t.pending) return null;
      if (t.type === 'page') return t.subtype === 'prerender';
    }
    return false;
  }

  onTargetInfoChanged(source, params) {
    const info = params?.targetInfo;
    if (!info?.targetId) return;
    for (const [key, target] of this.targets) {
      if (target.targetId !== info.targetId || !key.startsWith(`${source.tabId}:`)) continue;
      // Changed in place: a request waiting for the URL of the target it
      // came from (see targetField) reads it from here.
      describeTarget(target, info);
    }
  }

  onDetachedFromTarget(source, params) {
    if (params?.sessionId) this.targets.delete(`${source.tabId}:${params.sessionId}`);
  }

  /**
   * Forget the targets of a tab Chrome detached, or that was closed: its
   * sessions are gone with it, and Chrome reports no detach for them.
   */
  forgetTab(tabId) {
    for (const key of this.targets.keys()) if (key.startsWith(`${tabId}:`)) this.targets.delete(key);
  }

  // --- pages ---------------------------------------------------------------

  async onFrameNavigated(source, params) {
    const frame = params.frame || {};
    if (frame.parentId) return; // only a top-level frame starts a HAR page
    // A page Chrome is prerendering is not the tab's page until it is shown,
    // and its frames start no HAR page: what it loads meanwhile is filed
    // under the page shown, marked _prerender. Opening a page for it when it
    // is shown is not implemented: no Chrome this was tested with prerenders
    // in a recorded tab (docs/extension.md, Limitations), so the activation
    // signal is unverified.
    const made = this.sessionTarget(source);
    if (made?.pending) await made.pending; // a session from before a worker restart: what it is
    if (made?.subtype === 'prerender') return;
    if (this.onServer(frame.url)) {
      // The tab went to the server, and background.js lets go of it. Until it
      // has, its page is no page of the capture's, and its timings are not
      // the previous page's.
      this.pages.delete(source.tabId);
      return;
    }
    // A document the exclude filter leaves out is a page of the capture
    // still, which what its tab requests that the filters let through is
    // filed under, as a single-page app's sign-in view moves on to views
    // that are recorded within it; but its page holds nothing of it, its URL
    // nor its title, as it is no navigate event (page.js).
    const excluded = this.excluded(frame.url || '');
    // The document this navigation loaded was requested, and got its
    // response, before the page existed. Its request id is the navigation's
    // loader id, and it is still in flight: the body reaches the page after
    // the commit. It is filed under the page it created, as DevTools does.
    const req = frame.loaderId != null ? this.requests.get(this.key(source, frame.loaderId)) : null;
    const last = req?.hops.findLast((hop) => !hop.skipped);
    const document = last && !last.emitted ? last : null;
    this.pageSeq += 1;
    const page = {
      id: `page_${this.pageTag}_${this.pageSeq}`,
      // The page starts when its document was requested, as in DevTools, and
      // not when Chrome committed it, after the document's response: no entry
      // filed under a page starts before it, and onContentLoad and onLoad
      // count from the start of the navigation. Without a document to go by,
      // the first of those events starts the count (see onPageTiming).
      startedDateTime: new Date(document?.wallTime ? document.wallTime * 1000 : Date.now()).toISOString(),
      // The page's URL, masked as every URL is: a login form sent with GET
      // carries the password in it. Null until then.
      title: null,
      pageTimings: { onContentLoad: -1, onLoad: -1 },
      _tabId: source.tabId,
      _startTs: document?.startTs ?? null,
    };
    this.pages.set(source.tabId, page);
    this.pageUrls.set(page, frame.url || 'about:blank');
    this.pageOrigins.set(page.id, originOf(frame.url));
    if (document) document.pageref = page.id;
    // The URL may carry a value a page agent sent before the navigation:
    // the page is recorded once the agents have handed them over (see
    // agentsSynced()), and its timings wait for it. Its document's title may
    // have been read meanwhile (see onPageTiming), and is kept.
    const synced = this.agentsSynced();
    if (synced) await synced;
    page.title ??= excluded ? '' : this.maskUrl(frame.url || 'about:blank');
    // A page restored from the back/forward cache fires no DOMContentLoaded:
    // its document, title included, is there already.
    if (params.type === 'BackForwardCacheRestore') await this.readTitle(source.tabId, page);
    this.filePage(page);
  }

  /**
   * Open a page for a tab that was open when recording started, marked
   * `_baseline: true`: it loaded its document before the debugger was
   * attached, so no navigation opens one, and what it requests from now on
   * is filed under it. Titled with its document's title, else its URL, as
   * chrome.tabs.get gives them. None for an empty tab, one on the netcapture
   * server, one whose URL the URL filters leave out, whose document the
   * capture would not have recorded, one that cannot be read, or one whose
   * navigation the debugger reported first, which opened its page. Returns
   * the page, or null.
   */
  async baseline(tabId) {
    if (this.pages.has(tabId)) return null;
    const at = Date.now();
    const info = await this.readTab(tabId);
    const url = typeof info?.url === 'string' ? info.url : '';
    if (!url || url === 'about:blank' || this.onServer(url) || !this.matches(url) || this.pages.has(tabId)) return null;
    this.pageSeq += 1;
    const title = documentTitle(info);
    const page = {
      id: `page_${this.pageTag}_${this.pageSeq}`,
      startedDateTime: new Date(at).toISOString(),
      title: title === null ? this.maskUrl(url) : clipChars(this.maskTitle(title), PAGE_TITLE_MAX_CHARS),
      pageTimings: { onContentLoad: -1, onLoad: -1 },
      _baseline: true,
      _tabId: tabId,
      _startTs: null,
    };
    this.pages.set(tabId, page);
    this.pageUrls.set(page, url);
    this.pageOrigins.set(page.id, originOf(url));
    this.filePage(page);
    return page;
  }

  async onPageTiming(source, method, params) {
    // Only the tab's own page times its HAR page. An out-of-process frame
    // fires DOMContentLoaded and load of its own, and so does a page Chrome
    // is prerendering, on their sessions: taken here, they would replace the
    // timings of the page shown with theirs.
    if (source.sessionId) return;
    const page = this.pages.get(source.tabId);
    if (!page) return;
    if (page._startTs == null) page._startTs = params.timestamp;
    const ms = Math.max(0, (params.timestamp - page._startTs) * 1000);
    if (method === 'Page.domContentEventFired') page.pageTimings.onContentLoad = ms;
    else page.pageTimings.onLoad = ms;
    // The document's head has been read by DOMContentLoaded, its title with it.
    if (method === 'Page.domContentEventFired') await this.readTitle(source.tabId, page);
    // Re-emitted under the same id, once it has its title. The server keeps the last version.
    if (page.title != null) this.filePage(page);
  }

  /** What chrome.tabs.get says of a tab, or null when it fails or does not answer within tabReadMs. */
  readTab(tabId) {
    let timer;
    return Promise.race([
      Promise.resolve()
        .then(() => this.tabInfo(tabId))
        .catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), this.tabReadMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * Title `page` with the title of the document its tab shows, masked like a
   * URL, as page.js masks a navigate event's: while it is still the tab's
   * page, and the tab still shows the URL it was opened at, apart from the
   * fragment. A document without a title of its own keeps its URL. One
   * whose URL the URL filters leave out keeps what it has, its URL, or
   * nothing when the exclude filter left it out: the capture takes what is
   * a document's own only from one it records, as it records its request.
   * Like the URL, it is masked once the page agents have handed over what
   * they sent (see agentsSynced()). Returns whether the title changed.
   */
  async readTitle(tabId, page) {
    if (!this.matches(this.pageUrls.get(page) ?? '')) return false;
    const info = await this.readTab(tabId);
    const current = () => this.pages.get(tabId) === page && withoutHash(info.url) === withoutHash(this.pageUrls.get(page));
    if (!info || !current()) return false;
    const raw = documentTitle(info);
    if (raw === null) return false;
    const synced = this.agentsSynced();
    if (synced) await synced;
    if (!current()) return false;
    const title = clipChars(this.maskTitle(raw), PAGE_TITLE_MAX_CHARS);
    if (title === page.title) return false;
    page.title = title;
    return true;
  }

  // --- requests ------------------------------------------------------------
  //
  // A requestId's events are kept on one object, `req`, whose `hops` are its
  // requests in order: more than one only for a redirect. A hop the URL
  // filter drops stays in the list as `{ skipped: true }`, because the
  // ExtraInfo events are matched to hops by their order (see learnExtraInfo).

  /** The requestId's object, created by whichever of its events comes first. */
  request(key) {
    let req = this.requests.get(key);
    if (!req) {
      req = { key, hops: [], requestExtra: [], responseExtra: [], withExtra: 0, ended: false, settled: false, timer: null };
      this.requests.set(key, req);
      // Normally its requestWillBeSent follows within milliseconds. One that
      // never comes must not keep the headers for the rest of the capture.
      this.arm(req, ORPHAN_EXTRA_INFO_MS);
    }
    return req;
  }

  /** The hop the main events apply to: the latest one, until it ends. */
  current(req) {
    const hop = req?.hops.at(-1);
    return hop && !hop.ended ? hop : null;
  }

  async onRequestWillBeSent(source, params) {
    const key = this.key(source, params.requestId);
    let req = this.requests.get(key);
    if (req?.ended) {
      // An id reused after its request ended: let the old one go first.
      this.settle(req);
      req = null;
    }
    req = req ?? this.request(key);
    if (!req.hops.length) this.disarm(req);

    // A redirect reuses the requestId. Chrome reports the previous hop's
    // response here, on the request it redirected to.
    const previous = this.current(req);
    let redirected = null;
    if (previous && params.redirectResponse) {
      previous.ended = true;
      this.learnExtraInfo(req, previous, params.redirectHasExtraInfo);
      if (!previous.skipped) {
        previous.response = params.redirectResponse;
        previous.timing = params.redirectResponse.timing || previous.timing;
        previous.endTs = params.timestamp;
        previous.redirect = true;
        redirected = previous;
      }
    } else if (previous) {
      // The same request reported again: it takes the place of the first.
      req.hops.pop();
    }

    const url = params.request?.url || '';
    // The server's own requests, and everything a frame of the server's page
    // in another page loads, are left out as the URL filters leave out theirs.
    if (this.onServer(url) || this.onServer(params.documentURL) || !this.matches(url)) {
      this.stats.dropped += 1;
      req.hops.push({ skipped: true, ended: false });
    } else {
      const made = this.sessionTarget(source);
      const inline = inlinePostData(params.request);
      req.hops.push({
        key,
        requestId: params.requestId,
        // The document load the request belongs to. A navigation's request
        // id is its own loader id; a worker's requests have none ('').
        loaderId: params.loaderId || undefined,
        target: this.target(source),
        tabId: source.tabId,
        pageref: this.pageRef(source.tabId),
        url,
        method: params.request?.method || 'GET',
        requestHeaders: headerArray(params.request?.headers, this.config.redactSecrets),
        postData: inline?.text ?? null,
        postBase64: inline?.base64 ?? false,
        hasPostData: Boolean(params.request?.hasPostData),
        wallTime: params.wallTime,
        startTs: params.timestamp,
        resourceType: params.type,
        initiator: params.initiator,
        frameId: params.frameId,
        // The out-of-process frame or the worker that made it, and that
        // target's URL now: a frame can navigate while the request is in
        // flight.
        madeBy: made,
        madeByUrl: made?.url,
        // Made by a page Chrome is prerendering, or by its worker or frame,
        // before the page was shown. For a session still being looked up,
        // decided when the entry is emitted.
        prerender: this.prerendering(made),
        encodedLength: 0,
        decodedLength: 0,
        ended: false,
        // When this worker saw it start, for unfiled().
        seenAt: Date.now(),
      });
    }
    // After the new hop is in place, so that the events after this one find it.
    if (redirected) await this.finish(req, redirected, { skipBody: true });
  }

  /**
   * Record whether a hop's ExtraInfo events are coming, once its response
   * says so, and give it its place among them.
   *
   * Chrome sends the two ExtraInfo events for every hop that has them, from
   * the network service and so out of step with the other events: before the
   * request, or after loadingFinished. A redirect's hops share a requestId, so
   * the n-th ExtraInfo event of each kind belongs to the n-th hop that has
   * any, and a hop's place is known once the hops before it have answered.
   * `has` is undefined when nothing said, as for a request that failed before
   * its response: it takes a place, but nothing waits for it.
   */
  learnExtraInfo(req, hop, has) {
    if (hop.extraIndex !== undefined || hop.noExtraInfo) return;
    if (has === false) {
      hop.noExtraInfo = true;
      return;
    }
    hop.awaitsExtraInfo = has === true;
    hop.extraIndex = req.withExtra;
    req.withExtra += 1;
    this.attachExtraInfo(req, hop);
  }

  attachExtraInfo(req, hop) {
    const i = hop.extraIndex;
    if (i === undefined) return;
    if (req.requestExtra[i] && !hop.extraRequestHeaders) {
      hop.extraRequestHeaders = req.requestExtra[i];
      hop.extraRequestCookies = req.requestCookies?.[i];
    }
    const response = req.responseExtra[i];
    if (response && !hop.extraResponseHeaders) {
      hop.extraResponseHeaders = response.headers;
      hop.extraStatus = response.statusCode;
      hop.extraResponseCookies = response.cookies;
    }
  }

  onRequestExtraInfo(source, params) {
    const req = this.request(this.key(source, params.requestId));
    req.requestExtra.push(headerArray(params.headers, this.config.redactSecrets));
    // What Chrome said of the cookies it considered, at the same index.
    if (this.cookieDetails) (req.requestCookies ??= [])[req.requestExtra.length - 1] = params.associatedCookies ?? null;
    this.extraInfoArrived(req, req.requestExtra.length - 1);
  }

  onResponseExtraInfo(source, params) {
    const req = this.request(this.key(source, params.requestId));
    let cookies;
    if (this.cookieDetails) {
      cookies = { blocked: params.blockedCookies, exempted: params.exemptedCookies, partitionKey: params.cookiePartitionKey };
      // Read from the lines before they are redacted, which leaves nothing of them.
      if (this.config.redactSecrets) cookies.redacted = redactedSetCookies(params.headers, cookies);
    }
    req.responseExtra.push({
      headers: headerArray(params.headers, this.config.redactSecrets),
      statusCode: params.statusCode,
      cookies,
    });
    this.extraInfoArrived(req, req.responseExtra.length - 1);
  }

  extraInfoArrived(req, index) {
    const hop = req.hops.find((h) => h.extraIndex === index);
    if (!hop) return;
    this.attachExtraInfo(req, hop);
    if (!hop.skipped) this.release(req, hop);
  }

  onResponseReceived(source, params) {
    const req = this.requests.get(this.key(source, params.requestId));
    const hop = this.current(req);
    if (!hop) return;
    if (!hop.skipped) {
      hop.response = params.response;
      hop.timing = params.response?.timing || null;
      hop.resourceType = params.type || hop.resourceType;
      if (!hop.pageref) hop.pageref = this.pageRef(source.tabId);
    }
    this.learnExtraInfo(req, hop, params.hasExtraInfo);
    // An EventSource whose stream has begun: a live channel, whose messages
    // come as they are sent, until it ends.
    if (!hop.skipped && hop.resourceType === 'EventSource' && params.response?.status === 200) this.openStream(req, hop, params.timestamp);
  }

  onDataReceived(source, params) {
    const hop = this.current(this.requests.get(this.key(source, params.requestId)));
    if (!hop || hop.skipped) return;
    hop.encodedLength += params.encodedDataLength || 0;
    hop.decodedLength += params.dataLength || 0;
  }

  onServedFromCache(source, params) {
    const hop = this.current(this.requests.get(this.key(source, params.requestId)));
    if (hop && !hop.skipped) hop.fromCache = true;
  }

  /** The request is over: mark its hop ended and its id as on its way out. */
  end(req) {
    const hop = this.current(req);
    req.ended = true;
    if (hop) {
      hop.ended = true;
      this.learnExtraInfo(req, hop, undefined);
    }
    // Kept a moment for ExtraInfo still on its way, then forgotten.
    this.arm(req, EXTRA_INFO_WAIT_MS);
    return hop && !hop.skipped ? hop : null;
  }

  async onLoadingFinished(source, params) {
    const req = this.requests.get(this.key(source, params.requestId));
    const hop = req && this.end(req);
    if (!hop) return;
    if (hop.live) return this.closeStream(req, hop, params.timestamp);
    hop.endTs = params.timestamp;
    if (params.encodedDataLength) hop.encodedLength = params.encodedDataLength;
    await this.finish(req, hop);
  }

  async onLoadingFailed(source, params) {
    const req = this.requests.get(this.key(source, params.requestId));
    const hop = req && this.end(req);
    if (!hop) return;
    if (hop.live) return this.closeStream(req, hop, params.timestamp, params.errorText || 'failed');
    hop.endTs = params.timestamp;
    hop.error = params.errorText || 'failed';
    hop.blockedReason = params.blockedReason;
    hop.canceled = params.canceled;
    await this.finish(req, hop, { skipBody: true });
  }

  /**
   * Read what Chrome may soon discard, the post data and the response body,
   * then emit the hop, or keep it until its ExtraInfo events arrive. Either
   * waits for the page agents to have handed over the values they sent
   * before it ended, which it may carry (see agentsSynced()).
   */
  async finish(req, hop, { skipBody = false } = {}) {
    this.filing.add(hop);
    try {
      this.at(hop, 'room');
      await this.makeRoom(hop, { body: !skipBody && this.shouldFetchBody(hop) });
      this.at(hop, 'post');
      await this.fetchPostData(hop);
      if (!skipBody) {
        this.at(hop, 'body');
        hop.body = await this.readBody(hop);
      }
      const synced = this.agentsSynced();
      if (synced) {
        this.at(hop, 'agents');
        await synced;
      }
      hop.ready = true;
      this.at(hop, 'extra-info');
      this.release(req, hop);
    } finally {
      // A hop emitted meanwhile, as Stop's drain emits one still waiting for
      // its body, went without it: the body's permit is not passed on.
      if (hop.permit && (hop.emitted || !hop.ready)) {
        hop.permit.release();
        hop.permit = null;
      }
      // One that failed, which the worker logs, is waited for no more.
      if (hop.phase !== 'storing' && (hop.emitted || !hop.ready)) this.filing.delete(hop);
    }
  }

  /** Note what a hop waits for now, until its entry is being stored. */
  at(hop, phase) {
    if (hop.phase === 'storing') return;
    hop.phase = phase;
    hop.phaseAt = Date.now();
  }

  /**
   * The requests whose entries are not stored yet, for finding why one is
   * missing (the worker's `unfiled` message): each hop that ended and is
   * on its way, with what it waits for, `phase`, and for how long, `ms`,
   * and each still in flight ('in-flight', since this worker saw it
   * start). A hop waits for its room in the budget of bodies in flight
   * ('room'), its request body ('post'), its response body ('body'), the
   * page agents ('agents'), its ExtraInfo ('extra-info'), and its entry to
   * be stored ('storing'). `lent` marks a body read whose room was lent
   * back (see BODY_LEND_MS), `askedAgain` one asked for again since its tab
   * answered, and `tabStalled` a hop of a tab that reads no bodies now. Its
   * URL is masked as its entry's is.
   */
  unfiled(now = Date.now()) {
    const row = (hop, phase, since) => ({
      requestId: hop.requestId,
      tabId: hop.tabId,
      url: this.maskUrl(hop.url),
      phase,
      ms: now - since,
      ...(hop.lent && { lent: true }),
      ...(hop.askedAgain && { askedAgain: true }),
      ...(this.stalled.has(hop.tabId) && { tabStalled: true }),
    });
    const rows = [...this.filing].map((hop) => row(hop, hop.phase, hop.phaseAt));
    for (const req of this.requests.values()) for (const hop of req.hops) if (!hop.skipped && !hop.ended) rows.push(row(hop, 'in-flight', hop.seenAt));
    return rows;
  }

  /**
   * Emit a hop whose body has been read, unless its response said ExtraInfo
   * events are coming and they have not all arrived. Such a hop waits, at most
   * EXTRA_INFO_WAIT_MS, and is then emitted with whatever has come.
   */
  release(req, hop, { force = false } = {}) {
    if (!hop.ready || hop.emitted) return;
    const waiting = hop.awaitsExtraInfo && (!hop.extraRequestHeaders || !hop.extraResponseHeaders);
    if (waiting && !force && !req.settled) {
      this.arm(req, EXTRA_INFO_WAIT_MS);
      return;
    }
    hop.emitted = true;
    this.emit(hop);
  }

  arm(req, ms) {
    clearTimeout(req.timer);
    req.timer = setTimeout(() => this.settle(req), ms);
  }

  disarm(req) {
    clearTimeout(req.timer);
    req.timer = null;
  }

  /**
   * Stop waiting: emit every hop still waiting for its ExtraInfo, and forget
   * the id once its request is over, or if it never started.
   */
  settle(req) {
    this.disarm(req);
    for (const hop of req.hops) if (!hop.skipped) this.release(req, hop, { force: true });
    if (req.ended || !req.hops.length) {
      req.settled = true;
      if (this.requests.get(req.key) === req) this.requests.delete(req.key);
    }
  }

  // --- live channels ---------------------------------------------------------
  //
  // A WebSocket, and an EventSource's stream (see openStream()), is recorded
  // as it happens, so that a channel open for an hour never sits in the
  // worker's memory, never makes one entry too large to upload, and survives
  // a worker restart up to its last segment. Its handshake entry
  // (_segment: 0) goes out when the handshake completes, with the request
  // and response headers Chrome reports for it; then segments (_segment: 1,
  // 2, ...), each with the frames since the one before, in
  // _webSocketMessages or _eventSourceMessages (see segmentOut()). Readers
  // concatenate them by _requestId (cli/lib/normalise.mjs). 1.0.1 emitted
  // one entry per socket, at its close or at Stop, with no headers, and
  // dropped an event stream's messages.
  //
  // A channel is { kind, key, requestId, tabId, url, method, httpVersion,
  // status, statusText, resourceType, mimeType, pageref, madeBy, madeByUrl,
  // prerender, clock, open, segment, from, lastTs, seg, frames, timer,
  // masking, out, maskedUrl, urlMasked }: `open` once its segments can be
  // cut, a socket's once its handshake completed, a stream's from its
  // start; `segment` the number of the next segment, `from` the monotonic
  // time it starts at, `seg` its frames so far, as { messages, masked,
  // bytes }, `masked` their _masked items by their place in it; `frames` how
  // many frames the channel has had in all; `masking` the masking of the
  // frames sent that wait for the page agents (see onWebSocket()); `out` its
  // entries on their way out, in order, the handshake entry first; and
  // `maskedUrl` its URL as its handshake entry has it, masked, which its
  // segments repeat, with `urlMasked`, the _masked items of it.

  /** A frame's place, a monotonic time, as seconds since the epoch through the channel's clock. */
  wallOf(channel, ts) {
    const { clock } = channel;
    return clock && ts != null ? clock.wall + (ts - clock.ts) : Date.now() / 1000;
  }

  /** Run `step` once a channel's entries before it have gone out, and return its promise, which never rejects. */
  channelOut(channel, step) {
    channel.out = Promise.resolve(channel.out)
      .then(step)
      .catch((err) => console.warn('[har] live channel', String(err)));
    return channel.out;
  }

  /**
   * Add a frame to a channel's next segment, and send the segment once it
   * holds `segments.frames` frames or `segments.bytes` bytes; otherwise
   * `segments.ms` after its first frame. A channel whose handshake has not
   * completed yet keeps them. A frame counts as its size clipped (see
   * clipFrame()), which a frame the page sent that waits to be masked is
   * not yet: a binary frame's base64 at whole bytes of `segments.frameBytes`.
   */
  queueFrame(channel, message, ts) {
    if (ts != null) channel.lastTs = Math.max(channel.lastTs ?? ts, ts);
    const seg = channel.seg;
    seg.messages.push(message);
    channel.frames += 1;
    const kept = message.opcode === 2 ? Math.floor(this.segments.frameBytes / 3) * 4 : this.segments.frameBytes;
    seg.bytes += Math.min(utf8Length(message.data ?? ''), kept) + utf8Length(message.eventName ?? '') + utf8Length(message.eventId ?? '');
    this.segmentDue(channel);
  }

  /** Send a channel's next segment if it is full, or set its timer if it is not. */
  segmentDue(channel) {
    if (!channel.open || !channel.seg.messages.length) return;
    const limits = this.segments;
    if (channel.seg.messages.length >= limits.frames || channel.seg.bytes >= limits.bytes) {
      this.segmentOut(channel, channel.lastTs);
      return;
    }
    if (!channel.timer) channel.timer = setTimeout(() => this.segmentOut(channel, channel.lastTs), limits.ms);
  }

  /**
   * End a channel's next segment: the frames since the last, from where
   * that one ended (or the handshake did) to `endTs`, a monotonic time, the
   * time of its last frame unless the channel closed or the recording
   * stopped. It goes out once the frames it holds that the page sent are
   * masked. A segment with no frames goes out only as the `last`, which says
   * when the channel ended; `error` is why it did, when it failed. Returns
   * the promise of its going out.
   */
  segmentOut(channel, endTs, { last = false, error } = {}) {
    clearTimeout(channel.timer);
    channel.timer = null;
    if (!channel.open || (!last && !channel.seg.messages.length)) return channel.out;
    const { seg, segment, from } = channel;
    const end = endTs == null ? from : from == null ? endTs : Math.max(endTs, from);
    channel.seg = { messages: [], masked: [], bytes: 0 };
    channel.segment += 1;
    channel.from = end;
    const masking = channel.masking;
    return this.channelOut(channel, async () => {
      if (masking) await masking;
      this.emitSegment(channel, seg, { segment, from, end, error });
    });
  }

  /** Emit segment number `segment` of a channel, the frames of `seg`, which lasted from `from` to `end`. */
  emitSegment(channel, seg, { segment, from, end, error }) {
    if (this.onServer(channel.url)) return;
    const time = end != null && from != null ? (end - from) * 1000 : 0;
    const url = channel.maskedUrl ?? channel.url;
    // Frames were stamped on the monotonic clock. Move them to seconds since
    // the epoch, as DevTools does in its own HAR exports.
    const frames = seg.messages.map((m) => ({ ...m, time: this.wallOf(channel, m.time) }));
    const entry = {
      pageref: channel.pageref || undefined,
      startedDateTime: new Date(this.wallOf(channel, from) * 1000).toISOString(),
      time,
      request: {
        method: channel.method,
        url,
        httpVersion: channel.httpVersion,
        headers: [],
        queryString: queryString(url),
        cookies: [],
        headersSize: -1,
        bodySize: -1,
      },
      response: {
        status: channel.status,
        statusText: channel.statusText,
        httpVersion: channel.httpVersion,
        headers: [],
        cookies: [],
        content: { size: 0, mimeType: channel.mimeType },
        redirectURL: '',
        headersSize: -1,
        bodySize: -1,
      },
      cache: {},
      timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 0, receive: time },
      _resourceType: channel.resourceType,
      _requestId: channel.requestId,
      _tabId: channel.tabId,
      _target: targetField(channel.madeBy, channel.madeByUrl),
      _prerender: (channel.prerender ?? this.prerendering(channel.madeBy)) || undefined,
      _segment: segment,
      [channel.kind === 'ws' ? '_webSocketMessages' : '_eventSourceMessages']: frames,
      _error: error,
    };
    // Its frames were masked as they arrived, and value links had them
    // then, and the channel's URL with its handshake entry, masked there,
    // which is the URL it repeats, with where it was masked: a value that
    // masked it then masks it in every segment, whatever the live values
    // are by now.
    const masked = [...seg.masked, ...(channel.urlMasked ?? [])];
    if (masked.length) entry._masked = masked;
    this.maskEntry(entry, { frames: false });
    this.stats.entries += 1;
    this.onEntry(entry);
  }

  /**
   * `data`, a frame's payload, clipped to `segments.frameBytes` bytes: the
   * bytes of its text in UTF-8, cut between characters, or for a binary
   * frame (base64) the bytes it decodes to, cut at whole bytes so that it
   * still decodes. Returns { data, bytes }, `bytes` its length before, or
   * null when it fits.
   */
  clipFrame(data, binary) {
    const max = this.segments.frameBytes;
    if (binary) {
      const bytes = base64Bytes(data);
      return bytes <= max ? null : { data: data.slice(0, Math.floor(max / 3) * 4), bytes };
    }
    const bytes = utf8Length(data);
    if (bytes <= max) return null;
    let used = 0;
    let i = 0;
    while (i < data.length) {
      const c = data.charCodeAt(i);
      const pair = c >= 0xd800 && c <= 0xdbff && (data.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
      const size = c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3;
      if (used + size > max) break;
      used += size;
      i += pair ? 2 : 1;
    }
    return { data: data.slice(0, i), bytes };
  }

  /** Clip a frame's or a message's data in place (see clipFrame()), marking it _truncated with its length in bytes. */
  clipped(message, binary) {
    const cut = this.clipFrame(message.data, binary);
    if (!cut) return message;
    message.data = cut.data;
    message._truncated = true;
    message._bytes = cut.bytes;
    return message;
  }

  // --- event streams --------------------------------------------------------
  //
  // An EventSource's request is an ordinary one until its stream begins, a
  // 200 response: its entry, with the request and response headers, goes
  // out then as its handshake entry (_segment: 0), once Chrome's ExtraInfo
  // events have given the headers on the wire (see release()) and the page
  // agents have handed over what they sent before it (see agentsSynced()),
  // and without a body: the messages Chrome reports one by one, as they are
  // sent, go in segments after it, in _eventSourceMessages, until the stream
  // ends, which Chrome reports as the request finishing, or failing when the
  // page closed it. Segments are cut from the start of the stream, and go
  // out once its handshake entry has.

  /** The stream of `hop`'s EventSource began at `ts`: it is a live channel from here. */
  async openStream(req, hop, ts) {
    if (hop.live) return;
    let filed;
    const live = {
      kind: 'sse',
      key: hop.key,
      requestId: hop.requestId,
      tabId: hop.tabId,
      url: hop.url,
      method: hop.method,
      httpVersion: hop.response?.protocol || 'HTTP/1.1',
      status: hop.response.status,
      statusText: hop.response.statusText || '',
      resourceType: 'EventSource',
      mimeType: hop.response.mimeType || 'text/event-stream',
      pageref: hop.pageref,
      madeBy: hop.madeBy,
      madeByUrl: hop.madeByUrl,
      prerender: hop.prerender,
      clock: hop.wallTime != null && hop.startTs != null ? { ts: hop.startTs, wall: hop.wallTime } : null,
      open: true,
      segment: 1,
      from: ts ?? hop.startTs,
      lastTs: ts ?? null,
      seg: { messages: [], masked: [], bytes: 0 },
      frames: 0,
      timer: null,
      masking: null,
      // Its segments go out after its handshake entry, which emit() files.
      out: new Promise((resolve) => (filed = resolve)),
      filed,
      maskedUrl: null,
      urlMasked: null,
      /** How the stream ended, { ts, error }, once it has. */
      ended: null,
    };
    hop.live = live;
    this.streams.set(hop.key, live);
    // Its handshake entry: the request until its response, whose body is
    // the messages. Its URL may carry a value a page agent sent before it.
    hop.endTs = ts;
    const synced = this.agentsSynced();
    if (synced) await synced;
    hop.ready = true;
    this.release(req, hop);
  }

  onEventSourceMessage(source, params) {
    const stream = this.streams.get(this.key(source, params.requestId));
    if (!stream || stream.ended) return;
    const message = { time: params.timestamp, eventName: params.eventName ?? '', eventId: params.eventId ?? '', data: params.data ?? '' };
    this.queueFrame(stream, this.clipped(message, false), params.timestamp);
  }

  /**
   * A stream ended at `ts`, as the server ended it, or failed with `error`,
   * as when the page closed it: its handshake entry goes out, at once should
   * it still wait for its headers, and its last segment after it. Returns
   * the promise of that.
   */
  closeStream(req, hop, ts, error) {
    const stream = hop.live;
    if (stream.ended) return stream.out;
    stream.ended = { ts, error };
    this.release(req, hop, { force: true });
    return this.endStream(stream);
  }

  /** Send the last segment of a stream, once, ending as `stream.ended` says. */
  endStream(stream) {
    if (this.streams.get(stream.key) !== stream) return stream.out;
    this.streams.delete(stream.key);
    return this.segmentOut(stream, stream.ended.ts, { last: true, error: stream.ended.error });
  }

  // --- websockets ----------------------------------------------------------

  onWebSocket(source, method, params) {
    const key = this.key(source, params.requestId);
    if (method === 'Network.webSocketCreated') {
      if (this.onServer(params.url) || !this.matches(params.url || '')) return;
      const made = this.sessionTarget(source);
      this.sockets.set(key, {
        kind: 'ws',
        key,
        requestId: params.requestId,
        madeBy: made,
        madeByUrl: made?.url,
        prerender: this.prerendering(made),
        url: params.url,
        method: 'GET',
        httpVersion: 'HTTP/1.1',
        status: 101,
        statusText: 'Switching Protocols',
        resourceType: 'WebSocket',
        mimeType: 'x-unknown',
        tabId: source.tabId,
        pageref: this.pageRef(source.tabId),
        startedDateTime: new Date().toISOString(),
        /** The handshake request's monotonic time, which its entry is measured from. */
        startTs: null,
        /** A monotonic time and the wall-clock time it was, to convert frame times. */
        clock: null,
        /** The headers of the handshake request, as Chrome reported them. */
        requestHeaders: [],
        /** Why Chrome said it failed, from a frame error. */
        error: undefined,
        open: false,
        segment: 0,
        from: null,
        /** The latest monotonic time any of its events carried. */
        lastTs: null,
        seg: { messages: [], masked: [], bytes: 0 },
        frames: 0,
        timer: null,
        masking: null,
        out: null,
        maskedUrl: null,
        urlMasked: null,
      });
      return;
    }
    const socket = this.sockets.get(key);
    if (!socket) return;
    if (params.timestamp != null) socket.lastTs = Math.max(socket.lastTs ?? params.timestamp, params.timestamp);
    if (method === 'Network.webSocketWillSendHandshakeRequest') {
      // webSocketCreated carries no time at all, and the frame and close
      // events carry only Chrome's monotonic clock. The handshake is the first
      // event with both a monotonic and a wall-clock time, so it anchors the
      // socket: its start, its duration and the wall time of every frame.
      socket.startTs = params.timestamp;
      socket.clock = { ts: params.timestamp, wall: params.wallTime };
      socket.startedDateTime = new Date(params.wallTime * 1000).toISOString();
      socket.requestHeaders = headerArray(params.request?.headers, this.config.redactSecrets);
      return;
    }
    if (!socket.clock && params.timestamp != null) {
      // A socket that fails before its handshake (a refused connection, a
      // name that does not resolve) still reports a frame error and its
      // close, on the monotonic clock alone. Left unconverted, their times
      // would be seconds since boot among every other socket's seconds since
      // the epoch, so the first of them is paired with the wall clock as it
      // is handled, which is late only by the time Chrome took to deliver it.
      socket.clock = { ts: params.timestamp, wall: Date.now() / 1000 };
    }
    if (method === 'Network.webSocketHandshakeResponseReceived') return this.openSocket(socket, params.timestamp, params.response);
    if (method === 'Network.webSocketClosed') {
      this.sockets.delete(key);
      if (socket.open) return this.segmentOut(socket, params.timestamp, { last: true });
      return this.unopenedSocket(socket, params.timestamp);
    }
    if (method === 'Network.webSocketFrameError') {
      socket.error = socketError(params.errorMessage) ?? socket.error;
      const message = { type: 'error', time: params.timestamp, data: params.errorMessage ?? '' };
      this.queueFrame(socket, this.clipped(message, false), params.timestamp);
      return;
    }
    // A frame sent or received: the socket is open, whatever Chrome said of
    // its handshake.
    if (!socket.open) this.openSocket(socket, params.timestamp, null);
    const message = {
      type: method === 'Network.webSocketFrameSent' ? 'send' : 'receive',
      time: params.timestamp,
      opcode: params.response?.opcode,
      data: params.response?.payloadData ?? '',
    };
    const binary = message.opcode === 2;
    if (message.type !== 'send') {
      this.queueFrame(socket, this.clipped(message, binary), params.timestamp);
      return;
    }
    // Value links count a frame among all the socket's frames, as a reader
    // does once the segments are concatenated; its _masked items count it
    // among those of its segment, so that each entry stands alone.
    const at = { index: socket.frames, place: socket.seg.messages.length, seg: socket.seg };
    // When the page sent it, on the entries' clock, for value links.
    at.t = params.timestamp != null ? this.wallOf(socket, params.timestamp) * 1000 : Date.now();
    if (!this.mask) {
      this.linkFrame(socket, message, at.index, at.t);
      this.queueFrame(socket, this.clipped(message, binary), params.timestamp);
      return;
    }
    // A frame the page sent is masked whole, before it is clipped, with the
    // values the page agents had sent before it arrived: once they have
    // handed them over, in its place among the socket's frames, which its
    // segment waits for (see agentsSynced()). Until then it is held in
    // memory only, as a request body is until its response, and value links
    // are handed it then, as it was sent, with where it was masked.
    const synced = this.agentsSynced();
    if (!synced && !socket.masking) {
      this.maskSent(socket, message, at);
    } else {
      const masking = Promise.all([socket.masking, synced]).then(() => this.maskSent(socket, message, at));
      socket.masking = masking;
      masking.then(() => {
        if (socket.masking === masking) socket.masking = null;
      });
    }
    // In its place, masked or to be.
    this.queueFrame(socket, message, params.timestamp);
  }

  /**
   * Hand value links frame `index` of `socket`, which the page sent at `t`
   * as `text`, whole, when it is text, with where masking replaced values
   * in it: compared there with what was typed, in the worker's memory only.
   */
  linkFrame(socket, message, index, t, text = message.data, places = []) {
    if ((message.opcode != null && message.opcode !== 1) || !text) return;
    this.link('frame', { tabId: socket.tabId, req: socket.requestId, index, text, t, places });
  }

  /**
   * Mask a frame the page sent at `at.t`, frame `at.index` of `socket` and
   * `at.place` of the segment `at.seg`, with the live values known now, then
   * clip it. Value links are handed it as it was sent, with where it was
   * masked.
   */
  maskSent(socket, message, { index, place, seg, t }) {
    const text = message.data;
    let masked = null;
    try {
      masked = this.mask.maskFrame(message, this.liveValues());
    } catch (err) {
      // What could not be masked is not kept, nor linked.
      console.warn('[har] frame masking failed', String(err));
      message.data = '';
      return;
    }
    let places = [];
    if (masked) {
      message.data = masked.text;
      const where = (i, hit) => `frame:${i}${hit.path ? `:${hit.path}` : ''}`;
      places = masked.masked.map((hit) => where(index, hit));
      for (const hit of masked.masked) {
        if (seg.masked.length >= this.mask.MAX_MASKED) break;
        seg.masked.push({ at: where(place, hit), reason: hit.reason });
      }
    }
    this.linkFrame(socket, message, index, t, text, places);
    this.clipped(message, message.opcode === 2);
  }

  /** A handshake entry: the request, and the response's status and headers. */
  handshakeEntry(socket, { status, statusText, responseHeaders, requestHeaders, time, frames, masked, error }) {
    return {
      pageref: socket.pageref || undefined,
      startedDateTime: socket.startedDateTime,
      time,
      request: {
        method: 'GET',
        url: socket.url,
        httpVersion: 'HTTP/1.1',
        headers: requestHeaders,
        queryString: queryString(socket.url),
        cookies: parseRequestCookies(requestHeaders),
        headersSize: requestHeaders.length ? headersSize(requestHeaders) : -1,
        bodySize: -1,
      },
      response: {
        status,
        statusText,
        httpVersion: 'HTTP/1.1',
        headers: responseHeaders,
        cookies: parseResponseCookies(responseHeaders),
        content: { size: 0, mimeType: 'x-unknown' },
        redirectURL: '',
        headersSize: responseHeaders.length ? headersSize(responseHeaders) : -1,
        bodySize: -1,
      },
      cache: {},
      timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: time, receive: 0 },
      _resourceType: 'WebSocket',
      _requestId: socket.requestId,
      _tabId: socket.tabId,
      _target: targetField(socket.madeBy, socket.madeByUrl),
      _prerender: (socket.prerender ?? this.prerendering(socket.madeBy)) || undefined,
      _segment: 0,
      _webSocketMessages: frames,
      _masked: masked?.length ? masked : undefined,
      _error: error,
    };
  }

  /**
   * Emit a socket's handshake entry once the page agents have handed over
   * what they sent before it: its URL may carry a value one sent before the
   * page opened it. Its URL is masked, and value links are handed it, as
   * any request's.
   */
  emitHandshake(socket, entry) {
    const synced = this.agentsSynced();
    return this.channelOut(socket, async () => {
      if (synced) await synced;
      if (this.onServer(socket.url)) return;
      this.maskAndLink(entry, { frames: false });
      socket.maskedUrl = entry.request.url;
      socket.urlMasked = (entry._masked ?? []).filter((item) => item.at.startsWith('url'));
      this.stats.entries += 1;
      this.onEntry(entry);
    });
  }

  /**
   * The handshake completed, at `ts`: emit the socket's handshake entry,
   * with `response` as Chrome reported it (WebSocketResponse), or, when it
   * reported none and frames came, as 101 with no response headers. The
   * socket's segments start here.
   */
  openSocket(socket, ts, response) {
    if (socket.open) return socket.out;
    // The headers on the wire, cookies included, when Chrome reports them
    // with the response; otherwise those it said it would send.
    const wire = response?.requestHeaders && Object.keys(response.requestHeaders).length ? headerArray(response.requestHeaders, this.config.redactSecrets) : null;
    socket.status = response?.status ?? 101;
    socket.statusText = response?.statusText || (socket.status === 101 ? 'Switching Protocols' : '');
    const out = this.emitHandshake(
      socket,
      this.handshakeEntry(socket, {
        status: socket.status,
        statusText: socket.statusText,
        responseHeaders: headerArray(response?.headers, this.config.redactSecrets),
        requestHeaders: wire ?? socket.requestHeaders,
        time: ts != null && socket.startTs != null ? Math.max(0, (ts - socket.startTs) * 1000) : 0,
      }),
    );
    socket.open = true;
    socket.segment = 1;
    socket.from = ts ?? socket.startTs;
    this.segmentDue(socket);
    return out;
  }

  /**
   * A socket that closed at `endTs`, or that the recording stopped, before
   * its handshake completed: one entry, of status 0, with the frame errors
   * Chrome reported and the error it gave, as a request that failed.
   */
  unopenedSocket(socket, endTs, error = socket.error) {
    clearTimeout(socket.timer);
    // A socket that never sent its handshake has nothing to measure from,
    // so it gets 0 rather than NaN.
    const time = endTs != null && socket.startTs != null ? Math.max(0, (endTs - socket.startTs) * 1000) : 0;
    const { seg } = socket;
    const frames = seg.messages.map((m) => ({ ...m, time: this.wallOf(socket, m.time) }));
    return this.emitHandshake(
      socket,
      this.handshakeEntry(socket, {
        status: 0,
        statusText: '',
        responseHeaders: [],
        requestHeaders: socket.requestHeaders,
        time,
        frames: frames.length ? frames : undefined,
        masked: seg.masked,
        error,
      }),
    );
  }

  // --- entry emission ------------------------------------------------------

  shouldFetchBody(record) {
    if (this.config.bodies === 'none') return false;
    const size = record.decodedLength || record.encodedLength || 0;
    if (size > this.config.maxBodyBytes) return false;
    // A cache hit reports no transferred bytes but still has a body.
    if (record.fromCache) return true;
    if (this.config.bodies !== 'text') return true;
    const mime = record.response?.mimeType || '';
    return TEXTUAL.test(mime) || (!mime && size <= UNTYPED_TEXT_MAX_BYTES);
  }

  async fetchBody(record) {
    try {
      const result = await this.send(record.target, 'Network.getResponseBody', {
        requestId: record.requestId,
      });
      if (!result) return null;
      return { text: result.body, base64: Boolean(result.base64Encoded) };
    } catch {
      // Chrome evicts response bodies aggressively, so a missing body is
      // expected rather than an error.
      return null;
    }
  }

  /**
   * The response body as emit() files it: its text, or why there is none.
   * Read once the body fits the budget of bodies in flight, whose permit the
   * hop keeps until its entry is stored (see emit()).
   */
  async readBody(record) {
    if (this.shouldFetchBody(record)) {
      const body = await this.lending(record, () => this.fetchBody(record));
      // Then counted as what it holds: when that is more than Chrome said,
      // and whatever it is when Chrome said nothing (see makeRoom()).
      if (record.permit) {
        const held = body?.text == null ? 0 : body.base64 ? base64Bytes(body.text) : body.text.length;
        const reported = record.decodedLength || record.encodedLength || 0;
        record.room.body = held > reported || !reported ? held : reported;
        record.permit.resize(record.room.post + record.room.body);
      }
      // Chrome hands over as base64 a body of no type, whatever it holds, and
      // one of some types of text, such as application/x-ndjson: it is kept
      // as text when its bytes are text, UTF-8 with no NUL in it. One of no
      // type that is not is binary.
      const mime = record.response?.mimeType || '';
      if (body?.base64 && (!mime || TEXTUAL.test(mime))) {
        const text = utf8Text(body.text);
        if (text !== null) return { text, base64: false };
        if (!mime && this.config.bodies === 'text' && !record.fromCache) return { skipped: 'binary' };
      }
      return body ?? { unavailable: true };
    }
    if (this.config.bodies === 'none') return undefined;
    return { skipped: record.decodedLength > this.config.maxBodyBytes ? 'too-large' : 'binary' };
  }

  /**
   * Take the room in the budget of bodies in flight that a hop's reads need,
   * at once, as one permit, which the hop holds until its entry is stored:
   * for its request body, when Chrome did not hand it over with the request
   * (see fetchPostData()), and for its response body, when `body` is to be
   * read. Each counts as large as it is said to be, its Content-Length or
   * the length Chrome reported, or else as large as such a body can be: a
   * request body POST_READ_MAX, a response body the largest kept (asked
   * for as 0 bytes, any number of bodies of no reported length, as those
   * served from the cache, were read at once, whatever the budget held).
   * Each read counts its body again as what it holds. Asked for as two
   * permits, hops holding the first could each wait for the second, for
   * ever.
   */
  async makeRoom(hop, { body }) {
    if (!this.budget) return;
    const post = hop.postData == null && hop.hasPostData ? postLength(hop) || POST_READ_MAX : 0;
    const ceiling = Number.isFinite(this.config.maxBodyBytes) ? this.config.maxBodyBytes : BODIES_IN_FLIGHT;
    const response = body ? hop.decodedLength || hop.encodedLength || ceiling : 0;
    if (!post && !response) return;
    hop.room = { post, body: response };
    hop.permit = await this.roomToRead(hop.tabId, post + response);
  }

  /**
   * A permit of the budget for a body of `bytes` of tab `tabId`, once none
   * of that tab's reads is stalled (see BODY_LEND_MS): a permit granted
   * while one was is given back, and asked for again once they answer.
   */
  async roomToRead(tabId, bytes) {
    for (;;) {
      while (this.stalled.has(tabId)) await this.stalled.get(tabId).done;
      const permit = await this.budget.acquire(bytes);
      if (!this.stalled.has(tabId)) return permit;
      permit.release();
    }
  }

  /**
   * `read()`, a read of a body of hop `hop`'s tab from Chrome, with the
   * room of the hop's permit lent back to the budget when Chrome has not
   * answered within lendAfterMs, and the tab marked stalled until it does
   * (see BODY_LEND_MS). The caller counts the body again once read.
   *
   * Lent back, the read asks the tab whether it answers at all (see
   * PROBE_REQUEST_ID). An answer to that, whatever it says, while the read
   * has none, is a read whose answer was lost: the tab is stalled by it no
   * more, and `read()` is asked once more, the first answer of the two
   * taken. A page showing a dialog answers neither until it is closed, and
   * then the read first.
   */
  async lending(hop, read) {
    const { tabId, permit } = hop;
    if (!permit) return read();
    let stall = null;
    let settled = false;
    let askAgain;
    const again = new Promise((resolve, reject) => (askAgain = () => Promise.resolve().then(read).then(resolve, reject)));
    const unstall = () => {
      if (stall && --stall.count === 0) {
        if (this.stalled.get(tabId) === stall) this.stalled.delete(tabId);
        stall.resolve();
      }
      stall = null;
    };
    const timer = setTimeout(() => {
      stall = this.stalled.get(tabId);
      if (!stall) {
        let resolve;
        stall = { count: 0, done: new Promise((r) => (resolve = r)), resolve: () => resolve() };
        this.stalled.set(tabId, stall);
      }
      stall.count += 1;
      permit.resize(0);
      hop.lent = true;
      const tabAnswered = () => {
        if (settled) return;
        unstall();
        hop.askedAgain = true;
        askAgain();
      };
      Promise.resolve()
        .then(() => this.send(hop.target, 'Network.getResponseBody', { requestId: PROBE_REQUEST_ID }))
        .then(tabAnswered, tabAnswered);
    }, this.lendAfterMs);
    try {
      return await Promise.race([read(), again]);
    } finally {
      settled = true;
      clearTimeout(timer);
      unstall();
    }
  }

  /**
   * A request body Chrome did not hand over with its request, asked for now
   * that the request is done: one larger than the maxPostDataSize Chrome was
   * told (POST_LIMIT in policy.js), or sent as a Blob. Chrome 156 hands over
   * one of up to just under 32 MiB so, at any maxPostDataSize; a larger one,
   * or one the request no longer has, is not kept. Read under the budget of
   * bodies in flight, as a response body is (see makeRoom()), and counted
   * as what it holds until its entry is stored.
   */
  async fetchPostData(record) {
    if (record.postData != null || !record.hasPostData) return;
    try {
      const result = await this.lending(record, () => this.send(record.target, 'Network.getRequestPostData', { requestId: record.requestId }));
      if (result?.postData != null) {
        record.postData = result.postData;
        record.postBase64 = result.base64Encoded === true;
      }
    } catch {
      /* the request is gone; emit the entry without post data */
    }
    if (record.permit) {
      record.room.post = record.postData == null ? 0 : record.postBase64 ? base64Bytes(record.postData) : record.postData.length;
      record.permit.resize(record.room.post + record.room.body);
    }
  }

  /** Build the HAR entry for a hop. Its body, if wanted, has been read. */
  emit(record) {
    const response = record.response || {};
    // A response that revalidated a cached one: Chrome reports it as the 200
    // it serves from its cache, with the body it kept and the 304's headers,
    // which have no Content-Type, and its ExtraInfo the 304 the server sent.
    // The entry keeps what was on the wire, which readers take for the 200
    // it stands for (cli/lib/normalise.mjs).
    const revalidated = record.extraStatus === 304 && response.status === 200;
    const requestHeaders = record.extraRequestHeaders?.length
      ? record.extraRequestHeaders
      : record.requestHeaders || [];
    const responseHeaders = record.extraResponseHeaders?.length
      ? record.extraResponseHeaders
      : headerArray(response.headers, this.config.redactSecrets);

    let content = {
      size: record.decodedLength || 0,
      mimeType: response.mimeType || 'x-unknown',
    };
    if (record.encodedLength && record.decodedLength && record.decodedLength > record.encodedLength) {
      content.compression = record.decodedLength - record.encodedLength;
    }

    const body = record.body;
    if (body && 'text' in body) {
      content.text = body.text;
      if (body.base64) content.encoding = 'base64';
      if (!content.size) content.size = body.text ? body.text.length : 0;
    } else if (body?.unavailable) {
      content._bodyUnavailable = true;
    } else if (body?.skipped) {
      content._bodySkipped = body.skipped;
    }

    const totalMs = record.endTs != null ? Math.max(0, (record.endTs - record.startTs) * 1000) : 0;
    const { timings, time } = harTimings(record.timing, totalMs);
    const postData = postDataObject({ ...record, requestHeaders });

    const entry = {
      pageref: record.pageref || undefined,
      startedDateTime: new Date((record.wallTime || Date.now() / 1000) * 1000).toISOString(),
      time,
      request: {
        method: record.method,
        url: record.url,
        httpVersion: response.protocol || 'HTTP/1.1',
        headers: requestHeaders,
        queryString: queryString(record.url),
        cookies: parseRequestCookies(requestHeaders),
        headersSize: headersSize(requestHeaders),
        bodySize: record.postData ? (record.postBase64 ? base64Bytes(record.postData) : record.postData.length) : 0,
        postData,
      },
      response: {
        status: revalidated ? 304 : (response.status ?? record.extraStatus ?? 0),
        statusText: revalidated ? 'Not Modified' : response.statusText || (record.error ? 'Failed' : ''),
        httpVersion: response.protocol || 'HTTP/1.1',
        headers: responseHeaders,
        cookies: parseResponseCookies(responseHeaders),
        content,
        redirectURL: responseHeaders.find((h) => h.name.toLowerCase() === 'location')?.value || '',
        headersSize: headersSize(responseHeaders),
        bodySize: record.encodedLength || 0,
        _transferSize: response.encodedDataLength ?? record.encodedLength ?? 0,
      },
      cache: record.fromCache ? { beforeRequest: null, afterRequest: null, _servedFromCache: true } : {},
      timings,
      serverIPAddress: response.remoteIPAddress,
      connection: response.connectionId != null ? String(response.connectionId) : undefined,
      _resourceType: record.resourceType,
      // Chrome's id for the request, shared by the hops of a redirect
      // (_redirect marks all but the last), and the document load it was
      // made for, which joins a navigation to its document request.
      _requestId: record.requestId,
      _loaderId: record.loaderId,
      _tabId: record.tabId,
      _frameId: record.frameId,
      _target: targetField(record.madeBy, record.madeByUrl),
      _prerender: (record.prerender ?? this.prerendering(record.madeBy)) || undefined,
      _operation: operationOf(record.url, postData),
      _methodOverride: methodOverrideOf(record.method, requestHeaders, postData),
      _priority: response.priority,
      _initiator: record.initiator,
      _fromCache: record.fromCache || response.fromDiskCache || response.fromServiceWorker || undefined,
      _error: record.error,
      _blockedReason: record.blockedReason,
      _redirect: record.redirect || undefined,
      // An event stream's request is its handshake entry (see openStream()).
      _segment: record.live ? 0 : undefined,
    };
    if (this.cookieDetails) {
      detailRequestCookies(entry.request, record.extraRequestCookies, this.config.redactSecrets);
      detailResponseCookies(entry.response, responseHeaders, record.extraResponseCookies, this.config.redactSecrets);
    }
    // Last, so that what is read from the request above (its operation and
    // method override), and what value links compare, is what was sent.
    this.maskAndLink(entry);

    // One under way when its origin was added (addServerOrigin()) is not kept.
    const kept = !this.onServer(record.url);
    if (kept) {
      this.stats.entries += 1;
      this.stats.bytes += record.encodedLength || 0;
    }
    // The body's bytes are free once its entry is stored, or failed to be,
    // and the hop is filed.
    this.at(record, 'storing');
    this.filing.add(record);
    const stored = kept ? this.onEntry(entry) : null;
    const { permit } = record;
    record.permit = null;
    const filed = () => {
      this.filing.delete(record);
      permit?.release();
    };
    Promise.resolve(stored).then(filed, filed);
    const { live } = record;
    if (live) {
      // Its URL as it was masked, which its segments repeat (see
      // emitSegment()), and they go out after it.
      live.maskedUrl = entry.request.url;
      live.urlMasked = (entry._masked ?? []).filter((item) => item.at.startsWith('url'));
      live.filed();
    }
  }

  /**
   * Emit everything still held, called when the capture stops: requests
   * waiting for their ExtraInfo, with their bodies, and requests still in
   * flight, without.
   *
   * @param {object} [opts]
   * @param {number} [opts.endedAt] when the recording stopped, in ms since the epoch
   */
  async drain({ endedAt = Date.now() } = {}) {
    const requests = [...this.requests.values()];
    const streams = [...this.streams.values()];
    this.requests.clear();
    for (const req of requests) {
      this.disarm(req);
      req.settled = true;
      for (const hop of req.hops) {
        if (hop.skipped || hop.emitted) continue;
        if (!hop.ready) {
          hop.endTs = hop.endTs ?? hop.startTs;
          // An event stream's request was answered: it is its handshake
          // entry, which waited for the agents, as they have answered now.
          if (!hop.live) hop.error = hop.error ?? 'still in flight when the recording stopped';
          hop.ready = true;
        }
        this.release(req, hop, { force: true });
      }
    }
    const sockets = [...this.sockets.values()];
    this.sockets.clear();
    for (const socket of sockets) {
      if (socket.open) await this.segmentOut(socket, this.openSocketEnd(socket, endedAt), { last: true });
      else await this.unopenedSocket(socket, null, 'still in flight when the recording stopped');
    }
    // Each stream's handshake entry went out with its request above, or
    // goes out once the agents have answered, and its last segment after it,
    // ending at Stop.
    for (const stream of streams) {
      if (!stream.ended) stream.ended = { ts: this.openSocketEnd(stream, endedAt) };
      await this.endStream(stream);
    }
    this.streams.clear();
  }

  /**
   * The monotonic time a live channel still open at Stop is taken to end
   * at: when the recording stopped, read on Chrome's clock through the
   * channel's anchor (a socket's handshake, a stream's request). The clocks
   * can drift apart, so never before its last event, which would leave
   * frames after its end.
   */
  openSocketEnd(channel, endedAt) {
    if (!channel.clock || channel.from == null) return null;
    const stoppedTs = channel.clock.ts + (endedAt / 1000 - channel.clock.wall);
    return Math.max(stoppedTs, channel.lastTs ?? channel.from);
  }
}

/**
 * A copy of `entry` that serialises to at most `maxBytes`.
 *
 * For an entry too large for the server on its own. A chunk always carries
 * at least the oldest pending entry, so making batches smaller cannot help
 * one that is over the limit by itself: it would be refused on every retry
 * and hold up everything recorded after it. Instead the request is kept and
 * the parts that can be large are given up, stopping as soon as it fits: the
 * response body, then the request body, then the WebSocket frames or the
 * event stream's messages that do not fit. Each body given up is marked `_bodySkipped: reason`: by default
 * 'too-large', as after a 413, and 'too-large-for-server' when the server's
 * limit was known before the send. The input is not modified.
 */
export function fitEntry(entry, maxBytes, reason = 'too-large') {
  if (byteSize(entry) <= maxBytes) return entry;
  const out = structuredClone(entry);

  const content = out.response?.content;
  if (content?.text) {
    delete content.text;
    delete content.encoding;
    content._bodySkipped = reason;
    if (byteSize(out) <= maxBytes) return out;
  }

  const post = out.request?.postData;
  if (post?.text || post?.params?.length) {
    post.text = '';
    delete post.params;
    delete post._encoding;
    // A request body that is a blob, with params beside its reference: the
    // reference goes with the rest of it.
    delete post._blob;
    post._bodySkipped = reason;
    if (byteSize(out) <= maxBytes) return out;
  }

  // A live channel's frames, or an event stream's messages.
  for (const key of ['_webSocketMessages', '_eventSourceMessages']) {
    const frames = out[key];
    if (!Array.isArray(frames) || !frames.length) continue;
    // A copy cut once already is cut again when a smaller limit refuses it,
    // so the frames it dropped before still count.
    const dropped = `${key}Dropped`;
    const droppedBefore = out[dropped] || 0;
    // Measured with the count at its largest, so the result can only be smaller.
    out[key] = [];
    out[dropped] = droppedBefore + frames.length;
    let size = byteSize(out);
    let kept = 0;
    while (kept < frames.length) {
      const next = byteSize(frames[kept]) + (kept ? 1 : 0); // and its comma
      if (size + next > maxBytes) break;
      size += next;
      kept += 1;
    }
    out[key] = frames.slice(0, kept);
    out[dropped] = droppedBefore + frames.length - kept;
  }
  return out;
}
