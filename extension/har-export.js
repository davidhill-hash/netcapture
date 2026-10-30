// Save .har: what a capture holds in this browser, as one HAR file, made as a
// Blob from parts rather than as one string. A capture of a whole site can
// hold more than a string can (V8 caps one at about 512 MiB), and its large
// bodies are blobs of the local queue (see store.js), which go into the file
// as they are stored, never read into one string with the rest.
//
// Runs in the offscreen document (offscreen.js), which can make an object
// URL of the Blob for chrome.downloads: a service worker cannot, and the
// data URL release 1.0.1 handed over was the whole HAR as one string, in
// base64. It reads the queue from IndexedDB itself, as the worker writes it.
//
// The HAR is what release 1.0.1 saved: log.pages, log.entries in the order
// of their startedDateTime, log._capture and, with page activity kept here,
// log._events. An entry whose body is a blob has it put back as its `text`,
// as a server's HAR download puts one back (docs/protocol.md, Reads), in
// base64 or as text as the body is encoded, whichever body stored the blob,
// its `_blob` kept beside it; one whose blob this browser no longer holds is
// marked `_blobMissing: true`, as there.

import { base64ToBytes, bytesToBase64, referenceDigest } from './blobs.js';
import * as store from './store.js';

/** How much text is held before it is made a Blob of its own, so that a large body is never held whole. */
const PIECE_BYTES = 8 * 1024 * 1024;

/** The two places an entry's body is, and the member that says it is base64. */
const PLACES = Object.freeze([
  ['response', 'content', 'encoding'],
  ['request', 'postData', '_encoding'],
]);

/**
 * Parts of a Blob, gathered so that text never piles up: strings are made a
 * Blob of their own every PIECE_BYTES, and Blobs go in as they are.
 */
class Parts {
  constructor() {
    this.parts = [];
    this.pending = [];
    this.pendingChars = 0;
  }

  text(piece) {
    if (!piece) return;
    this.pending.push(piece);
    this.pendingChars += piece.length;
    if (this.pendingChars >= PIECE_BYTES) this.flush();
  }

  blob(part) {
    this.flush();
    this.parts.push(part);
  }

  flush() {
    if (!this.pending.length) return;
    this.parts.push(new Blob(this.pending));
    this.pending = [];
    this.pendingChars = 0;
  }

  done(type) {
    this.flush();
    return new Blob(this.parts, { type });
  }
}

/** What `stream` gives, piece by piece. */
async function* piecesOf(stream) {
  const reader = stream.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    yield value;
  }
}

/** The bytes a base64 payload decodes to, piece by piece: its text cut at groups of four characters. */
async function* decodedBase64(blob) {
  let carry = '';
  for await (const piece of piecesOf(blob.stream().pipeThrough(new TextDecoderStream()))) {
    const text = carry + piece;
    const whole = text.length - (text.length % 4);
    carry = text.slice(whole);
    if (whole) yield base64ToBytes(text.slice(0, whole));
  }
  if (carry) yield base64ToBytes(carry);
}

/** The base64 of `bytes`, piece by piece: cut at groups of three bytes, so that only the last is padded. */
async function* encodedBase64(bytes) {
  let carry = new Uint8Array(0);
  for await (const piece of bytes) {
    const joined = new Uint8Array(carry.length + piece.length);
    joined.set(carry);
    joined.set(piece, carry.length);
    const whole = joined.length - (joined.length % 3);
    carry = joined.slice(whole);
    if (whole) yield bytesToBase64(joined.subarray(0, whole));
  }
  if (carry.length) yield bytesToBase64(carry);
}

/**
 * UTF-8 `bytes` as the inside of a JSON string, piece by piece: decoded as
 * they are read, a byte order mark kept, and each piece escaped as JSON
 * escapes it. A piece never ends inside a character, so escaping pieces
 * gives what escaping the whole would.
 */
async function* escapedText(bytes) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  for await (const piece of bytes) {
    const text = decoder.decode(piece, { stream: true });
    if (text) yield JSON.stringify(text).slice(1, -1);
  }
  const rest = decoder.decode();
  if (rest) yield JSON.stringify(rest).slice(1, -1);
}

/**
 * A blob's payload, stored as `encoding` says, into `parts` as the text of
 * a body that is `base64` or not: as it is stored when the two agree, and
 * else made from its bytes, as payloadFor() in blobs.js makes it. A body of
 * text and one in base64 of the same bytes refer to the same blob, which
 * keeps the text of the one that came first.
 */
