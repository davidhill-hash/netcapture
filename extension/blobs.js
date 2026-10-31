// Blobs: large bodies stored once per project on a server with the blobs
// feature (docs/protocol.md, Feature `blobs`), as the extension makes them,
// measures them and decides what to ask and upload. Pure: no chrome.* and
// no IndexedDB, so the service worker and Node's tests share it
// (tests/blobs.test.mjs).
//
// A body of BLOB_MIN_BYTES or more, a response's or a request's, is hashed
// once its entry is masked, and stored in this browser's queue as a blob
// (see store.js); the entry keeps a reference to it, `_blob: {digest,
// bytes}` in place of its `text`. Before the chunk that carries the entry
// goes, the server is asked with `have` which of its blobs the project
// lacks, and those are uploaded; a chunk goes only once the server has every
// blob it refers to, and counts them in its reply (`refs`). A body whose blob
// the server refuses is left out of its entry, and an entry is sent with its
// bodies inline, as to a server without the feature, once the server is
// found not to take blobs.

import { utf8Length } from './batch.js';

/**
 * The smallest body made a blob, in bytes: of its text in UTF-8, or of what
 * its base64 decodes to. A smaller one stays in its entry, as every body
 * does on a server without the feature.
 */
export const BLOB_MIN_BYTES = 65_536;
/**
 * What a blob op leaves of a server's request limit for the rest of a
 * request: a body whose op would not fit `maxChunkBytes - BLOB_OP_MARGIN` is
 * never made a blob, and is left out of its entry, as one too large for the
 * server (design 2.5).
 */
export const BLOB_OP_MARGIN = 65_536;
/**
 * The most bytes of blobs one batch may refer to that the server may lack,
 * with at least one entry in it whatever its blobs, and how many bytes of
 * blobs waiting call for an upload while recording. A reference is a few
 * dozen bytes, so a batch sized by its entries could otherwise need
 * gigabytes uploaded before its chunk goes, far past the 4 minutes a run of
 * the drain takes and the 5 Chrome lets one event of the worker run, and
 * blobs waiting would call for no upload until the local queue was full.
 */
export const BATCH_BLOB_BYTES = 64 * 1024 * 1024;
/** The most digests one `have` asks about (docs/protocol.md). */
export const HAVE_MAX = 100;
/** How many blobs are uploaded at once. */
export const BLOB_UPLOADS = 2;
/**
 * The most this browser keeps of blobs waiting to upload, in bytes, for
 * every capture together: a body that would take the queue past it is left
 * out of its entry, `_bodySkipped: 'queue-full'`. The extension holds the
 * unlimitedStorage permission, so Chrome neither refuses nor evicts that
 * much (docs/extension.md, Permissions).
 */
export const LOCAL_BLOBS_MAX = 1024 ** 3;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The UTF-8 bytes of JSON.stringify(text), counted without making it: two
 * for the quotes, two for a quote, a backslash or one of the control
 * characters JSON writes as a letter, six for any other control character
 * and for a lone surrogate, which JSON.stringify writes as \uXXXX, and the
 * UTF-8 length of anything else.
 */
export function jsonStringBytes(text) {
  return jsonWalk(text, Infinity).bytes;
}

/**
 * The length of the longest start of `text` whose JSON string, counted as
 * jsonStringBytes() counts it, takes at most `max` bytes: where a text too
 * large for one blob op is cut. A surrogate pair is never cut in two.
 */
export function jsonStringPrefix(text, max) {
  return jsonWalk(text, max).end;
}

/** jsonStringBytes() of `text`, and how much of it is read before it would pass `max`: { bytes, end }. */
function jsonWalk(text, max) {
  let n = 2;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let add;
    let pair = false;
    if (c < 0x80) {
      if (c === 0x22 || c === 0x5c) add = 2;
      else if (c >= 0x20) add = 1;
      else add = c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d ? 2 : 6;
    } else if (c < 0x800) {
      add = 2;
    } else if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      add = 4;
      pair = true;
    } else if (c >= 0xd800 && c <= 0xdfff) {
      add = 6;
    } else {
      add = 3;
    }
    if (n + add > max) return { bytes: n, end: i };
    n += add;
    if (pair) i += 1;
  }
  return { bytes: n, end: text.length };
}

