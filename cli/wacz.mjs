// WACZ export: a capture written as a WACZ 1.1.1 file, which ReplayWeb.page
// and other replay tools open offline (docs/export.md, WACZ). No
// dependencies: its own ZIP writer and CRC-32, WARC/1.1 records, the CDXJ
// index with the lookup keys of a POST or a PUT as ReplayWeb.page computes
// them, the pages, and a datapackage that gives every file's digest.
//
//   archive/data.warc.gz      a response record and a request record for
//                             each entry written, each its own gzip member
//   indexes/index.cdx         the records' CDXJ index, sorted; from 2,048
//                             lines on, index.cdx.gz in gzip blocks of
//                             1,024 lines, with index.idx to find them
//   pages/pages.jsonl         the top-level documents loaded with GET
//   netcapture/capture.json   the capture's metadata, policy and export
//   netcapture/events.jsonl   its events, as --events chooses them
//   netcapture/skipped.jsonl  every entry left out, and why
//   datapackage.json          the package, every file with its SHA-256
//   datapackage-digest.json   the SHA-256 of datapackage.json
//
// An entry is read as cli/lib/normalise.mjs reads it: a 304 that carries
// the body Chrome kept is the 200 it stands for, and the entries of a live
// channel are one. Only an entry whose response is complete is written: a
// body that was not kept, a request that failed, a preflight, a partial
// 206, a beacon, an event stream and what is not http(s) are listed in
// skipped.jsonl instead, as a replay tool would take a response with no
// body for an empty one, and an empty script breaks its page.
//
// Besides the network, the archive holds, as `resource` records:
//
//   - each WebSocket whose handshake was answered, its frames in one
//     record at its ws(s):// URL, `application/jsonl; format="cdp"`, a
//     line of { ts, type, opcode, payloadData } a frame (provisional: IIPC
//     warc-specifications proposal #115), after its handshake's response
//     and request at the http(s):// URL it was made to, the response
//     marked `WARC-Truncated: payloadNotAvailable`;
//   - each DOM snapshot's documents, its top frame's at
//     urn:netcapture:dom:<url> and each frame's at
//     urn:netcapture:frame:<path>:<url>, their resources named by their
//     absolute URLs again (snapshot-folder.mjs archiveDocuments()), and the
//     text the latest snapshot of a page shows as that page's `text`, for a
//     replay tool's search;
//   - the first screenshot of each page listed, at urn:thumbnail:<url>,
//     which ReplayWeb.page shows in its list of pages.
//
// Snapshots and screenshots are blobs, read with `blob(digest, bytes)`,
// which the command gives the writer when the server serves view=blob; a
// local HAR holds none of them (docs/export.md).
//
// The writer streams: records go into the ZIP as their entries are given,
// so it holds one body at a time, and the index's lines; the events go
// to a temporary file of their own until the archive is complete, and so
// do a WebSocket's frames, segment by segment, until its channel is
// joined at the end. With a
// file to write, each entry's local header is written again in place once
// its size and CRC are known; to a stream, they follow it in a data
// descriptor. Record ids derive from the capture's id and the entry's
// place, so the same capture exports to the same bytes, `created` aside
// (SOURCE_DATE_EPOCH sets it).
//
// Pure but for the output, the temporary file and the clock: the command
// (cli/commands/wacz.mjs) reads the capture and gives this module its items.

import { createHash } from 'node:crypto';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { STATUS_CODES } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGzip, gzip as gzipCallback } from 'node:zlib';

import { TEXT_MAX, visibleText } from './inventory/html.mjs';
import { isSegment, joinChannel, normaliseEntry } from './lib/normalise.mjs';
import { archiveDocuments } from './lib/snapshot-folder.mjs';
// A classic script that defines globalThis.netcaptureMask: the network
// masker, applied again to requests and events with --secrets strip.
import '../extension/mask.js';

const MASK = globalThis.netcaptureMask;
const gzip = promisify(gzipCallback);

/** The WACZ version written: 1.1.1, which ReplayWeb.page reads (it refuses 1.2.0's profile). */
export const WACZ_VERSION = '1.1.1';
/** The WARC file's name, in archive/, as the index names it. */
export const WARC_NAME = 'data.warc.gz';
/** An index of this many lines or more is compressed, in blocks of INDEX_BLOCK lines. */
export const PLAIN_INDEX_MAX = 2048;
export const INDEX_BLOCK = 1024;
/** The longest query a POST's key holds, as warcio.js's indexer cuts it. */
export const QUERY_MAX = 4096;

/**
 * The headers left out with --secrets strip, the default: those the
 * extension's Redact cookies and auth headers redacts (extension/capture.js),
 * whose values a capture may hold in clear.
 */
export const SECRET_HEADERS = Object.freeze(['cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'x-api-key', 'x-auth-token', 'x-csrf-token']);
/** A header whose name holds this is left out whatever --secrets says: netcapture's own secret. */
const SECRET_HEADER = 'x-netcapture-secret';

/** Where a DOM snapshot's top document is in the archive: a URN, as no URL of the site may be made up for it. */
export const domUri = (url) => `urn:netcapture:dom:${targetOf(url)}`;
/**
 * Where one of its frames' documents is: by the frame's index path and
 * its URL, as a frame can have its parent's URL (about:blank written by
 * script) or another frame's, and two records of one URL in one
 * millisecond are one to a replay tool.
 */
export const frameUri = (path, url) => `urn:netcapture:frame:${path.join('.')}:${targetOf(url)}`;
/** Where a page's thumbnail is in the archive, as ReplayWeb.page looks it up by the page's URL. */
export const thumbnailUri = (url) => `urn:thumbnail:${url}`;
/** The type of a WebSocket's record: a line of JSON a frame, as Chrome's debugger reports one (provisional). */
export const WEBSOCKET_TYPE = 'application/jsonl; format="cdp"';
/**
 * How long before its segment began a frame's time can be and be a time of
 * day still, as the channels report reads it (inventory/digest.mjs): release
 * 1.0.0 recorded Chrome's monotonic clock, seconds since the computer started.
 */
const FRAME_SLACK_MS = 60_000;
/** How much of the spool of WebSocket frames is read at a time: a channel's record is written a piece at a time. */
const SPOOL_READ = 1 << 20;

/**
 * Whether `raw` is a WebSocket recorded as one entry, not as a live
 * channel's segments: as release 1.0.0 recorded each socket at its close
 * and Chrome DevTools saves one, by its ws(s):// URL, its type or its frames.
 */
function isLoneSocket(raw) {
  if (isSegment(raw)) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw.request.url)?.[1]?.toLowerCase();
  return scheme === 'ws' || scheme === 'wss' || String(raw._resourceType ?? '').toLowerCase() === 'websocket' || Array.isArray(raw._webSocketMessages);
}

/**
 * The kinds of event --events network keeps: netcapture's own, of the page
 * and what it showed. The background stream's storage, idb and log events,
 * whose values routinely hold tokens, and the kinds of other recorders, of
 * which nothing is known, are left out unless --events all.
 */
export const PAGE_KINDS = Object.freeze(['session', 'navigate', 'tab', 'dialog', 'mark', 'gap', 'click', 'submit', 'key', 'scroll', 'input', 'file', 'drag', 'link', 'outline', 'snapshot', 'screenshot']);

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, as ZIP uses it), from a table: zlib.crc32 is missing
// before Node 22.2.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** The CRC-32 of `bytes`, continued from `crc`, the CRC of the bytes before them. */
export function crc32(bytes, crc = 0) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// ZIP (APPNOTE 6.3.10), STORED only: the WARC and a compressed index must be
// stored for a replay tool to read a record by its offset, and what is
// already compressed is never deflated again.
// ---------------------------------------------------------------------------

const U16 = 0xffff;
const U32 = 0xffffffff;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A date as an MS-DOS date and time, in UTC; one it cannot hold (before 1980, after 2107) as 1980-01-01. */
function dosTime(date) {
  const d = new Date(date);
  const year = d.getUTCFullYear();
  if (!(year >= 1980 && year <= 2107)) return { time: 0, day: (1 << 5) | 1 };
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { time, day };
}

/** A zip64 extended information extra field holding `values`, each 8 bytes. */
function zip64Extra(values) {
  const field = Buffer.alloc(4 + values.length * 8);
  field.writeUInt16LE(0x0001, 0);
  field.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => field.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return field;
}

/**
 * A ZIP written to `sink`: { write(bytes) } and, when the output is a file
 * that can be written in place, writeAt(bytes, position). Its entries are
 * added in turn: add() one whole, begin() one written a piece at a time.
 * Each resolves to { name, bytes, sha256 }. A value of `zip64Limit` or more
 * is written as zip64 (tests set a small limit, to read what a ZIP of more
 * than 4 GiB holds).
 */