async function writePayload(parts, { encoding, blob }, base64) {
  if (encoding === 'base64' && base64) return parts.blob(blob);
  if (base64) {
    for await (const piece of encodedBase64(piecesOf(blob.stream()))) parts.text(piece);
    return;
  }
  for await (const piece of escapedText(encoding === 'base64' ? decodedBase64(blob) : piecesOf(blob.stream()))) parts.text(piece);
}

/**
 * The HAR of what a capture holds in this browser, as a Blob, and how many
 * entries it has. `about` is what the worker knows of the capture
 * ({ project, label, startedAt, policy }); `version` the extension's and
 * `userAgent` the browser's.
 */
export async function exportHar({ captureId, about = {}, version = null, userAgent = '' }) {
  const parts = new Parts();
  const { pages, events } = captureId == null ? { pages: [], events: [] } : await store.readAll(captureId, ['pages', 'events']);
  const byId = new Map();
  for (const page of pages) byId.set(page.id, page);
  const head = {
    version: '1.2',
    creator: { name: 'netcapture', version },
    browser: { name: 'Chrome', version: userAgent },
    pages: [...byId.values()].map(({ _tabId, _startTs, ...page }) => page),
  };
  const headJson = JSON.stringify({ log: head });
  parts.text(`${headJson.slice(0, -2)},"entries":[`);
  const marker = `\u0000netcapture-${crypto.randomUUID()}-`;
  const keys = captureId == null ? [] : await store.entryKeysInOrder(captureId);
  let first = true;
  for (const key of keys) {
    const entry = await store.getEntry(key);
    if (entry === null) continue;
    if (!first) parts.text(',');
    first = false;
    await writeEntry(parts, captureId, entry, marker);
  }
  const capture = {
    id: captureId,
    project: about.project,
    label: about.label,
    startedAt: about.startedAt,
    // What it was recorded with, as a server keeps it.
    ...(about.policy ? { policy: about.policy } : {}),
  };
  // Page activity kept here, in the order recorded, as a server's download
  // carries the events it keeps.
  const tail = JSON.stringify({ _capture: capture, ...(events.length ? { _events: events } : {}) });
  parts.text(`],${tail.slice(1, -1)}}}`);
  return { blob: parts.done('application/json'), entries: keys.length };
}

/**
 * One entry into `parts`, as its JSON, with the text of each body that is a
 * blob of this capture put back where it goes: a marker no text of the
 * entry could hold (it starts with a NUL and a random UUID) takes each
 * body's place in the JSON, which is then cut around the markers, and each
 * blob's payload goes between the quotes, as it is stored.
 */
async function writeEntry(parts, captureId, entry, marker) {
  const payloads = [];
  let out = entry;
  for (const [part, member, encodingField] of PLACES) {
    const holder = out?.[part]?.[member];
    const digest = referenceDigest(holder);
    if (!digest) continue;
    const payload = await store.blobPayload(captureId, digest);
    const filled = payload ? { ...holder, text: `${marker}${payloads.length}` } : { ...holder, _blobMissing: true };
    if (payload) payloads.push({ ...payload, base64: holder[encodingField] === 'base64' });
    out = { ...out, [part]: { ...out[part], [member]: filled } };
  }
  const json = JSON.stringify(out);
  // Each marker's JSON, quotes and all, in the order the JSON has them: a
  // request comes before its response. The quotes stay, around the text.
  const spots = payloads
    .map((payload, i) => {
      const quoted = JSON.stringify(`${marker}${i}`);
      return { payload, where: json.indexOf(quoted), length: quoted.length };
    })
    .sort((a, b) => a.where - b.where);
  let at = 0;
  for (const { payload, where, length } of spots) {
    parts.text(json.slice(at, where + 1));
    await writePayload(parts, payload, payload.base64);
    at = where + length - 1;
  }
  parts.text(json.slice(at));
}

/**
 * What the offscreen document answers the worker: `export-har` makes the
 * HAR and an object URL of it, answering { url, entries, bytes };
 * `revoke-har` lets go of a URL once its download is done. `urls` makes and
 * revokes object URLs, as URL does in a document.
 */
export async function answerOffscreen(msg, urls = URL) {
  if (msg?.type === 'export-har') {
    const { blob, entries } = await exportHar(msg);
    return { url: urls.createObjectURL(blob), entries, bytes: blob.size };
  }
  if (msg?.type === 'revoke-har') {
    if (typeof msg.url === 'string' && msg.url.startsWith('blob:')) urls.revokeObjectURL(msg.url);
    return { ok: true };
  }
  return { error: 'unknown message' };
}