/** The member a blob op sends its payload in: `data` for base64, `text` for text. */
const payloadMember = (encoding) => (encoding === 'base64' ? 'data' : 'text');

/** The `blob` op that uploads a blob (docs/protocol.md, op "blob"). */
export function blobOp({ captureId, project, digest, bytes, encoding, payload }) {
  return { op: 'blob', captureId, project, digest, bytes, [payloadMember(encoding)]: payload };
}

/**
 * The size of blobOp(), as a server counts a request: the UTF-8 bytes of its
 * JSON, worked out without serialising the payload, which can be 32 MiB.
 * Base64 needs no escaping in JSON, so its length is its size.
 */
export function blobOpBytes({ captureId, project, digest, bytes, encoding, payload }) {
  const head = utf8Length(JSON.stringify(blobOp({ captureId, project, digest, bytes, encoding, payload: '' })));
  return head - 2 + (encoding === 'base64' ? payload.length + 2 : jsonStringBytes(payload));
}

/** `sha256:` and the 64 lowercase hex digits of the SHA-256 of `bytes`. */
export async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return `sha256:${hex}`;
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** A character outside the alphabet: found in one pass, without backtracking. */
const NOT_ALPHABET = /[^A-Za-z0-9+/]/;

/**
 * Whether `text` is base64 as a server writes back the bytes it decodes to
 * (RFC 4648 section 4, padded, with the bits after the last byte zero), so
 * that a body read back is the text recorded. Chrome hands a binary body
 * over so; a body masking replaced is not base64 at all.
 *
 * Checked in one pass over the characters before the padding. A pattern of
 * groups of four, /^(?:[A-Za-z0-9+/]{4})*...$/, keeps a backtrack entry for
 * each group, and V8 runs out of stack on it from about 4.4 million
 * characters, a body of 3.2 MiB: every larger binary body would have stayed
 * in its entry.
 */
export function canonicalBase64(text) {
  if (text.length % 4 !== 0) return false;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  if (NOT_ALPHABET.test(padding ? text.slice(0, -padding) : text)) return false;
  if (padding === 2) return ALPHABET.indexOf(text[text.length - 3]) % 16 === 0;
  if (padding === 1) return ALPHABET.indexOf(text[text.length - 2]) % 4 === 0;
  return true;
}

/** The number of bytes base64 `text` decodes to. */
const base64Bytes = (text) => Math.max(0, Math.floor((text.length * 3) / 4) - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0));

export function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The base64 of `bytes`, padded, made 24,576 bytes at a time: a whole body
 * would pass the arguments String.fromCharCode() takes, and a multiple of 3
 * bytes leaves padding to the last piece only, so that pieces of a body can
 * be encoded apart and joined.
 */
export function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 24_576) out += btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + 24_576)));
  return out;
}

/**
 * The text a body that refers to a blob keeps, from the blob's payload as
 * this browser stores it, `stored` ({ text, encoding }, 'text' or 'base64'),
 * and `base64`, whether the body is base64 (its `encoding`, or a request's
 * `_encoding`). A digest is of the bytes, so a body of text and one in
 * base64 refer to the same blob when their bytes are the same, as a JSON
 * file served as application/json and as a download: the blob keeps the
 * text of the body that stored it, the first, or one that gave the payload
 * back after it went (see countUses() in store.js), and the other's is made
 * from it, as a server writes a blob back for each body as that body is
 * encoded (docs/protocol.md, Reads). Bytes that a body of text made are
 * UTF-8, a byte order mark kept. Null when nothing is stored.
 */