export function createZip(sink, { date = new Date(0), zip64Limit = U32 } = {}) {
  const { time, day } = dosTime(date);
  const inPlace = typeof sink.writeAt === 'function';
  const entries = [];
  let position = 0;
  let writing = null;
  const big = (n) => n >= zip64Limit || n >= U32;

  async function put(bytes) {
    if (!bytes.length) return;
    await sink.write(bytes);
    position += bytes.length;
  }

  /** A local file header. A zip64 one gives its sizes in its extra field, all of them 0 until they are known. */
  function localHeader(name, { flags = 0, crc = 0, size = 0, zip64 = false }) {
    const nameBytes = Buffer.from(name, 'utf8');
    const extra = zip64 ? zip64Extra([size, size]) : Buffer.alloc(0);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(zip64 ? 45 : 20, 4);
    head.writeUInt16LE(flags, 6);
    head.writeUInt16LE(0, 8);
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(day, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(zip64 ? U32 : size, 18);
    head.writeUInt32LE(zip64 ? U32 : size, 22);
    head.writeUInt16LE(nameBytes.length, 26);
    head.writeUInt16LE(extra.length, 28);
    return Buffer.concat([head, nameBytes, extra]);
  }

  function check(name) {
    if (writing) throw new Error(`${name}: the entry ${writing} is still being written`);
    if (!/^[\x21-\x7e]+(?:\/[\x21-\x7e]+)*$/.test(name) || name.length > 255) throw new Error(`not an entry name: ${name}`);
  }

  /** Add the entry `name` holding `data` (a Buffer). */
  async function add(name, data) {
    check(name);
    const crc = crc32(data);
    const zip64 = big(data.length);
    const offset = position;
    await put(localHeader(name, { crc, size: data.length, zip64 }));
    await put(data);
    entries.push({ name, crc, size: data.length, offset, zip64, flags: 0 });
    return { name, bytes: data.length, sha256: sha256(data) };
  }

  /**
   * Begin the entry `name`, which write() then fills and end() closes. With
   * `zip64`, its local header has a zip64 extra field: it cannot be added
   * once its data follows, so an entry that may grow past 4 GiB, as the
   * WARC may, takes one from the start.
   */
  function begin(name, { zip64 = false } = {}) {
    check(name);
    writing = name;
    const offset = position;
    const flags = inPlace ? 0 : 0x0008;
    let crc = 0;
    let size = 0;
    const hash = createHash('sha256');
    const started = put(localHeader(name, { flags, zip64 }));
    // Awaited by write() and end(), which report a failure.
    started.catch(() => {});
    return {
      /** Bytes written to the entry so far: the offset within it of what is written next. */
      get size() {
        return size;
      },
      async write(bytes) {
        await started;
        crc = crc32(bytes, crc);
        size += bytes.length;
        hash.update(bytes);
        await put(bytes);
      },
      async end() {
        await started;
        if (!zip64 && big(size)) throw new Error(`${name} is too large for a ZIP entry without zip64`);
        if (inPlace) {
          await sink.writeAt(localHeader(name, { flags, crc, size, zip64 }), offset);
        } else {
          const descriptor = Buffer.alloc(zip64 ? 24 : 16);
          descriptor.writeUInt32LE(0x08074b50, 0);
          descriptor.writeUInt32LE(crc, 4);
          if (zip64) {
            descriptor.writeBigUInt64LE(BigInt(size), 8);
            descriptor.writeBigUInt64LE(BigInt(size), 16);
          } else {
            descriptor.writeUInt32LE(size, 8);
            descriptor.writeUInt32LE(size, 12);
          }
          await put(descriptor);
        }
        entries.push({ name, crc, size, offset, zip64, flags });
        writing = null;
        return { name, bytes: size, sha256: hash.digest('hex') };
      },
    };
  }

  /** The central directory and its end record; nothing can be added after. */
  async function close() {
    if (writing) throw new Error(`the entry ${writing} is still being written`);
    const start = position;
    for (const e of entries) {
      const nameBytes = Buffer.from(e.name, 'utf8');
      const sizes64 = e.zip64 || big(e.size);
      const offset64 = big(e.offset);
      const values = [...(sizes64 ? [e.size, e.size] : []), ...(offset64 ? [e.offset] : [])];
      const extra = values.length ? zip64Extra(values) : Buffer.alloc(0);
      const head = Buffer.alloc(46);
      head.writeUInt32LE(0x02014b50, 0);
      // Made by Unix, version 4.5, so that the mode below is read as one.
      head.writeUInt16LE((3 << 8) | 45, 4);
      head.writeUInt16LE(values.length ? 45 : 20, 6);
      head.writeUInt16LE(e.flags, 8);
      head.writeUInt16LE(0, 10);
      head.writeUInt16LE(time, 12);
      head.writeUInt16LE(day, 14);
      head.writeUInt32LE(e.crc, 16);
      head.writeUInt32LE(sizes64 ? U32 : e.size, 20);
      head.writeUInt32LE(sizes64 ? U32 : e.size, 24);
      head.writeUInt16LE(nameBytes.length, 28);
      head.writeUInt16LE(extra.length, 30);
      head.writeUInt16LE(0, 32);
      head.writeUInt16LE(0, 34);
      head.writeUInt16LE(0, 36);
      head.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      head.writeUInt32LE(offset64 ? U32 : e.offset, 42);
      await put(Buffer.concat([head, nameBytes, extra]));
    }
    const size = position - start;
    const count = entries.length;
    if (count >= U16 || big(size) || big(start)) {
      const at = position;
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE((3 << 8) | 45, 12);
      record.writeUInt16LE(45, 14);
      record.writeUInt32LE(0, 16);
      record.writeUInt32LE(0, 20);
      record.writeBigUInt64LE(BigInt(count), 24);
      record.writeBigUInt64LE(BigInt(count), 32);
      record.writeBigUInt64LE(BigInt(size), 40);
      record.writeBigUInt64LE(BigInt(start), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(BigInt(at), 8);
      locator.writeUInt32LE(1, 16);
      await put(Buffer.concat([record, locator]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(count, U16), 8);
    end.writeUInt16LE(Math.min(count, U16), 10);
    end.writeUInt32LE(big(size) ? U32 : size, 12);
    end.writeUInt32LE(big(start) ? U32 : start, 16);
    await put(end);
    return { bytes: position, entries: count };
  }

  return { add, begin, close };
}

/** A sink of a file at `path`, created with `mode`, that a ZIP writes in place: { write, writeAt, close }. */
export async function fileSink(path, { mode = 0o600 } = {}) {
  const handle = await open(path, 'w', mode);
  let position = 0;
  const writeAll = async (bytes, at) => {
    for (let done = 0; done < bytes.length; ) {
      const { bytesWritten } = await handle.write(bytes, done, bytes.length - done, at + done);
      done += bytesWritten;
    }
  };
  return {
    async write(bytes) {
      await writeAll(bytes, position);
      position += bytes.length;
    },
    writeAt: (bytes, at) => writeAll(bytes, at),
    close: () => handle.close(),
  };
}

/** A sink of a stream, such as standard output: { write, close }; a ZIP writes data descriptors to it. */
export function streamSink(stream) {
  return {
    write: (bytes) => new Promise((resolve, reject) => stream.write(bytes, (err) => (err ? reject(err) : resolve()))),
    close: async () => {},
  };
}

// ---------------------------------------------------------------------------
// Lookup keys, as warcio.js 2.4 computes them and ReplayWeb.page (wabac.js
// 2.27) looks them up. Golden vectors pin both (cli/tests/fixtures/
// wacz-keys.json).
// ---------------------------------------------------------------------------

/**
 * A URL as an index key, as warcio.js's getSurt() makes it: lower-cased,
 * `www.` (`www2.`, ...) dropped, the host reversed, the port kept, and the
 * query's arguments sorted. What is not http(s) is its own key.
 */
export function surt(url) {
  try {
    if (!url.startsWith('https:') && !url.startsWith('http:')) return url;
    const parsed = new URL(url.replace(/^(https?:\/\/)www\d*\./, '$1').toLowerCase());
    let key = parsed.hostname.split('.').reverse().join(',');
    if (parsed.port) key += `:${parsed.port}`;
    key += `)${parsed.pathname}`;
    if (parsed.search) key += `?${parsed.search.slice(1).split('&').sort().join('&')}`;
    return key;
  } catch {
    return url;
  }
}

/**
 * The has(), set() and toString() of URLSearchParams, which warcio.js
 * builds a query with, without the scan of every pair that each of its
 * has() and set() makes, which made a body of many leaves take the square
 * of their number. A name is set once or replaced in place, so a Map of
 * the names, made well-formed as URLSearchParams makes them, keeps the
 * pairs in the same order.
 */
function queryParams() {
  const pairs = new Map();
  return {
    has: (name) => pairs.has(name.toWellFormed()),
    set: (name, value) => pairs.set(name.toWellFormed(), value),
    toString: () => new URLSearchParams([...pairs]).toString(),
  };
}

/** warcio.js's jsonToQueryParams(), as a query string. */
function jsonQuery(text, ignoreInvalid) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  const q = queryParams();
  // An object, as warcio.js has it: its inherited names are counted as names already seen.
  const dupes = {};
  const keyOf = (key) => {
    if (!q.has(key)) return key;
    if (!(key in dupes)) dupes[key] = 1;
    return `${key}.${++dupes[key]}_`;
  };
  const walk = (value, key = '') => {
    let leaf = '';
    if (typeof value === 'object' && !(value instanceof Array)) {
      try {
        for (const [k, v] of Object.entries(value)) walk(v, k);
      } catch {
        if (value === null) leaf = 'null';
      }
    } else if (value instanceof Array) {
      for (let i = 0; i < value.length; i++) walk(value[i], key);
    }
    if (['string', 'number', 'boolean'].includes(typeof value)) leaf = value.toString();
    if (leaf) q.set(keyOf(key), leaf);
  };
  try {
    walk(json);
  } catch (err) {
    if (!ignoreInvalid) throw err;
  }
  return q.toString();
}

/**
 * Where warcio.js's `text.split(new RegExp('-*' + boundary + '-*', 'mi'))`
 * splits `text`, found without a regular expression: the boundary is the
 * page's, and as a pattern it can take a time that grows with the square
 * of the body, or faster. The same parts for a boundary of ASCII with no
 * character a pattern gives a meaning to; null for any other.
 */
function splitOnBoundary(text, boundary) {
  if (!boundary || !/^[\x20-\x7e]+$/.test(boundary) || /[\\^$.|?*+()[\]{}]/.test(boundary)) return null;
  const lower = text.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const needle = boundary.toLowerCase();
  const allDashes = /^-+$/.test(needle);
  const parts = [];
  let from = 0;
  let last = 0;
  for (;;) {
    const i = lower.indexOf(needle, from);
    if (i === -1) break;
    let start = i;
    let end = i + needle.length;
    if (allDashes) {
      while (end < text.length && text.charCodeAt(end) === 45) end++;
    } else {
      while (start > from && text.charCodeAt(start - 1) === 45) start--;
      while (end < text.length && text.charCodeAt(end) === 45) end++;
    }
    parts.push(text.slice(last, start));
    last = end;
    from = end;
  }
  parts.push(text.slice(last));
  return parts;
}

/** warcio.js's mfdToQueryParams(), as a query string: a multipart form's simple fields. */
function multipartQuery(text, contentType) {
  const params = queryParams();
  const parts = splitOnBoundary(text, contentType.split('boundary=')[1] ?? 'undefined');
  for (const part of parts ?? []) {
    const m = part.trim().match(/name="([^"]+)"\r\n\r\n(.*)/im);
    if (m) params.set(m[1], m[2]);
  }
  return params.toString();
}

/** warcio.js's binaryToString() of a body read as text: its base64, when its characters are Latin-1 (btoa()). */
const postDataQuery = (text) => `__wb_post_data=${/^[\x00-\xff]*$/.test(text) ? Buffer.from(text, 'latin1').toString('base64') : ''}`;

/**
 * The index key of a request that is not a GET, as warcio.js's
 * postToGetUrl() makes it of the request ReplayWeb.page is asked for, its
 * body read as text: { url, query, requestBody, urlkey }, `url` the URL
 * with `__wb_method=<METHOD>&` and the query appended, `query` as warcio.js
 * keeps it, `requestBody` the query decoded as the URL has it (what the
 * CDXJ line gives), `urlkey` its surt(). The query is cut to QUERY_MAX
 * characters, as warcio.js's indexer cuts it. Null for a GET.
 */
export function lookupKey({ method, url, contentType = '', body = '' }) {
  if (method === 'GET') return null;
  const type = String(contentType ?? '');
  let query;
  switch (type.split(';')[0]) {
    case 'application/x-www-form-urlencoded':
      query = body;
      break;
    case 'application/json':
      query = jsonQuery(body, true);
      break;
    case 'text/plain':
      try {
        query = jsonQuery(body, false);
      } catch {
        query = postDataQuery(body);
      }
      break;
    case 'multipart/form-data':
      query = multipartQuery(body, type);
      break;
    default:
      query = postDataQuery(body);
  }
  if (query.length > QUERY_MAX) query = query.slice(0, QUERY_MAX);
  let decoded;
  try {
    decoded = decodeURI(query);
  } catch {
    decoded = '';
  }
  const keyUrl = `${url}${url.indexOf('?') > 0 ? '&' : '?'}__wb_method=${method}&${decoded}`;
  return { url: keyUrl, query, requestBody: decoded, urlkey: surt(keyUrl) };
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const METHOD = /^[A-Za-z][A-Za-z0-9_-]{0,19}$/;
const RECORD_END = Buffer.from('\r\n\r\n');

/** The UTF-8 bytes of what is not printable ASCII, percent-encoded. */
const percentEncoded = (text) => text.replace(/[^\x21-\x7e]+/g, (run) => [...Buffer.from(run, 'utf8')].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));

/** A header's value as a record writes it: CR, LF and the other control characters but tab dropped, what is not ASCII percent-encoded. */
const headerValue = (value) =>
  String(value)
    .replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, '')
    .replace(/[^\x09\x20-\x7e]+/g, (run) => percentEncoded(run));

/** A URL as a record's target: without its fragment, and with any character that cannot be in a URI percent-encoded. */
export const targetOf = (url) => percentEncoded(String(url).split('#')[0]);

/** The value of the first header `name` in `headers`, in any letter case, or undefined. */
const headerOf = (headers, name) => (Array.isArray(headers) ? headers.find((h) => isObject(h) && typeof h.name === 'string' && h.name.toLowerCase() === name)?.value : undefined);

/** A type without its parameters, lower-cased. */
const baseType = (type) => String(type ?? '').split(';')[0].trim().toLowerCase();

/** A Content-Type whose charset says utf-8: the text Chrome decoded is written as UTF-8. */
function utf8Type(type) {
  const text = String(type);
  return /;\s*charset\s*=/i.test(text) ? text.replace(/;\s*charset\s*=\s*(?:"[^"]*"|[^;]*)/i, '; charset=utf-8') : `${text}; charset=utf-8`;
}

/** Types whose bytes are compressed already, written at gzip's lowest level: images but SVG, BMP and icons, audio, video, WOFF fonts, archives and PDF. */
const COMPRESSED = /^(?:image\/(?!svg|bmp|x-icon|vnd\.microsoft\.icon)|audio\/|video\/|font\/woff|application\/(?:zip|gzip|x-gzip|x-7z-compressed|x-rar-compressed|x-bzip2|zstd|pdf|font-woff))/;

/** The id of the record `type` of entry `n` of capture `captureId`: a UUID of version 8, the same for the same three. */
function recordId(captureId, n, type) {
  const hex = createHash('sha256').update(`netcapture\n${captureId}\n${n}\n${type}`).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `<urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}>`;
}

/** A WARC record's header block: the version line, `fields` ([name, value], those with no value left out), and the blank line. */
function warcHead(fields) {
  let text = 'WARC/1.1\r\n';
  for (const [name, value] of fields) if (value !== undefined && value !== null && value !== '') text += `${name}: ${headerValue(value)}\r\n`;
  return Buffer.from(`${text}\r\n`, 'utf8');
}

/** The status line's reason: the entry's, when it is printable, else the standard one, for HTTP/2 has none. */
function reasonOf(status, statusText) {
  const given = typeof statusText === 'string' ? statusText.trim() : '';
  if (given && /^[\x20-\x7e]+$/.test(given)) return given;
  return STATUS_CODES[status] ?? 'Unknown';
}

/** The ALPN name of the protocol a response says it came over, for WARC-Protocol, or null. */
function protocolOf(httpVersion) {
  const v = String(httpVersion ?? '').trim().toLowerCase();
  if (v === 'http/1.1' || v === 'http/1.0') return v;
  if (v === 'h2' || v === 'http/2' || v === 'http/2.0') return 'h2';
  if (v === 'h3' || v === 'http/3' || /^h3-\d+$/.test(v)) return 'h3';
  return null;
}

/**
 * Why `entry` (as normaliseEntry() gives it) is left out, as { reason,
 * detail } (see SKIP_LABELS), or null when it is written.
 */
export function verdictOf(entry) {
  const request = entry.request;
  const response = isObject(entry.response) ? entry.response : {};
  const url = String(request.url);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? '';
  const type = String(entry._resourceType ?? '').toLowerCase();
  const method = String(request.method ?? '');
  const content = isObject(response.content) ? response.content : {};
  const status = Number(response.status);
  if (scheme === 'ws' || scheme === 'wss' || type === 'websocket' || Array.isArray(entry._webSocketMessages)) return { reason: 'websocket' };
  if (scheme !== 'http' && scheme !== 'https') return { reason: 'scheme', detail: scheme ? `${scheme}:` : '' };
  if (!METHOD.test(method)) return { reason: 'invalid', detail: 'not an HTTP method' };
  if (!Number.isFinite(Date.parse(entry.startedDateTime)) || !/^\d{4}-/.test(new Date(Date.parse(entry.startedDateTime)).toISOString())) return { reason: 'invalid', detail: 'no start time' };
  if (type === 'eventsource' || Array.isArray(entry._eventSourceMessages) || baseType(content.mimeType) === 'text/event-stream' || baseType(headerOf(response.headers, 'content-type')) === 'text/event-stream') return { reason: 'eventsource' };
  if (type === 'ping') return { reason: 'ping' };
  if (type === 'preflight' || (method === 'OPTIONS' && headerOf(request.headers, 'access-control-request-method') !== undefined)) return { reason: 'preflight' };
  if (entry._error !== undefined && entry._error !== null) return { reason: 'failed', detail: String(entry._error) };
  if (!Number.isSafeInteger(status) || status < 100 || status > 999) return { reason: 'failed', detail: Number.isFinite(status) ? `status ${status}` : 'no status' };
  // A status that has no body by its definition: written with none.
  if (status < 200 || status === 204 || status === 205 || (status >= 300 && status < 400 && status !== 304) || method === 'HEAD') return null;
  if (status === 304) return { reason: 'not-modified' };
  if (content._bodySkipped !== undefined) {
    const why = String(content._bodySkipped);
    return why === 'too-large' || why === 'too-large-for-server' ? { reason: 'too-large', detail: why } : why === 'binary' ? { reason: 'binary' } : { reason: 'body-skipped', detail: why };
  }
  if (content._bodyUnavailable) return { reason: 'body-unavailable' };
  if (!Object.hasOwn(content, 'text') && isObject(content._blob)) {
    return { reason: 'body-unread', detail: content._blobMissing === true ? 'its blob is not on the server' : 'a blob reference not read' };
  }
  const text = content.text;
  const size = Number(content.size);
  if ((typeof text !== 'string' || text === '') && !(size === 0)) return { reason: 'no-body' };
  if (status === 206) {
    const range = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(String(headerOf(response.headers, 'content-range') ?? ''));
    const length = typeof text === 'string' ? (content.encoding === 'base64' ? Buffer.byteLength(text, 'base64') : Buffer.byteLength(text, 'utf8')) : 0;
    if (!range || Number(range[1]) !== 0 || Number(range[2]) !== Number(range[3]) - 1 || Number(range[3]) !== length) return { reason: 'partial' };
  }
  return null;
}

/** The labels the summary gives the reasons an entry is left out, in the order it lists them. */
export const SKIP_LABELS = Object.freeze({
  failed: 'failed',
  preflight: 'preflight',
  'too-large': 'too large',
  binary: 'binary (Text only)',
  'body-skipped': 'body not kept',
  'body-unavailable': 'body unavailable',
  'body-unread': 'body not read',
  'no-body': 'no body',
  'not-modified': '304 without a body',
  partial: 'partial 206',
  ping: 'beacon',
  eventsource: 'event stream',
  websocket: 'WebSocket',
  scheme: 'not http(s)',
  invalid: 'not a request',
});

/** A request's body: { bytes, text, truncated }, `text` as a page's request gives it to ReplayWeb.page (UTF-8, with replacement). */
function bodyOf(postData) {
  if (!isObject(postData)) return { bytes: Buffer.alloc(0), text: '', truncated: false };
  const truncated = postData._bodySkipped !== undefined || postData._masked === 'whole' || (!Object.hasOwn(postData, 'text') && isObject(postData._blob));
  if (typeof postData.text !== 'string') return { bytes: Buffer.alloc(0), text: '', truncated };
  if (postData._encoding === 'base64') {
    const bytes = Buffer.from(postData.text, 'base64');
    return { bytes, text: new TextDecoder('utf-8').decode(bytes), truncated };
  }
  return { bytes: Buffer.from(postData.text, 'utf8'), text: postData.text, truncated };
}

/** The objects of a list copied, as the masker changes them in place. */
const copies = (list) => (Array.isArray(list) ? list.map((item) => (isObject(item) ? { ...item } : item)) : list);

/**
 * `entry` with the network masker applied again, as --secrets strip does:
 * to its request, its URL, headers and body, and to the URLs of its
 * response's headers, a redirect's Location among them. A copy of what
 * changed, or `entry` when nothing did.
 */
function remasked(entry) {
  const request = { ...entry.request, headers: copies(entry.request.headers), queryString: copies(entry.request.queryString) };
  const post = request.postData;
  if (isObject(post)) request.postData = { ...post, params: copies(post.params) };
  const response = isObject(entry.response) ? { ...entry.response, headers: copies(entry.response.headers) } : entry.response;
  const holder = { request, response };
  MASK.maskEntry(holder, { frames: false });
  return holder._masked ? { ...entry, request, response } : entry;
}

/** What --secrets strip writes for a value a person typed or chose, in a capture not masked as it was recorded. */
const LEFT_OUT = Object.freeze({ masked: 'export' });
/** A value an event or an outline node holds, unless it is masked already or empty. */
const holdsValue = (value) => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && !value.length) && !(isObject(value) && typeof value.masked === 'string');

/**
 * An event of a capture whose policy does not say it was masked as it was
 * recorded, as --secrets strip writes it: its URLs masked as requests'
 * are, and what a person typed or chose left out, as {"masked": "export"}:
 * an input's value, a prompt's answer, what an outline's fields hold. The
 * page agent told a credential field by its page, which an event no longer
 * has, so every such value is left out, not only a credential's. What the
 * page wrote, its titles' text, messages and names, is kept, as it is
 * with masking on. A copy, or `event` when nothing changed.
 */
function typedLeftOut(event) {
  const copy = structuredClone(event);
  let changed = false;
  const url = (holder, key) => {
    if (!isObject(holder) || typeof holder[key] !== 'string') return;
    const masked = MASK.maskUrl(holder[key]);
    if (masked !== holder[key]) {
      holder[key] = masked;
      changed = true;
    }
  };
  const drop = (holder, ...keys) => {
    for (const key of keys) {
      if (!isObject(holder) || !(key in holder)) continue;
      delete holder[key];
      changed = true;
    }
  };
  const leaveOut = (holder) => {
    if (!isObject(holder) || !holdsValue(holder.value)) return;
    holder.value = { ...LEFT_OUT };
    drop(holder, 'truncated');
    changed = true;
  };
  for (const key of ['url', 'title', 'action']) url(copy, key);
  const detail = isObject(copy.detail) ? copy.detail : {};
  for (const described of [detail.target, detail.submitter, detail.from, detail.to]) url(described?.form, 'action');
  if (copy.kind === 'input') {
    leaveOut(copy);
    drop(copy, 'selected', 'more', 'optionValue');
    drop(detail, 'selected');
    if (isObject(detail.option) && Object.keys(detail.option).some((key) => key !== 'role')) {
      detail.option = { role: 'option' };
      changed = true;
    }
  }
  if (copy.kind === 'dialog') leaveOut(copy);
  if (copy.kind === 'outline' && Array.isArray(detail.nodes)) {
    for (const node of detail.nodes) {
      leaveOut(node);
      for (const key of ['href', 'action', 'frame']) url(node, key);
    }
  }
  return changed ? copy : event;
}

// ---------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------

/**
 * A WACZ writer to `sink` (fileSink() or streamSink()). `capture` is the
 * capture's metadata, as its listing row or a HAR's `_capture` has it, its
 * `id` at least; `secrets` 'strip' or 'keep', `events` 'network' or 'all';
 * `software` names the writer; `created` is when the WACZ is made.
 *
 * `blob(digest, bytes)` resolves to the bytes of a blob of the capture's
 * project, checked against its digest, or null when they are not to be
 * had; `bytes` is the size its reference says. Without it, as for a local
 * HAR, snapshots and screenshots, whose events only refer to their blobs,
 * are counted as not read.
 *
 * Give it the capture's items in turn, then finish():
 *   page(page)            a HAR page; the last given of an id counts
 *   entry(entry, n)       an entry, `n` its place in the capture (view=index's)
 *   event(event)          an event
 * finish() resolves to the summary: { pages, responses, skipped, events, ... }.
 * abort() removes what it holds of a failed export.
 */
export async function createWaczWriter({ sink, capture, secrets = 'strip', events = 'network', software = 'netcapture', created = new Date(), zip64Limit, blob = null } = {}) {
  if (!['strip', 'keep'].includes(secrets)) throw new Error('secrets is strip or keep');
  if (!['network', 'all'].includes(events)) throw new Error('events is network or all');
  const strip = secrets === 'strip';
  // Only a policy says what was masked as the capture was recorded: one of
  // 1.0, or of a server that keeps none, may hold what was typed in clear.
  const maskedAtSource = isObject(capture?.policy) && capture.policy.maskCredentials === true;
  const captureId = String(capture?.id ?? 'capture');
  const zip = createZip(sink, { date: created, zip64Limit });
  const warc = zip.begin(`archive/${WARC_NAME}`, { zip64: true });
  const files = [];
  const cdx = [];
  const skipped = [];
  const channels = [];
  const pages = new Map();
  const documents = [];
  // Whether an entry has the facts of release 1.0.1 on, which starts a
  // page with its document's request and files the document under it.
  let loaderIds = false;
  const kept = new Set(PAGE_KINDS);
  const counts = {
    entries: 0,
    responses: 0,
    bodiless: 0,
    revalidated: 0,
    redirects: 0,
    ranges: 0,
    remasked: 0,
    truncated: 0,
    events: 0,
    eventsMasked: 0,
    eventsLeftOut: 0,
    eventKindsLeftOut: {},
    channels: 0,
    frames: 0,
    snapshots: 0,
    snapshotDocs: 0,
    snapshotsUnread: 0,
    snapshotsLeftOut: 0,
    screenshots: 0,
    thumbnails: 0,
    thumbnailsUnread: 0,
  };
  let eventsFile = null;
  let eventsBuffer = [];
  let eventsBytes = 0;
  let tempDir = null;
  // A WebSocket's frames, a segment at a time, as lines of its record, until its channel is joined.
  let spool = null;
  // How many events were given, which names a snapshot's records.
  let eventCount = 0;
  // Of each page, the text of its latest snapshot of the top frame, and its first screenshot.
  const pageTexts = new Map();
  const pageShots = new Map();

  /** A directory of the writer's own, for its temporary files. */
  async function ownDir() {
    tempDir ??= await mkdtemp(join(tmpdir(), 'netcapture-wacz-'));
    return tempDir;
  }

  /** Write one record; resolves to where it is in the WARC: { offset, length }. */
  async function writeRecord(fields, block, mime) {
    const head = warcHead([...fields, ['Content-Length', String(block.length)]]);
    const level = COMPRESSED.test(baseType(mime)) ? 1 : 6;
    const member = await gzip(Buffer.concat([head, block, RECORD_END]), { level });
    const offset = warc.size;
    await warc.write(member);
    return { offset, length: member.length };
  }

  /**
   * Write a `resource` record of `payload` at `uri`, dated `date` (ISO), its
   * type `contentType`, with `fields` besides, and index it, as a replay
   * tool looks a resource up: by its URI, with its type and status 200.
   */
  async function writeResource(uri, date, contentType, payload, { id, fields = [] }) {
    const digest = `sha256:${sha256(payload)}`;
    const where = await writeRecord(resourceFields(uri, date, contentType, digest, { id, fields }), payload, contentType);
    indexResource(uri, date, contentType, digest, where);
  }

  /** A `resource` record's WARC fields, but its length. */
  const resourceFields = (uri, date, contentType, digest, { id, fields }) => [
    ['WARC-Type', 'resource'],
    ['WARC-Record-ID', id],
    ['WARC-Date', date],
    ['WARC-Target-URI', uri],
    ...fields,
    ['Content-Type', contentType],
    ['WARC-Payload-Digest', digest],
    ['WARC-Block-Digest', digest],
  ];

  /** A `resource` record's index line, as a replay tool looks a resource up: by its URI, with its type and status 200. */
  function indexResource(uri, date, contentType, digest, where) {
    const line = { url: uri, digest, mime: baseType(contentType), filename: WARC_NAME, offset: String(where.offset), length: String(where.length), status: '200' };
    cdx.push(`${surt(uri)} ${date.replace(/[-:T.Z]/g, '')} ${JSON.stringify(line)}`);
  }

  /**
   * A `resource` record of what the spool holds at `places`, in turn, as
   * writeResource() writes one, but never whole: its digest and length are
   * read first, a piece at a time, then its head, those pieces again and
   * its end go through one gzip stream into the WARC. A WebSocket kept
   * open for an hour can hold gigabytes of frames; memory stays bounded by
   * a piece (design 11.9: by the largest single body, which a frame is).
   */
  async function writeSpooled(uri, date, contentType, places, { id, fields = [] }) {
    const pieces = async function* () {
      for (const at of places) {
        for (let from = 0; from < at.length; from += SPOOL_READ) yield await unspool({ offset: at.offset + from, length: Math.min(SPOOL_READ, at.length - from) });
      }
    };
    const hash = createHash('sha256');
    let length = 0;
    for await (const piece of pieces()) {
      hash.update(piece);
      length += piece.length;
    }
    const digest = `sha256:${hash.digest('hex')}`;
    const head = warcHead([...resourceFields(uri, date, contentType, digest, { id, fields }), ['Content-Length', String(length)]]);
    const offset = warc.size;
    const record = async function* () {
      yield head;
      yield* pieces();
      yield RECORD_END;
    };
    const level = COMPRESSED.test(baseType(contentType)) ? 1 : 6;
    const into = new Writable({
      write(chunk, _encoding, done) {
        warc.write(chunk).then(() => done(), done);
      },
    });
    await pipeline(Readable.from(record()), createGzip({ level }), into);
    indexResource(uri, date, contentType, digest, { offset, length: warc.size - offset });
  }

  /** A blob a snapshot or a screenshot refers to, or null when there is no reading it. */
  const blobOf = async (digest, bytes) => (blob ? ((await blob(digest, bytes)) ?? null) : null);

  /** The response's HTTP head and payload, as the record has them. */
  function responseBlock(entry, status, bodiless) {
    const response = entry.response;
    const content = isObject(response.content) ? response.content : {};
    const text = typeof content.text === 'string' ? content.text : '';
    const base64 = content.encoding === 'base64';
    const payload = bodiless || !text ? Buffer.alloc(0) : base64 ? Buffer.from(text, 'base64') : Buffer.from(text, 'utf8');
    const textBody = !bodiless && !base64 && text !== '';
    // A full 206 is written as the 200 it holds, with that reason.
    const lines = [`HTTP/1.1 ${status} ${reasonOf(status, Number(response.status) === status ? response.statusText : '')}`];
    let type = null;
    for (const h of Array.isArray(response.headers) ? response.headers : []) {
      if (!isObject(h) || typeof h.name !== 'string' || !TOKEN.test(h.name)) continue;
      const lower = h.name.toLowerCase();
      let value = String(h.value ?? '');
      if (lower.includes(SECRET_HEADER) || value === '[redacted]' || (strip && SECRET_HEADERS.includes(lower))) continue;
      if (lower === 'content-length') continue;
      if (lower === 'content-range' && Number(response.status) === 206) continue;
      if (lower === 'content-encoding' || lower === 'transfer-encoding') {
        lines.push(`x-orig-${lower}: ${headerValue(value)}`);
        continue;
      }
      if (lower === 'content-type') {
        if (textBody) value = utf8Type(value);
        type ??= value;
      }
      lines.push(`${h.name}: ${headerValue(value)}`);
    }
    lines.push(`Content-Length: ${payload.length}`);
    return { head: Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8'), payload, type };
  }

  /** The request's HTTP head and body, as the record has them, and the body's text for its key. */
  function requestBlock(entry) {
    const request = entry.request;
    const url = String(request.url);
    const postData = request.postData;
    const body = bodyOf(postData);
    const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^#]*)/i.exec(url);
    let target = m?.[2] || '/';
    if (!target.startsWith('/')) target = `/${target}`;
    const lines = [`${request.method} ${percentEncoded(target)} HTTP/1.1`];
    let host = null;
    let authority = null;
    let type;
    let length = false;
    for (const h of Array.isArray(request.headers) ? request.headers : []) {
      if (!isObject(h) || typeof h.name !== 'string') continue;
      const lower = h.name.toLowerCase();
      const value = String(h.value ?? '');
      if (lower === ':authority') authority ??= value;
      if (lower.startsWith(':') || !TOKEN.test(h.name)) continue;
      if (lower.includes(SECRET_HEADER) || value === '[redacted]' || (strip && SECRET_HEADERS.includes(lower))) continue;
      if (lower === 'host') host ??= value;
      if (lower === 'content-type') type = type === undefined ? value : `${type}, ${value}`;
      if (lower === 'content-length') {
        if (!length) lines.push(`${h.name}: ${body.bytes.length}`);
        length = true;
        continue;
      }
      lines.push(`${h.name}: ${headerValue(value)}`);
    }
    if (!length && body.bytes.length) lines.push(`Content-Length: ${body.bytes.length}`);
    if (host === null) lines.splice(1, 0, `Host: ${headerValue(authority ?? m?.[1] ?? '')}`);
    const contentType = type ?? (isObject(postData) && typeof postData.mimeType === 'string' ? postData.mimeType : '');
    return { head: Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8'), payload: body.bytes, text: body.text, contentType, truncated: body.truncated };
  }

  /**
   * Write `entry` (normalised) as its response and request records, and
   * index it. A WebSocket's handshake (`handshake`) is written so, its
   * response marked as one whose payload, the socket's frames, is not in
   * it, and counted with its channel.
   */
  async function writePair(entry, n, { handshake = false } = {}) {
    const request = entry.request;
    const response = entry.response;
    const content = isObject(response.content) ? response.content : {};
    const recorded = Number(response.status);
    const status = recorded === 206 ? 200 : recorded;
    const method = String(request.method);
    const bodiless = recorded < 200 || recorded === 204 || recorded === 205 || (recorded >= 300 && recorded < 400) || method === 'HEAD';
    const uri = targetOf(request.url);
    const date = new Date(Date.parse(entry.startedDateTime)).toISOString();
    const res = responseBlock(entry, status, bodiless);
    const req = requestBlock(entry);
    const responseId = recordId(captureId, n, 'response');
    const payloadDigest = `sha256:${sha256(res.payload)}`;
    const blockDigest = `sha256:${createHash('sha256').update(res.head).update(res.payload).digest('hex')}`;
    const chromeType = baseType(content.mimeType);
    const headerType = baseType(res.type);
    const ip = typeof entry.serverIPAddress === 'string' ? entry.serverIPAddress.replace(/^\[|\]$/g, '') : '';
    const pageId = typeof entry.pageref === 'string' ? entry.pageref : '';
    const resourceType = typeof entry._resourceType === 'string' && /^[A-Za-z]+$/.test(entry._resourceType) ? entry._resourceType.toLowerCase() : '';
    const where = await writeRecord(
      [
        ['WARC-Type', 'response'],
        ['WARC-Record-ID', responseId],
        ['WARC-Date', date],
        ['WARC-Target-URI', uri],
        ['WARC-IP-Address', /^[0-9a-f.:]+$/i.test(ip) ? ip : ''],
        ['WARC-Protocol', protocolOf(response.httpVersion)],
        ['WARC-Page-ID', pageId],
        ['WARC-Resource-Type', resourceType],
        ['WARC-Identified-Payload-Type', chromeType && chromeType !== 'x-unknown' && headerType && chromeType !== headerType ? chromeType : ''],
        ['WARC-JSON-Metadata', entry._revalidated ? JSON.stringify({ origStatus: 304 }) : ''],
        ['WARC-Truncated', handshake ? 'payloadNotAvailable' : ''],
        ['Content-Type', 'application/http; msgtype=response'],
        ['WARC-Payload-Digest', payloadDigest],
        ['WARC-Block-Digest', blockDigest],
      ],
      Buffer.concat([res.head, res.payload]),
      res.type,
    );
    await writeRecord(
      [
        ['WARC-Type', 'request'],
        ['WARC-Record-ID', recordId(captureId, n, 'request')],
        ['WARC-Date', date],
        ['WARC-Target-URI', uri],
        ['WARC-Concurrent-To', responseId],
        ['WARC-Truncated', req.truncated ? 'length' : ''],
        ['Content-Type', 'application/http; msgtype=request'],
        ['WARC-Payload-Digest', `sha256:${sha256(req.payload)}`],
        ['WARC-Block-Digest', `sha256:${createHash('sha256').update(req.head).update(req.payload).digest('hex')}`],
      ],
      Buffer.concat([req.head, req.payload]),
      req.contentType,
    );
    const key = lookupKey({ method, url: uri, contentType: req.contentType, body: req.text });
    const line = {
      url: uri,
      digest: payloadDigest,
      ...(res.type ? { mime: String(res.type).split(';')[0].trim() } : {}),
      filename: WARC_NAME,
      offset: String(where.offset),
      length: String(where.length),
      status: String(status),
      ...(key ? { method, requestBody: key.requestBody } : {}),
    };
    cdx.push(`${key ? key.urlkey : surt(uri)} ${date.replace(/[-:T.Z]/g, '')} ${JSON.stringify(line)}`);
    if (handshake) return responseId;
    if (bodiless) counts.bodiless += 1;
    else counts.responses += 1;
    if (entry._revalidated) counts.revalidated += 1;
    if (recorded >= 300 && recorded < 400) counts.redirects += 1;
    if (recorded === 206) counts.ranges += 1;
    if (req.truncated) counts.truncated += 1;
    // A document, which may be the one that loaded its page, or another's
    // (see finish()); an entry of no type, as another tool's HAR has, is one
    // when it is HTML.
    if (resourceType === 'document' || (!entry._resourceType && /html/.test(headerType))) {
      let location = null;
      if (recorded >= 300 && recorded < 400) {
        try {
          location = targetOf(new URL(String(headerOf(response.headers, 'location') ?? response.redirectURL ?? ''), String(request.url)).href);
        } catch {
          /* no Location to follow */
        }
      }
      documents.push({ n, page: pageId || null, tab: entry._tabId ?? null, start: Date.parse(entry.startedDateTime), url: uri, date, location, ok: method === 'GET' && status === 200 && !bodiless });
    }
  }

  /** The line skipped.jsonl gives an entry left out: the same members, of the same types, in every line. */
  function skip(entry, n, { reason, detail = '' }, extra = '') {
    const request = isObject(entry?.request) ? entry.request : {};
    const status = Number(entry?.response?.status);
    skipped.push({
      n,
      method: typeof request.method === 'string' ? request.method : '',
      url: typeof request.url === 'string' ? (strip ? MASK.maskUrl(request.url) : request.url) : '',
      status: Number.isSafeInteger(status) ? status : 0,
      type: typeof entry?._resourceType === 'string' ? entry._resourceType : '',
      reason,
      detail: [detail, extra].filter(Boolean).join(' · '),
    });
  }

  /**
   * A live channel's segment, held until the channel is joined at the end:
   * its handshake's request and response without their bodies, its frames
   * counted, and a WebSocket's frames, as the lines of its record (see
   * frameLine()), put in the spool, the place of its lines kept.
   */
  async function hold(entry, n) {
    const light = { ...entry, _n: n };
    for (const key of ['_webSocketMessages', '_eventSourceMessages']) if (Array.isArray(entry[key])) light[key] = new Array(entry[key].length).fill(0);
    const request = isObject(entry.request) ? entry.request : {};
    const response = isObject(entry.response) ? entry.response : {};
    light.request = { method: request.method, url: request.url, httpVersion: request.httpVersion, headers: Array.isArray(request.headers) ? request.headers : [], queryString: [], cookies: [] };
    light.response = { status: response.status, statusText: response.statusText, httpVersion: response.httpVersion, headers: Array.isArray(response.headers) ? response.headers : [], content: { size: 0, mimeType: '' } };
    if (Array.isArray(entry._webSocketMessages) || Number(entry._webSocketMessagesDropped) > 0) {
      const start = Date.parse(entry.startedDateTime);
      const lines = (Array.isArray(entry._webSocketMessages) ? entry._webSocketMessages : []).map((m) => frameLine(m, start));
      const dropped = Number(entry._webSocketMessagesDropped);
      // As the normaliser fills them in, so that line i is the channel's frame i.
      if (Number.isSafeInteger(dropped) && dropped > 0 && dropped <= 1000) for (let i = 0; i < dropped; i++) lines.push(frameLine({ _dropped: true }));
      if (lines.length) light._spool = await spoolLines(lines.join(''));
    }
    channels.push(light);
  }

  /**
   * A frame as a line of a WebSocket's record: { ts, type, opcode,
   * payloadData }, flagged when it was cut short or left out. `ts` is its
   * time in seconds since the epoch, or null when what was recorded is no
   * time of day, as release 1.0.0's monotonic clock is not: before `start`,
   * when its segment began, by more than the slack.
   */
  function frameLine(message, start) {
    if (!isObject(message) || message._dropped) return `${JSON.stringify({ dropped: true })}\n`;
    let data = typeof message.data === 'string' ? message.data : '';
    if (strip && message.type === 'send') {
      const masked = MASK.maskFrame({ type: 'send', opcode: message.opcode, data });
      if (masked) data = masked.text;
    }
    const line = {
      ts: typeof message.time === 'number' && Number.isFinite(message.time) && Number.isFinite(start) && message.time * 1000 >= start - FRAME_SLACK_MS ? message.time : null,
      type: message.type === 'send' || message.type === 'receive' ? message.type : String(message.type ?? ''),
      opcode: Number.isSafeInteger(message.opcode) ? message.opcode : null,
      payloadData: data,
      ...(message._truncated ? { truncated: true, ...(Number.isSafeInteger(message._bytes) ? { bytes: message._bytes } : {}) } : {}),
    };
    return `${JSON.stringify(line)}\n`;
  }

  /** `text` added to the spool; resolves to where it is: { offset, length } in bytes. */
  async function spoolLines(text) {
    if (!spool) {
      const path = join(await ownDir(), 'frames.jsonl');
      spool = { path, handle: await open(path, 'w+', 0o600), bytes: 0 };
    }
    const bytes = Buffer.from(text, 'utf8');
    const at = { offset: spool.bytes, length: bytes.length };
    for (let done = 0; done < bytes.length; ) done += (await spool.handle.write(bytes, done, bytes.length - done, spool.bytes + done)).bytesWritten;
    spool.bytes += bytes.length;
    return at;
  }

  /** What the spool holds at `at`, from spoolLines(). */
  async function unspool(at) {
    const bytes = Buffer.alloc(at.length);
    for (let done = 0; done < at.length; ) {
      const { bytesRead } = await spool.handle.read(bytes, done, at.length - done, at.offset + done);
      if (!bytesRead) throw new Error('the spool of WebSocket frames is shorter than what was written to it');
      done += bytesRead;
    }
    return bytes;
  }

  /**
   * Each live channel once, its segments joined: a WebSocket whose
   * handshake was answered (101) as its handshake's records and a resource
   * of its frames; any other, and an event stream, listed in skipped.jsonl.
   */
  async function writeChannels() {
    const byChannel = new Map();
    for (const light of channels.sort((a, b) => a._n - b._n)) {
      const key = JSON.stringify([light._tabId ?? null, light._requestId, light._resourceType ?? null]);
      if (!byChannel.has(key)) byChannel.set(key, []);
      byChannel.get(key).push(light);
    }
    for (const pieces of byChannel.values()) {
      const joined = normaliseEntry(joinChannel(pieces));
      const n = pieces[0]._n;
      const frames = (joined._webSocketMessages?.length ?? 0) + (joined._eventSourceMessages?.length ?? 0);
      const said = `${joined._segments} ${joined._segments === 1 ? 'segment' : 'segments'}, ${frames} ${frames === 1 ? 'frame' : 'frames'}`;
      const verdict = verdictOf(joined) ?? { reason: 'websocket' };
      const url = String(joined.request.url);
      const scheme = /^(wss?):\/\//i.exec(url)?.[1]?.toLowerCase();
      if (verdict.reason !== 'websocket' || !scheme || Number(joined.response?.status) !== 101 || !Number.isFinite(Date.parse(joined.startedDateTime))) {
        const why = verdict.reason === 'websocket' && Number(joined.response?.status) !== 101 ? (joined._error ? String(joined._error) : `no handshake answered (status ${Number(joined.response?.status) || 0})`) : verdict.detail;
        skip(joined, n, { reason: verdict.reason, detail: why ?? '' }, said);
        continue;
      }
      // Its handshake, at the http(s) URL it was made to.
      let handshake = { ...joined, request: { ...joined.request, url: url.replace(/^ws/i, 'http') } };
      if (strip) handshake = remasked(handshake);
      const responseId = await writePair(handshake, n, { handshake: true });
      // Its frames, every segment's in order, each segment once, read from the spool as they are written.
      const seen = new Set();
      const places = [];
      for (const piece of [...pieces].sort((a, b) => a._segment - b._segment)) {
        if (seen.has(piece._segment)) continue;
        seen.add(piece._segment);
        if (piece._spool) places.push(piece._spool);
      }
      const target = strip ? MASK.maskUrl(url) : url;
      const date = new Date(Date.parse(joined.startedDateTime)).toISOString();
      await writeSpooled(targetOf(target), date, WEBSOCKET_TYPE, places, {
        id: recordId(captureId, n, 'resource'),
        fields: [
          ['WARC-Concurrent-To', responseId],
          ['WARC-Page-ID', typeof joined.pageref === 'string' ? joined.pageref : ''],
        ],
      });
      counts.channels += 1;
      counts.frames += frames;
    }
  }

  /** Every `_blob` a snapshot's detail refers to, by digest: the size each reference says. */
  function referenced(detail) {
    const sizes = new Map();
    const walk = (value, depth) => {
      if (depth > 6 || value === null || typeof value !== 'object') return;
      if (Array.isArray(value)) return value.forEach((v) => walk(v, depth + 1));
      if (isObject(value._blob) && typeof value._blob.digest === 'string' && Number.isSafeInteger(value._blob.bytes)) sizes.set(value._blob.digest, value._blob.bytes);
      for (const v of Object.values(value)) walk(v, depth + 1);
    };
    walk(detail, 0);
    return sizes;
  }

  /** When an event was, as a WARC-Date: its `t`, else null. */
  const dateOf = (event) => (typeof event.t === 'number' && Number.isFinite(event.t) && Number.isFinite(new Date(Math.floor(event.t)).getTime()) ? new Date(Math.floor(event.t)).toISOString() : null);

  /**
   * A snapshot of a top frame, as its documents' resource records, and the
   * text the top frame's shows as its page's, the latest kept. Left out,
   * with --secrets strip, of a capture not masked as it was recorded, whose
   * snapshots hold what was typed as it was typed; not read when its blobs
   * are not to be had.
   */
  async function writeSnapshot(event) {
    const date = dateOf(event);
    if (!date || !isObject(event.detail)) return;
    if (strip && !maskedAtSource) {
      counts.snapshotsLeftOut += 1;
      return;
    }
    const sizes = referenced(event.detail);
    const built = blob ? await archiveDocuments(event, { blob: (digest) => blobOf(digest, sizes.get(digest)), name: (doc) => frameUri(doc.path, doc.url || 'about:blank') }) : null;
    if (!built) {
      counts.snapshotsUnread += 1;
      return;
    }
    const seq = eventCount;
    for (const [i, doc] of built.docs.entries()) {
      const uri = doc.path.length ? frameUri(doc.path, doc.url || 'about:blank') : domUri((typeof event.url === 'string' && event.url) || 'about:blank');
      await writeResource(uri, date, 'text/html; charset=utf-8', Buffer.from(doc.html, 'utf8'), {
        id: recordId(captureId, `event:${seq}:${i}`, 'resource'),
        fields: [['WARC-Page-ID', typeof event.page === 'string' ? event.page : '']],
      });
      counts.snapshotDocs += 1;
    }
    counts.snapshots += 1;
    if (typeof event.page === 'string') {
      const was = pageTexts.get(event.page);
      // The top frame's text, then its frames', as the page showed them
      // together: read from each document as the snapshot holds it, within
      // the tokenizer's 5 MB, before its parts are put back as data: URLs.
      if (!was || was.t <= event.t) pageTexts.set(event.page, { t: event.t, text: built.docs.map((doc) => visibleText(doc.text)).filter(Boolean).join(' ').slice(0, TEXT_MAX).replace(/[\ud800-\udbff]$/, '') });
    }
  }

  /** A screenshot of a top frame, kept as its page's thumbnail when it is the page's first. */
  function noteScreenshot(event) {
    const image = event.detail?.image;
    const ref = isObject(image?._blob) ? image._blob : null;
    if (!ref || !/^sha256:[0-9a-f]{64}$/.test(String(ref.digest)) || !Number.isSafeInteger(ref.bytes) || typeof event.page !== 'string' || !dateOf(event)) return;
    counts.screenshots += 1;
    const was = pageShots.get(event.page);
    if (!was || event.t < was.t) pageShots.set(event.page, { t: event.t, date: dateOf(event), digest: ref.digest, bytes: ref.bytes, type: baseType(image.mimeType) || 'image/webp' });
  }

  /**
   * Each page's own document, by the evidence the capture gives, as a Map
   * of page id to document; a page whose document is not written, or not
   * a GET's 200, has none, and is not listed, never at another of its
   * documents, as a frame's.
   *
   * - The document that started when the page did, filed under it: the
   *   extension starts a page with its document's request, as DevTools
   *   does, and when that is a redirect, as in a DevTools HAR, the
   *   documents of the page its Location leads to, hop by hop.
   * - In a capture without release 1.0.1's facts (no entry with a
   *   `_loaderId`), as one of 1.0.0, which started a page when its
   *   document was committed, titled it with the frame's URL and filed the
   *   document under the page before it, or under none: the document at
   *   the URL the page is titled with, in its tab, under the page itself,
   *   else the latest that started before it, that no other page has.
   */
  function pageDocuments() {
    const chosen = new Map();
    const taken = new Set();
    const ordered = [...pages.values()].sort((a, b) => a.start - b.start);
    const under = new Map();
    for (const doc of documents.sort((a, b) => a.start - b.start || a.n - b.n)) {
      if (!doc.page) continue;
      const list = under.get(doc.page) ?? [];
      list.push(doc);
      under.set(doc.page, list);
    }
    for (const page of ordered) {
      const docs = under.get(page.id) ?? [];
      let doc = docs.find((d) => d.start === page.start);
      const seen = new Set();
      while (doc && !doc.ok && doc.location && !seen.has(doc.n)) {
        seen.add(doc.n);
        const from = doc;
        doc = docs.find((d) => d.start >= from.start && d.n !== from.n && d.url === from.location);
      }
      if (!doc?.ok) continue;
      chosen.set(page.id, doc);
      taken.add(doc.n);
    }
    if (loaderIds) return chosen;
    for (const page of ordered) {
      if (chosen.has(page.id) || page.baseline || !page.title) continue;
      const title = strip ? MASK.maskUrl(page.title) : page.title;
      if (!URL.canParse(title)) continue;
      const url = targetOf(title);
      const fits = documents.filter((d) => d.ok && !taken.has(d.n) && d.url === url && (page.tab === null || d.tab === null || d.tab === page.tab));
      const doc = fits.find((d) => d.page === page.id) ?? fits.findLast((d) => d.start <= page.start);
      if (!doc) continue;
      chosen.set(page.id, doc);
      taken.add(doc.n);
    }
    return chosen;
  }

  async function writeEvents(final = false) {
    if (!eventsBuffer.length || (!final && eventsBytes < 1_000_000)) return;
    if (!eventsFile) {
      eventsFile = { path: join(await ownDir(), 'events.jsonl'), handle: null, bytes: 0 };
      eventsFile.handle = await open(eventsFile.path, 'w', 0o600);
    }
    const bytes = Buffer.from(eventsBuffer.join(''), 'utf8');
    eventsBuffer = [];
    eventsBytes = 0;
    await eventsFile.handle.write(bytes);
    eventsFile.bytes += bytes.length;
  }

  return {
    page(page) {
      if (!isObject(page) || typeof page.id !== 'string') return;
      // A page sent again, as with its document's title once it was read, is the version that counts (docs/protocol.md).
      pages.set(page.id, { id: page.id, title: typeof page.title === 'string' ? page.title : null, start: Date.parse(page.startedDateTime), tab: page._tabId ?? null, baseline: page._baseline === true });
    },

    async entry(raw, n) {
      counts.entries += 1;
      if (!isObject(raw) || !isObject(raw.request) || typeof raw.request.url !== 'string') return skip(raw, n, { reason: 'invalid', detail: 'not an entry' });
      if (typeof raw._loaderId === 'string') loaderIds = true;
      if (isSegment(raw)) return await hold(raw, n);
      // A WebSocket of one entry, as release 1.0.0 and DevTools record one: a channel of one segment, under a key no request id is.
      if (isLoneSocket(raw)) return await hold({ ...raw, _segment: 0, _requestId: `\u0000entry ${n}` }, n);
      let entry = normaliseEntry(raw);
      if (strip) {
        const masked = remasked(entry);
        if (masked !== entry) counts.remasked += 1;
        entry = masked;
      }
      const verdict = verdictOf(entry);
      if (verdict) return skip(entry, n, verdict);
      await writePair(entry, n);
    },

    async event(raw) {
      if (!isObject(raw)) return;
      eventCount += 1;
      const kind = typeof raw.kind === 'string' ? raw.kind : '';
      // What the page showed, written whatever --events keeps of the events.
      if ((kind === 'snapshot' || kind === 'screenshot') && typeof raw.skipped !== 'string' && raw.top !== false) {
        if (kind === 'snapshot') await writeSnapshot(raw);
        else noteScreenshot(raw);
      }
      if (events === 'network' && !kept.has(kind)) {
        counts.eventsLeftOut += 1;
        counts.eventKindsLeftOut[kind] = (counts.eventKindsLeftOut[kind] ?? 0) + 1;
        return;
      }
      const event = strip && !maskedAtSource ? typedLeftOut(raw) : raw;
      if (event !== raw) counts.eventsMasked += 1;
      const line = `${JSON.stringify(event)}\n`;
      eventsBuffer.push(line);
      eventsBytes += line.length;
      counts.events += 1;
      await writeEvents();
    },

    async finish() {
      await writeChannels();
      skipped.sort((a, b) => a.n - b.n);

      // The pages: each top-level document loaded with GET whose 200 is written.
      const listed = [];
      for (const [id, doc] of pageDocuments()) {
        const page = pages.get(id);
        // A title is masked as a URL is, as the extension masks one: a page without one is titled with its URL.
        listed.push({ id, url: doc.url, ts: doc.date, title: (strip && page.title ? MASK.maskUrl(page.title) : page.title) || doc.url, n: doc.n });
      }
      listed.sort((a, b) => a.ts.localeCompare(b.ts) || a.n - b.n);
      // Each listed page's first screenshot, as its thumbnail.
      for (const page of listed) {
        const shot = pageShots.get(page.id);
        if (!shot) continue;
        const bytes = await blobOf(shot.digest, shot.bytes);
        if (!bytes) {
          counts.thumbnailsUnread += 1;
          continue;
        }
        await writeResource(thumbnailUri(page.url), shot.date, shot.type, Buffer.from(bytes), { id: recordId(captureId, `thumbnail:${page.id}`, 'resource'), fields: [['WARC-Page-ID', page.id]] });
        counts.thumbnails += 1;
      }
      files.push(await warc.end());

      // The index, sorted as bytes are.
      const sorted = cdx.map((line) => Buffer.from(`${line}\n`, 'utf8')).sort(Buffer.compare);
      if (sorted.length < PLAIN_INDEX_MAX) {
        files.push(await zip.add('indexes/index.cdx', Buffer.concat(sorted)));
      } else {
        const blocks = [];
        const idx = [`!meta 0 ${JSON.stringify({ format: 'cdxj-gzip-1.0', filename: 'index.cdx.gz' })}\n`];
        let offset = 0;
        for (let i = 0; i < sorted.length; i += INDEX_BLOCK) {
          const lines = sorted.slice(i, i + INDEX_BLOCK);
          const block = await gzip(Buffer.concat(lines), { level: 6 });
          const first = lines[0].toString('utf8');
          const prefix = first.slice(0, first.indexOf(' {'));
          idx.push(`${prefix} ${JSON.stringify({ offset, length: block.length, digest: `sha256:${sha256(block)}` })}\n`);
          blocks.push(block);
          offset += block.length;
        }
        files.push(await zip.add('indexes/index.cdx.gz', Buffer.concat(blocks)));
        files.push(await zip.add('indexes/index.idx', Buffer.from(idx.join(''), 'utf8')));
      }

      // A page's text, when a snapshot of it was written: what its latest showed.
      const texts = listed.map((page) => pageTexts.get(page.id)?.text ?? '');
      const pagesText = [
        JSON.stringify({ format: 'json-pages-1.0', id: 'pages', title: 'All Pages', hasText: texts.some(Boolean) }),
        ...listed.map(({ id, url, ts, title }, i) => JSON.stringify({ id, url, ts, title, ...(texts[i] ? { text: texts[i] } : {}) })),
      ].join('\n');
      files.push(await zip.add('pages/pages.jsonl', Buffer.from(`${pagesText}\n`, 'utf8')));

      const summary = {
        entries: counts.entries,
        pages: listed.length,
        responses: counts.responses,
        bodiless: counts.bodiless,
        revalidated: counts.revalidated,
        redirects: counts.redirects,
        ranges: counts.ranges,
        remasked: counts.remasked,
        truncated: counts.truncated,
        skipped: skipped.length,
        skippedBy: skipped.reduce((by, s) => ({ ...by, [s.reason]: (by[s.reason] ?? 0) + 1 }), {}),
        channels: { websocket: skipped.filter((s) => s.reason === 'websocket').length, eventsource: skipped.filter((s) => s.reason === 'eventsource').length },
        events: counts.events,
        eventsMasked: counts.eventsMasked,
        eventsLeftOut: counts.eventsLeftOut,
        eventKindsLeftOut: counts.eventKindsLeftOut,
        websockets: counts.channels,
        frames: counts.frames,
        snapshots: counts.snapshots,
        snapshotDocs: counts.snapshotDocs,
        snapshotsUnread: counts.snapshotsUnread,
        snapshotsLeftOut: counts.snapshotsLeftOut,
        screenshots: counts.screenshots,
        thumbnails: counts.thumbnails,
        thumbnailsUnread: counts.thumbnailsUnread,
        texts: texts.filter(Boolean).length,
        secrets,
        eventsMode: events,
      };

      const createdText = new Date(created).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const meta = { ...(isObject(capture) ? capture : {}), id: captureId };
      const exported = {
        software,
        created: createdText,
        secrets,
        events,
        written: {
          pages: summary.pages,
          responses: summary.responses + summary.bodiless,
          skipped: summary.skipped,
          events: summary.events,
          eventsLeftOut: summary.eventsLeftOut,
          websockets: summary.websockets,
          snapshots: summary.snapshots,
          thumbnails: summary.thumbnails,
        },
      };
      files.push(await zip.add('netcapture/capture.json', Buffer.from(`${JSON.stringify({ capture: meta, export: exported }, null, 2)}\n`, 'utf8')));

      // Files of no lines are left out: a reader of the package takes a .jsonl for a table, which an empty one is not.
      await writeEvents(true);
      if (eventsFile) {
        await eventsFile.handle.close();
        const handle = await open(eventsFile.path, 'r');
        try {
          const entry = zip.begin('netcapture/events.jsonl', { zip64: eventsFile.bytes >= U32 });
          const buffer = Buffer.alloc(1 << 20);
          for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            await entry.write(Buffer.from(buffer.subarray(0, bytesRead)));
          }
          files.push(await entry.end());
        } finally {
          await handle.close();
        }
      }
      if (skipped.length) files.push(await zip.add('netcapture/skipped.jsonl', Buffer.from(`${skipped.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8')));

      const first = listed[0];
      const title = typeof capture?.label === 'string' && capture.label ? capture.label : captureId;
      const description =
        secrets === 'strip' && events === 'network'
          ? 'Recorded by netcapture. Secret headers were removed, the credentials a person types masked in requests, and storage and log events left out; tokens a server issued, as session, refresh and CSRF tokens, may still be in requests, responses and URLs.'
          : 'Recorded by netcapture, exported with its secrets (--secrets keep) or its storage and log events (--events all): this file is a credential.';
      const datapackage = {
        profile: 'data-package',
        wacz_version: WACZ_VERSION,
        title,
        description,
        created: createdText,
        software,
        ...(first ? { mainPageUrl: first.url, mainPageDate: first.ts } : {}),
        netcapture: { captureId, project: typeof capture?.project === 'string' ? capture.project : null, policy: isObject(capture?.policy) ? capture.policy : null },
        resources: files.map((f) => ({ name: f.name.split('/').pop().toLowerCase(), path: f.name, hash: `sha256:${f.sha256}`, bytes: f.bytes })),
      };
      const packageBytes = Buffer.from(`${JSON.stringify(datapackage, null, 2)}\n`, 'utf8');
      await zip.add('datapackage.json', packageBytes);
      await zip.add('datapackage-digest.json', Buffer.from(`${JSON.stringify({ path: 'datapackage.json', hash: `sha256:${sha256(packageBytes)}` }, null, 2)}\n`, 'utf8'));
      const { bytes } = await zip.close();
      await spool?.handle.close();
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
      return { ...summary, bytes, files: files.map((f) => f.name) };
    },

    async abort() {
      for (const file of [eventsFile, spool]) {
        try {
          await file?.handle?.close();
        } catch {
          /* closed already */
        }
      }
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    },
  };
}