export function payloadFor(stored, base64) {
  if (typeof stored?.text !== 'string') return null;
  const { text, encoding } = stored;
  if ((encoding === 'base64') === base64) return text;
  return base64 ? bytesToBase64(new TextEncoder().encode(text)) : new TextDecoder('utf-8', { ignoreBOM: true }).decode(base64ToBytes(text));
}

/**
 * The blob a body makes, or null when it stays in its entry: `holder` is a
 * response's `content` or a request's `postData`, and `base64` whether its
 * text is base64 (`encoding`, or a request's `_encoding`). A body is a blob
 * when its text decodes to BLOB_MIN_BYTES or more, as UTF-8 for text, which
 * needs it to be well-formed Unicode (a lone surrogate has no UTF-8), and
 * as base64 when it is base64 a server writes back the same (see
 * canonicalBase64()).
 *
 * Resolves to { digest, bytes, encoding, payload }: the digest of the
 * blob's bytes, their number, 'text' or 'base64', and the text a blob op
 * sends, which is the body's own. `minBytes` is the smallest made a blob:
 * BLOB_MIN_BYTES, or 1 for what a snapshot names, which is a blob at any
 * size (see toReferences()).
 */
export async function bodyBlob(holder, base64, minBytes = BLOB_MIN_BYTES) {
  if (!isObject(holder) || typeof holder.text !== 'string') return null;
  const { text } = holder;
  let bytes;
  if (base64) {
    if (base64Bytes(text) < minBytes || !canonicalBase64(text)) return null;
    bytes = base64ToBytes(text);
  } else {
    // No UTF-16 unit takes more than three bytes in UTF-8.
    if (text.length * 3 < minBytes || !text.isWellFormed()) return null;
    bytes = new TextEncoder().encode(text);
  }
  if (bytes.length < minBytes) return null;
  return { digest: await sha256(bytes), bytes: bytes.length, encoding: base64 ? 'base64' : 'text', payload: text };
}

/** The two places an entry's body is, and whether each says its text is base64. */
const PLACES = Object.freeze([
  { part: 'response', member: 'content', base64: (holder) => holder?.encoding === 'base64' },
  { part: 'request', member: 'postData', base64: (holder) => holder?._encoding === 'base64' },
]);

/**
 * A body left out of its entry, for `reason`, as fitEntry() in capture.js
 * leaves one out: a response's content without its text and encoding, a
 * request's postData with an empty text and without its params and
 * encoding, and either marked `_bodySkipped`. A reference loses its
 * `_blob`.
 */
export function skippedBody(member, holder, reason) {
  const { text, _blob, encoding, _encoding, params, ...rest } = holder;
  if (member === 'postData') return { ...rest, text: '', _bodySkipped: reason };
  return { ...rest, _bodySkipped: reason };
}

/** `entry` with the holder at `place` replaced by `next`, copying only the path to it. */
const withHolder = (entry, { part, member }, next) => ({ ...entry, [part]: { ...entry[part], [member]: next } });

/**
 * An entry as it is stored for a capture whose server takes blobs: each body
 * that makes a blob (see bodyBlob()) replaced with a reference to it, its
 * members but `text` kept and `_blob: {digest, bytes}` added, and the blobs
 * to store with it, once each.
 *
 * `maxOpBytes` is what a blob op may take of the server's limit (see
 * BLOB_OP_MARGIN): a body whose op would not fit is left out of the entry,
 * marked 'too-large-for-server', since it would not fit inline either; or,
 * with `limitKnown` false, as before the server has said its limit, kept
 * inline, for the upload to decide once it is known. `room` is what the
 * local queue has left (see LOCAL_BLOBS_MAX): a body whose blob would not
 * fit is left out too, marked 'queue-full'.
 *
 * Neither is left out when the capture has its blob already, which
 * `kept(digest)` says, asked only then: 'payload' for one whose payload it
 * holds, as of a script every page loads, which one more reference keeps
 * at no cost, and whose op is that payload's, which may be another
 * encoding's than this body's; 'server' for one its server has and whose
 * payload went, which needs no op at all, but whose payload this body
 * gives back, taking its room in the queue (see countUses() in store.js);
 * null otherwise. Masking ran before, so what is hashed is what is kept.
 *
 * `large` makes a body of BLOB_MIN_BYTES or more a blob, as for a capture
 * that keeps every body with no limit; `asset`, for a capture that records
 * snapshots, says whether the entry is a stylesheet, font, image or media
 * resource (isAsset() in snapshots.js), whose response body is a blob at
 * any size, for a snapshot to name it by its digest (design 3.2).
 *
 * Resolves to { entry, blobs: [{ digest, bytes, encoding, payload }] }; the
 * entry is `entry` itself when no body changed.
 */
export async function toReferences(entry, { captureId, project, maxOpBytes, limitKnown = true, room = Infinity, kept = async () => null, large = true, asset = () => false }) {
  let out = entry;
  const blobs = [];
  let left = room;
  const anySize = asset(entry);
  for (const place of PLACES) {
    const holder = out?.[place.part]?.[place.member];
    const min = anySize && place.part === 'response' ? 1 : large ? BLOB_MIN_BYTES : Infinity;
    if (min === Infinity) continue;
    const blob = await bodyBlob(holder, place.base64(holder), min);
    if (!blob) continue;
    const known = blobs.some((b) => b.digest === blob.digest);
    const tooLarge = !known && blobOpBytes({ captureId, project, ...blob }) > maxOpBytes;
    if (tooLarge && !limitKnown) continue;
    const short = !known && blob.payload.length > left;
    const has = tooLarge || short ? await kept(blob.digest) : null;
    const free = has === 'payload';
    let next;
    if (tooLarge && !has) {
      next = skippedBody(place.member, holder, 'too-large-for-server');
    } else if (short && !free) {
      next = skippedBody(place.member, holder, 'queue-full');
    } else {
      const { text, ...rest } = holder;
      next = { ...rest, _blob: { digest: blob.digest, bytes: blob.bytes } };
      // Stored with the entry all the same, should the payload held go
      // before the entry is queued: it then takes about the room that freed.
      if (!known) {
        blobs.push(blob);
        if (!free) left -= blob.payload.length;
      }
    }
    out = withHolder(out, place, next);
  }
  return { entry: out, blobs };
}

/**
 * The digest an object refers to, when it is a reference as docs/protocol.md
 * defines one: a `_blob` with a digest and a length of 0 or more, and no
 * `text`, not even "" or null. Null otherwise.
 */
export function referenceDigest(holder) {
  if (!isObject(holder) || Object.hasOwn(holder, 'text')) return null;
  const blob = holder._blob;
  return isObject(blob) && typeof blob.digest === 'string' && DIGEST.test(blob.digest) && Number.isSafeInteger(blob.bytes) && blob.bytes >= 0
    ? blob.digest
    : null;
}

/**
 * The distinct digests a chunk of `entries` and `events` refers to, as a
 * server counts them in its reply's `refs`: from an entry's response.content
 * and request.postData, and any object under an event's detail, detail
 * included.
 */
export function referencesOf(entries, events = []) {
  const digests = new Set();
  const add = (holder) => {
    const digest = referenceDigest(holder);
    if (digest) digests.add(digest);
  };
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    if (isObject(entry.response)) add(entry.response.content);
    if (isObject(entry.request)) add(entry.request.postData);
  }
  for (const event of events) {
    if (!isObject(event)) continue;
    const stack = [event.detail];
    while (stack.length) {
      const value = stack.pop();
      if (value === null || typeof value !== 'object') continue;
      add(value);
      for (const child of Object.values(value)) if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
  return digests;
}

/**
 * `entry` with each body whose reference names a digest in `reasons` (a Map
 * of digest to reason) left out of it, for that reason: 'blob-rejected' for
 * a blob the server refused, 'too-large-for-server' for one it refused as
 * too large. The entry itself when none does.
 */
export function withoutBlobs(entry, reasons) {
  let out = entry;
  for (const place of PLACES) {
    const holder = out?.[place.part]?.[place.member];
    const digest = referenceDigest(holder);
    if (digest && reasons.has(digest)) out = withHolder(out, place, skippedBody(place.member, holder, reasons.get(digest)));
  }
  return out;
}

/**
 * `event` with each reference under its detail whose digest is in `reasons`
 * (a Map of digest to reason) left out, as a body is left out of an entry
 * (see withoutBlobs()): its `_blob` dropped and `_blobSkipped: <reason>` in
 * its place, the rest of the object kept. With `reasons` null, every
 * reference is left out, for `all` ('server-unsupported'), as an event is
 * sent to a server that does not take blobs: nothing under an event's
 * detail is put back inline (design 7.6). The event itself when none is.
 */
export function withoutEventBlobs(event, reasons, all = 'server-unsupported') {
  if (!isObject(event) || !isObject(event.detail)) return event;
  let changed = false;
  const walk = (value) => {
    if (Array.isArray(value)) {
      const next = value.map(walk);
      return next.some((v, i) => v !== value[i]) ? next : value;
    }
    if (!isObject(value)) return value;
    const digest = referenceDigest(value);
    if (digest && (reasons === null || reasons.has(digest))) {
      changed = true;
      const { _blob, ...rest } = value;
      return { ...rest, _blobSkipped: reasons === null ? all : reasons.get(digest) };
    }
    let out = value;
    for (const [key, child] of Object.entries(value)) {
      if (child === null || typeof child !== 'object') continue;
      const next = walk(child);
      if (next !== child) {
        if (out === value) out = { ...value };
        out[key] = next;
      }
    }
    return out;
  };
  const detail = walk(event.detail);
  return changed ? { ...event, detail } : event;
}

/**
 * `entry` with its bodies inline again, as it is sent to a server that does
 * not take blobs: each reference given back its text, made from `stored` (a
 * Map of digest to the blob's payload as this browser stores it, { text,
 * encoding }, or null when it no longer holds it) as the body is encoded
 * (see payloadFor()), and its `_blob` dropped. A body whose text is not held
 * is marked `_blobMissing`, as a server marks a reference to a blob it
 * lacks. The entry itself when it refers to none.
 */
export function inlined(entry, stored) {
  let out = entry;
  for (const place of PLACES) {
    const holder = out?.[place.part]?.[place.member];
    const digest = referenceDigest(holder);
    if (!digest) continue;
    const { _blob, ...rest } = holder;
    const text = payloadFor(stored.get(digest), place.base64(holder));
    out = withHolder(out, place, text == null ? { ...rest, _blobMissing: true } : { ...rest, text });
  }
  return out;
}

/**
 * What to do about the blobs a chunk refers to, from this browser's records
 * of them ({ digest, state, have, reason }): `ask`, the digests to ask the
 * server about with `have`, `upload`, those to upload without asking, and
 * `refused`, a Map of the digests the server refused for this capture to
 * why ('blob-rejected' or 'too-large-for-server'), which are asked about or
 * uploaded no more. A blob already found on the server, or uploaded, for
 * this capture (`state` 'present') needs neither. Content that rarely recurs, as a screenshot or a
 * page's snapshot does, is marked `have: false` and uploaded without
 * asking, which saves a request for each (design 7.6); a body may recur, in
 * this capture or another of the project, and is asked about. A digest with
 * no record is in neither list: nothing of it is held to upload.
 */
export function blobPlan(rows) {
  const ask = [];
  const upload = [];
  const refused = new Map();
  for (const row of rows) {
    if (!row || row.state === 'present') continue;
    if (row.state === 'rejected') refused.set(row.digest, row.reason ?? 'blob-rejected');
    else (row.have === false ? upload : ask).push(row.digest);
  }
  return { ask, upload, refused };
}
