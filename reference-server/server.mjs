#!/usr/bin/env node
// Reference implementation of the netcapture protocol: a single file, no
// dependencies, captures stored on the local filesystem.
//
//   node reference-server/server.mjs ./captures --port 8787
//   NETCAPTURE_SECRET=$(openssl rand -hex 24) node reference-server/server.mjs ~/captures
//
// Environment:
//   NETCAPTURE_SECRET           required, the shared secret
//   NETCAPTURE_DIR              capture directory, default ./captures (the
//                               first positional argument takes precedence)
//   PORT                        listen port, default 8787 (--port takes
//                               precedence)
//   NETCAPTURE_HOST             address to listen on, default every interface
//                               (--host takes precedence)
//   NETCAPTURE_MAX_CHUNK_BYTES  uncompressed chunk limit, default 64 MB
//   NETCAPTURE_FEATURES         the optional features to advertise, comma
//                               separated, or "none"; default policy and
//                               events, and blobs only when named
//
// A capture holds live session cookies, so it is a credential; running this
// server keeps captures on the machine that recorded them. The implementation
// is kept deliberately small (node:http, JSON files on disk, one shared secret)
// so it can be read alongside docs/protocol.md.
//
// It stores snapshots and serves their blobs, with the blobs feature, and has
// no snapshot viewer: GET /view-token and /view/<token>/... are the
// application's (lib/view.ts), no part of the protocol, and 404 here, and
// its handshake names no viewOrigin. `netcapture snapshot` reads a snapshot
// from it all the same, as a folder.

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, open, readFile, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { createGunzip, gunzip, gzip } from 'node:zlib';
import { pipeline as pipe } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs, promisify } from 'node:util';

const PROTOCOL_VERSION = 1;
const MAX_CHUNK_BYTES = Number(process.env.NETCAPTURE_MAX_CHUNK_BYTES) || 64_000_000;
/** The largest start `policy` stored, in bytes of its compact JSON in UTF-8. */
const MAX_POLICY_BYTES = 4096;

// --- optional features (docs/protocol.md, Features) ---------------------------
//
// A feature is a bundle of behaviour a client uses only when the handshake
// lists it. NETCAPTURE_FEATURES chooses which of its features this server
// lists: unset or blank, all of them but blobs; "none", none; otherwise the
// names given, and a name it does not implement is reported when it starts.
// A feature not listed is not used either: the server then behaves as one
// without it, which ignores a start's policy and a chunk's events, as it
// ignores any field it does not recognise, does not know the views events,
// event, blob and blobs, puts no blob back into a read, and answers the ops
// have and blob as ops it does not know.
//
// Blobs are listed only when named. Once a server has kept bodies as blobs, a
// release without the feature returns them without their content, so that
// it cannot be rolled back to one (docs/self-hosting.md, Upgrades): that is
// for its operator to choose, not for an upgrade.

const IMPLEMENTED_FEATURES = ['policy', 'events', 'blobs'];
/** Implemented, and listed only when NETCAPTURE_FEATURES names them. */
const NAMED_ONLY = ['blobs'];

function resolveFeatures(raw) {
  const names = String(raw ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.length) return { features: IMPLEMENTED_FEATURES.filter((name) => !NAMED_ONLY.includes(name)), ignored: [] };
  if (names.length === 1 && names[0].toLowerCase() === 'none') return { features: [], ignored: [] };
  return {
    features: IMPLEMENTED_FEATURES.filter((name) => names.includes(name)),
    ignored: [...new Set(names.filter((name) => !IMPLEMENTED_FEATURES.includes(name)))],
  };
}

const { features: FEATURES, ignored: IGNORED_FEATURES } = resolveFeatures(process.env.NETCAPTURE_FEATURES);
const EVENTS = FEATURES.includes('events');
const BLOBS = FEATURES.includes('blobs');

/**
 * A start's `policy` as it is stored: a plain object whose compact JSON is at
 * most MAX_POLICY_BYTES bytes in UTF-8, or undefined for anything else, which
 * is dropped without an error.
 */
function acceptPolicy(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_POLICY_BYTES ? value : undefined;
}

/**
 * The command line, or an end here: a flag this server does not have, or one
 * with no value, is not ignored. `--host` is what keeps a server to one
 * address, and a server that started anyway would listen on every interface,
 * or store captures where no one looks for them.
 */
function commandLine() {
  const usage = 'usage: node server.mjs [<directory>] [--port <port>] [--host <address>]';
  try {
    const { values, positionals } = parseArgs({ options: { port: { type: 'string' }, host: { type: 'string' } }, allowPositionals: true });
    if (values.port === '' || values.host === '') throw new Error(`--${values.port === '' ? 'port' : 'host'} needs a value`);
    return { ...values, directory: positionals[0] };
  } catch (err) {
    console.error(`${err.message}\n${usage}`);
    process.exit(2);
  }
}
const args = commandLine();
const ROOT = resolve(args.directory || process.env.NETCAPTURE_DIR || './captures');
const PORT = Number(args.port ?? (process.env.PORT || 8787));
/** The address to listen on: undefined, every interface, unless one is named. */
const HOST = (args.host ?? process.env.NETCAPTURE_HOST) || undefined;
const SECRET = process.env.NETCAPTURE_SECRET;

if (!SECRET) {
  console.error(
    'NETCAPTURE_SECRET is not set. The server does not start without a secret.\n' +
      'Generate one with:\n\n' +
      '  export NETCAPTURE_SECRET=$(openssl rand -hex 24)\n',
  );
  process.exit(1);
}

// --- storage: the same layout the main application uses ---------------------
//
//   <root>/captures/<project>/<id>/meta.json
//   <root>/captures/<project>/<id>/chunks/000001.json
//   <root>/captures/<project>/<id>/pages/000001.json
//   <root>/captures/<project>/<id>/events/000001.json   the events feature
//   <root>/captures/<project>/<id>/refs/000001/<hex>.json
//                                                       the blobs a chunk sent as
//                                                       seq 1 references, one file
//                                                       for each set (the blobs feature)
//
// Chunks are numbered, so re-POSTing seq 4 overwrites seq 4, its events
// included. That property is what makes a retry after a timeout safe. A
// seq's refs are the exception: they are added to, never overwritten (see
// the chunk op).
//
// Files are written as they are. The main application stores chunks and
// events gzipped while it offers blobs, in the same layout, and every read
// here takes a file in either form (see storedText()).

const CAPTURES = join(ROOT, 'captures');
const pad = (n) => String(n).padStart(6, '0');

/**
 * Names become path segments, so this character class also blocks traversal,
 * except for a name made only of dots, which it admits and which is refused
 * on its own: "." and ".." are segments a path resolves, out of the capture
 * the name was meant to pick. A delete with project ".." and id "captures"
 * removed every capture.
 */
const safeName = (raw, fallback = null) => {
  const value = String(raw ?? '').trim();
  if (!value) return fallback;
  return /^[A-Za-z0-9._-]{1,120}$/.test(value) && !/^\.+$/.test(value) ? value : null;
};

// Plain string order rather than localeCompare, which varies with the machine's
// locale. ?before= pages against this order, so every implementation has to
// produce the same one. Names are ASCII, so this is byte order.
const newestFirst = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

/**
 * Whether `path` resolves to the capture directory or below it. Every path
 * this server reads, lists, writes or removes is checked with it, behind the
 * names checked by safeName().
 */
const inside = (path) => {
  const full = resolve(path);
  return full === CAPTURES || full.startsWith(CAPTURES + sep);
};

/**
 * The directory of one capture, or null unless it is exactly that: two levels
 * below the capture directory, under the two names as given, which resolving
 * the path did not change.
 */
const dir = (project, id) => {
  if (!safeName(project) || !safeName(id)) return null;
  const path = resolve(CAPTURES, project, id);
  return path === `${CAPTURES}${sep}${project}${sep}${id}` ? path : null;
};

/**
 * Whether stored bytes are gzip: they begin with its magic number, 1f 8b,
 * which neither JSON nor UTF-8 text can begin with. This server stores its
 * files as they are, and the main application stores chunks and events
 * gzipped while it offers blobs; every read here takes either form, so that
 * it serves a directory either server wrote (docs/protocol.md, Storage
 * layout).
 */
const isGzip = (bytes) => bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
const gunzipped = promisify(gunzip);

/** The text of a stored file, gzipped or not. */
async function storedText(path) {
  const bytes = await readFile(path);
  return (isGzip(bytes) ? await gunzipped(bytes) : bytes).toString('utf8');
}

async function readJson(path, fallback = null) {
  if (!inside(path)) return fallback;
  try {
    return JSON.parse(await storedText(path));
  } catch {
    return fallback;
  }
}

/**
 * Flushes a directory's entries to disk, a rename into it among them. A
 * platform that cannot open a directory, as Windows cannot, or flush one, is
 * left to its own guarantees; any other failure throws.
 */
async function syncDirectory(path) {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return;
  }
  try {
    await handle.sync();
  } catch (err) {
    if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'EBADF'].includes(err.code)) throw err;
  } finally {
    await handle.close();
  }
}

/**
 * Writes `data` to `tmp`, flushes it to disk, renames it to `path`, and
 * flushes the directory of `path`. Rename is atomic within a filesystem, so
 * no reader finds `path` half written; the flushes make it durable, so that
 * after a crash or a power cut `path` holds all of `data` or what it held
 * before. Without them, a filesystem that writes data later than it renames,
 * as ext4 with delayed allocation does for a new name, and XFS, can be left
 * with the name and no bytes: a blob that dedupe then keeps for good, or a
 * refs file that lists nothing a sweep should keep.
 */
async function writeDurably(tmp, data, path) {
  try {
    const handle = await open(tmp, 'w');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await syncDirectory(dirname(path));
}

async function writeJson(path, value) {
  if (!inside(path)) throw new Error(`refusing to write outside ${CAPTURES}: ${path}`);
  await mkdir(dirname(path), { recursive: true });
  // Written to a temp file and renamed, durably (writeDurably), so a reader
  // tailing a live capture never sees a half-written chunk, nor does one
  // after a crash. The temp name is unique to this write: a resent chunk can
  // race the original whose acknowledgement was lost, and with a shared name
  // both would write into one file and publish it half-written. With a name
  // per write, each renames a complete file and the last one wins.
  await writeDurably(`${path}.${randomUUID()}.tmp`, JSON.stringify(value), path);
}

/**
 * Whether a file walk() found, by its path relative to the data directory, is
 * one a request can name: every segment below captures/ a valid name. 1.0.0
 * stored a capture under a project such as "..." as a directory like any
 * other, and listed it would show as a project that every route refuses, so
 * that nothing could open, filter or delete it.
 */
const nameable = (rel) => rel.split('/').slice(1).every((segment) => safeName(segment) === segment);

async function walk(path) {
  const found = [];
  if (!inside(path)) return found;
  const visit = async (current) => {
    let items;
    try {
      items = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const child = join(current, item.name);
      if (item.isDirectory()) await visit(child);
      else if (!item.name.endsWith('.tmp')) {
        const rel = child.slice(ROOT.length + 1).split(sep).join('/');
        if (!nameable(rel)) continue;
        const info = await stat(child).catch(() => null);
        if (info) found.push({ path: child, rel, size: info.size });
      }
    }
  };
  await visit(path);
  return found.sort((a, b) => a.rel.localeCompare(b.rel));
}

// --- blobs (the blobs feature) -----------------------------------------------
//
//   <root>/blobs/<project>/sha256/<hh>/<hex>   a blob: bytes stored once in a
//                                              project, under their SHA-256
//   <root>/blobs/<project>/tmp/<random>.tmp    a blob being written
//
// Blobs belong to a project, not to a capture, and live beside captures/,
// never below it, where every listing takes the third segment of a path for
// a capture id. The first two hex digits of the digest are a directory of
// their own, so that no directory holds every blob. A blob is checked against
// its length and digest before anything is written, then written whole under
// a temporary name and renamed to its address: no `have` ever finds bytes
// there that do not hash to it, which dedupe would otherwise make permanent.

const BLOBS_DIR = join(ROOT, 'blobs');
const DIGEST = /^sha256:([0-9a-f]{64})$/;
/** The most digests one `have` asks about. */
const MAX_HAVE_DIGESTS = 100;
const gzipped = promisify(gzip);

/**
 * The directory of one project's blobs, or null unless it is exactly that:
 * one level below blobs/, under the name as given, which resolving the path
 * did not change. As dir() holds a capture's paths to captures/.
 */
const blobsOf = (project) => {
  if (!safeName(project)) return null;
  const path = resolve(BLOBS_DIR, project);
  return path === `${BLOBS_DIR}${sep}${project}` ? path : null;
};

/** Where a project's blob lives, or null for a name or a digest that is not one. */
function blobPath(project, digest) {
  const own = blobsOf(project);
  const hex = DIGEST.exec(String(digest))?.[1];
  return own && hex ? join(own, 'sha256', hex.slice(0, 2), hex) : null;
}

/**
 * A `blob` op's payload, decoded and checked, as { bytes, text }, or as
 * { error } for a 400. The bytes are the UTF-8 encoding of `text`, or `data`
 * decoded from base64, padded as RFC 4648 writes it; exactly one of the two
 * is sent, and they must be `bytes` long and hash to `digest`. A text that is
 * not well-formed Unicode has no UTF-8 encoding to hash.
 */
function blobUpload({ digest, bytes: length, ...payload }) {
  if (typeof digest !== 'string' || !DIGEST.test(digest)) return { error: 'digest must be sha256: and 64 lowercase hex digits' };
  if (!Number.isSafeInteger(length) || length < 0) return { error: 'bytes must be an integer of 0 or more' };
  const hasText = Object.hasOwn(payload, 'text');
  if (hasText === Object.hasOwn(payload, 'data')) return { error: 'a blob carries text or data, not both and not neither' };
  let bytes;
  if (hasText) {
    if (typeof payload.text !== 'string') return { error: 'text must be a string' };
    if (!payload.text.isWellFormed()) return { error: 'text is not well-formed Unicode' };
    bytes = Buffer.from(payload.text, 'utf8');
  } else {
    // Buffer reads base64 leniently; what does not encode back to itself is not base64.
    bytes = typeof payload.data === 'string' ? Buffer.from(payload.data, 'base64') : null;
    if (!bytes || bytes.toString('base64') !== payload.data) return { error: 'data must be base64' };
  }
  if (bytes.length !== length) return { error: `the payload is ${bytes.length} bytes, not ${length}` };
  if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) return { error: 'the payload does not hash to its digest' };
  return { bytes, text: hasText };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The digest an object refers to, when it is a reference (docs/protocol.md,
 * References), or null: a `_blob` that is an object with a digest and a
 * length of 0 or more, and no `text` at all, not even "" or null. An object
 * that has a text holds its body itself, whatever its `_blob` says.
 */
function referenceDigest(holder) {
  if (!isObject(holder) || Object.hasOwn(holder, 'text')) return null;
  const blob = holder._blob;
  return isObject(blob) && typeof blob.digest === 'string' && DIGEST.test(blob.digest) && Number.isSafeInteger(blob.bytes) && blob.bytes >= 0
    ? blob.digest
    : null;
}

/**
 * The distinct digests a chunk references, sorted, from exactly these
 * places: an entry's response.content and request.postData, and any object
 * under an event's detail, detail included. A `_blob` anywhere else, or a
 * malformed one, is stored as sent and counted nowhere; a reference to a
 * blob this server does not have is one all the same. A detail is walked
 * with a stack of its own, so that a deeply nested one cannot overflow the
 * call stack.
 */
function chunkReferences(entries, events) {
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
  return [...digests].sort();
}

/** The digest of no bytes: the one blob that is stored as no bytes. */
const EMPTY_DIGEST = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * Whether a project has a blob, from the file at its address. A file of no
 * bytes is one only at the empty blob's address: any other blob has bytes,
 * and so has the gzip of any. One with none was left by a crash on a
 * filesystem that did not keep the flush writeBlob() makes, and is missing
 * until it is uploaded again.
 */
async function hasBlob(project, digest) {
  try {
    const info = await stat(blobPath(project, digest));
    return info.isFile() && (info.size > 0 || digest === EMPTY_DIGEST);
  } catch (err) {
    // Not there, or its shard not made yet; anything else is not an answer.
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
    throw err;
  }
}

/**
 * How old a file under a project's blobs/<project>/tmp/ must be to be what a
 * write that never finished left, as one the process was killed during: a
 * write in progress is seconds old.
 */
const LEFTOVER_MS = 60 * 60 * 1000;
/** The projects whose leftovers under tmp/ this process has removed. */
const tidied = new Set();

/**
 * Removes what writes that never finished left under a project's tmp/: its
 * files older than LEFTOVER_MS. Once per project for the life of the
 * process, at its first blob write there, which a process killed and
 * started again makes before long. Nothing else would ever remove them.
 */
async function removeLeftovers(project) {
  if (tidied.has(project)) return;
  tidied.add(project);
  const tmp = join(blobsOf(project), 'tmp');
  let names;
  try {
    names = await readdir(tmp);
  } catch {
    return; // no tmp/ yet
  }
  const before = Date.now() - LEFTOVER_MS;
  for (const name of names) {
    const path = join(tmp, name);
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && info.mtimeMs < before) await rm(path, { force: true });
  }
}

/**
 * Stores checked bytes at their address in a project. They are stored as
 * they are, except bytes that begin as gzip does, such as a body that is a
 * gzip file: a read takes stored bytes that begin so for the gzip of what
 * was stored (see storedText()), so those are stored gzipped, and read back
 * as they came.
 */
async function writeBlob(project, digest, bytes) {
  const path = blobPath(project, digest);
  const own = blobsOf(project);
  if (!path || !own) throw new Error(`refusing a blob path outside ${BLOBS_DIR}`);
  const data = isGzip(bytes) ? await gzipped(bytes) : bytes;
  await removeLeftovers(project).catch((err) => console.warn(`could not remove what writes left under tmp/ of ${project}: ${err}`));
  // Named .tmp, as every temporary file is, which every walk of the tree skips.
  const tmp = join(own, 'tmp', `${randomUUID()}.tmp`);
  // A blob is at its address whole or not at all, after a crash too, and two
  // uploads of one digest each rename a whole file. A sweep removes the
  // directories it leaves empty (removeEmptied()), which can be while this
  // makes them or writes in them: mkdir() itself then fails, with ENOENT, or
  // on macOS ENOTDIR, as the open or the rename does, and the directories
  // are made and the write made again.
  for (let attempt = 1; ; attempt++) {
    try {
      await mkdir(dirname(path), { recursive: true });
      await mkdir(dirname(tmp), { recursive: true });
      await writeDurably(tmp, data, path);
      return;
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes(err.code) || attempt === 3) throw err;
    }
  }
}

// --- reading blobs back (the blobs feature) ----------------------------------
//
// The reads that predate the feature give bodies whole: the HAR download and
// view=entry put the content of the blob an entry's response.content or
// request.postData refers to back in place, as its `text`, so that a client
// of release 1.0 reads every body; view=entry&blobs=refs and the chunk views
// give the entry as stored. view=blob serves a blob's bytes, and
// view=search&blobs=on searches text blobs too. The references under an
// event's detail are never put back: a reader of events reads them with
// view=blob.

/** The most blobs one view=search&blobs=on reads. */
const MAX_BLOB_SEARCHES = 200;
/**
 * The most bytes of blobs one view=search&blobs=on reads, by the `bytes`
 * their references give: 50 MB, which bounds a search's time. A blob is read
 * no further than its reference says, so a reference that says less than
 * its blob holds cannot take a search past it.
 */
const MAX_BLOB_SEARCH_BYTES = 50_000_000;

/**
 * A project's blob as a stream of the bytes uploaded, unpacked from the gzip
 * it is stored in when its file begins as gzip does (see writeBlob()), or
 * null when the project has no blob at that digest: no file, or a file of no
 * bytes where a blob that has some belongs, as hasBlob() reads it. The
 * caller reads the stream, or destroys it, which closes the file.
 */
async function openBlob(project, digest) {
  const path = blobPath(project, digest);
  if (!path) return null;
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return null;
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || (info.size === 0 && digest !== EMPTY_DIGEST)) {
      await handle.close();
      return null;
    }
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    const source = handle.createReadStream({ start: 0 });
    if (!isGzip(head.subarray(0, bytesRead))) return source;
    // A failure of either ends the other, and the reader sees it.
    const out = createGunzip();
    pipe(source, out, () => {});
    return out;
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/** Whether a body's blob holds bytes its text gives in base64: a response's content says so by `encoding`, a request's postData by `_encoding`. */
const isBase64 = (holder) => holder.encoding === 'base64' || holder._encoding === 'base64';

/**
 * The references of an entry that reads put back, request.postData first,
 * as { at, member, holder, digest, bytes, base64 }: references
 * (referenceDigest()) in the two places a body is, and nowhere else.
 */
function entryReferences(entry) {
  const found = [];
  if (!isObject(entry)) return found;
  for (const [at, member] of [['request', 'postData'], ['response', 'content']]) {
    const holder = isObject(entry[at]) ? entry[at][member] : undefined;
    const digest = referenceDigest(holder);
    if (digest) found.push({ at, member, holder, digest, bytes: holder._blob.bytes, base64: isBase64(holder) });
  }
  return found;
}

/**
 * A blob's bytes as the inside of a JSON string, piece by piece, as they are
 * read: their base64, in pieces of whole groups of 3 bytes, or their UTF-8
 * decoded, a character cut across two pieces kept for the next, each piece
 * escaped as JSON escapes the whole string. A byte order mark is kept, as
 * part of the text; bytes that are not UTF-8 read as U+FFFD.
 */
async function* blobText(source, base64) {
  if (base64) {
    let carry = Buffer.alloc(0);
    for await (const piece of source) {
      const bytes = carry.length ? Buffer.concat([carry, piece]) : piece;
      const whole = bytes.length - (bytes.length % 3);
      if (whole) yield bytes.subarray(0, whole).toString('base64');
      carry = Buffer.from(bytes.subarray(whole));
    }
    if (carry.length) yield carry.toString('base64');
    return;
  }
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  for await (const piece of source) {
    const text = decoder.decode(piece, { stream: true });
    if (text) yield JSON.stringify(text).slice(1, -1);
  }
  const rest = decoder.decode();
  if (rest) yield JSON.stringify(rest).slice(1, -1);
}

/**
 * An entry as JSON, piece by piece, with the content of each blob it refers
 * to put back as the reference's `text`, streamed from the blob, so that a
 * body of any size is never held whole. The reference keeps its `_blob`; one
 * to a blob the project lacks gains `_blobMissing: true` instead. The entry
 * is written with a marker in each text's place, which no entry can hold,
 * and the blob's text is written where the marker is.
 */
async function* rehydrated(entry, project) {
  const refs = entryReferences(entry);
  if (!refs.length) {
    yield JSON.stringify(entry);
    return;
  }
  const sources = [];
  try {
    for (const ref of refs) sources.push(await openBlob(project, ref.digest));
    let json;
    let markers;
    do {
      const base = `netcapture-blob-${randomUUID()}`;
      markers = refs.map((_, i) => (sources[i] ? `"${base}-${i}"` : null));
      // A copy, member by member, with spread: a member named __proto__ stays one.
      let copy = entry;
      refs.forEach(({ at, member, holder }, i) => {
        const filled = sources[i] ? { ...holder, text: markers[i].slice(1, -1) } : { ...holder, _blobMissing: true };
        copy = { ...copy, [at]: { ...copy[at], [member]: filled } };
      });
      json = JSON.stringify(copy);
      // Again, in the unlikely event that the entry held a marker already.
    } while (markers.some((marker) => marker && json.indexOf(marker) !== json.lastIndexOf(marker)));
    const order = refs.map((_, i) => i).filter((i) => markers[i]).sort((a, b) => json.indexOf(markers[a]) - json.indexOf(markers[b]));
    let from = 0;
    for (const i of order) {
      const at = json.indexOf(markers[i]);
      yield `${json.slice(from, at)}"`;
      yield* blobText(sources[i], refs[i].base64);
      yield '"';
      from = at + markers[i].length;
    }
    yield json.slice(from);
  } finally {
    for (const source of sources) source?.destroy();
  }
}

/**
 * Whether a blob's text holds `needle`, already in lower case, whatever the
 * case of the text: read piece by piece, the end of each piece, as long as
 * the needle less one character, kept to be searched with the next, so that
 * a needle cut across two pieces is found. Null for a blob the project
 * lacks, and for one that holds more than `most` bytes, which is read no
 * further once it has.
 */
async function blobHas(project, digest, needle, most = Infinity) {
  const source = await openBlob(project, digest);
  if (!source) return null;
  let length = 0;
  try {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const keep = needle.length - 1;
    let carry = '';
    const has = (text) => {
      if (text.toLowerCase().includes(needle)) return true;
      carry = keep ? text.slice(-keep) : '';
      // Not half a character either.
      if (/^[\udc00-\udfff]/.test(carry)) carry = text.slice(-keep - 1);
      return false;
    };
    for await (const piece of source) {
      length += piece.length;
      if (length > most) return null;
      if (has(carry + decoder.decode(piece, { stream: true }))) return true;
    }
    return has(carry + decoder.decode());
  } finally {
    source.destroy();
  }
}

/**
 * The headers of view=blob: bytes of no type, which a browser saves rather
 * than shows, and runs nothing of in a sandbox with nothing allowed; and the
 * digest, as Repr-Digest gives one, so that a client can check what it was
 * sent. Never cached, as no response of the API is (API_HEADERS): the
 * secret is a header, and a browser's cache keys a response on its URL, so
 * a blob it kept would be given to a request without the secret.
 */
const blobHeaders = (hex) => ({
  'content-type': 'application/octet-stream',
  'content-disposition': `attachment; filename="${hex}"`,
  'content-security-policy': "sandbox; default-src 'none'",
  'repr-digest': `sha-256=:${Buffer.from(hex, 'hex').toString('base64')}:`,
});

// --- reports and sweeps (the blobs feature) ----------------------------------
//
// A project can hold more than one request can read, and every request here
// does a bounded amount of work, so neither a report nor a sweep reads a
// project whole. GET /api/captures?view=blobs&project=<p> is a walk of
// bounded pages, the project's blobs and then the digests the refs files of
// its captures list, and it is the client that joins them; without a project,
// it walks every project that has blobs, a project whose captures are all
// deleted included. A sweep is a series of requests that a client drives:
// DELETE with view=blobs begins one, and DELETE with a `sweep` id removes
// the blobs the body names. Deleting a capture never starts one. It is the
// client that says which blobs no capture refers to, and what a server can
// hold it to is having made the walk: a walk of a sweep runs from its first
// page, as each cursor names the sweep, and its last page says `walked`, which
// each removal sends back. That is a value only a server with the secret can
// make, so it costs no storage, and a removal with no walk behind it removes
// nothing.
//
// A chunk stored behind the walk's cursor, which refers to a blob the client
// is about to name, is seen by no walk. So a sweep begins by storing a mark,
// blobs/<project>/sweep.json, and every op that can add a reference or lead to
// one removes it, a chunk with references, a blob and a have: when it begins,
// so that a write in progress when a sweep checks has removed it already, and
// a chunk's refs, or a blob, once they are stored, before the chunk is, so that
// a sweep that began while the op was under way loses its mark too. Before it
// removes anything, a removal reads the mark. The mark still there, and this
// sweep's, says that no such op has reached either point since the sweep
// began, so the walk, which came after the mark, saw every refs file there is:
// refs are written once, and before their chunk. An op under way when the mark
// was stored has made its first removal already, and what it stores can land
// behind the walk: its second removal stops the sweep only if it comes before
// the last check, so this process counts the ops under way, and a removal with
// one under way is refused too.
// The check is one read, however large the project is, and a removal takes at
// most SWEEP_BATCH blobs, so that a write goes unseen for one batch of
// removals at most. A second sweep's mark replaces the first's, and that
// sweep stops, as for a write. A client that stops part-way leaves a mark
// that the next write removes. What no check sees is an op that begins after
// the last check: a chunk sent then, which refers to a blob the project no
// longer has, is marked `_blobMissing` in its reads, never given other bytes.

/** What a sweep that found its project written answers in retryAfter, in seconds: such a project is usually being recorded. */
const WRITTEN_RETRY_AFTER = 600;
/** The most blobs one removal takes. Each removal checks before it removes, so a write while blobs are removed goes unseen for one batch at most. */
const SWEEP_BATCH = 1000;

/** A sweep's id, as beginSweep() makes one. */
const SWEEP_ID = /^[0-9a-f]{32}$/;

/** The file of a project's sweep mark. */
const sweepMark = (project) => join(blobsOf(project), 'sweep.json');

/** Removes a project's sweep mark, if it has one: every op that can add a reference does. */
const clearSweep = (project) => rm(sweepMark(project), { force: true });

/** Begins a sweep of a project: stores its mark, in place of any other's, and returns its id. */
async function beginSweep(project) {
  const sweep = randomUUID().replaceAll('-', '');
  await mkdir(blobsOf(project), { recursive: true });
  await writeDurably(`${sweepMark(project)}.${randomUUID()}.tmp`, JSON.stringify({ sweep }), sweepMark(project));
  return sweep;
}

/** Whether a sweep's mark is still there: nothing has been written to the project since it began. */
async function sweepIntact(project, sweep) {
  try {
    return JSON.parse(await readFile(sweepMark(project), 'utf8')).sweep === sweep;
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return false;
    throw err;
  }
}

/** The upload ops under way, by project. */
const opsUnderWay = new Map();

/** Counts an upload op of `project` as under way, until the function this returns is called. */
function operationBegins(project) {
  opsUnderWay.set(project, (opsUnderWay.get(project) ?? 0) + 1);
  return () => {
    const left = opsUnderWay.get(project) - 1;
    if (left) opsUnderWay.set(project, left);
    else opsUnderWay.delete(project);
  };
}

/** What the last page of a sweep's walk says, and a removal of the sweep sends back: that the whole walk was made, as only a server can say. */
const walkProof = (project, sweep) => createHmac('sha256', SECRET).update(`netcapture-sweep-walked\n${project}\n${sweep}`).digest('hex');

/** A removal's body: the blobs to remove, and whether it is the sweep's last, or null for anything else. */
function sweepBody(value) {
  const digests = Array.isArray(value?.digests) ? value.digests : null;
  if (!digests || digests.length > SWEEP_BATCH || !digests.every((digest) => typeof digest === 'string' && DIGEST.test(digest))) return null;
  return { digests, last: value.last === true, walked: value.walked };
}

/**
 * The digests a refs file lists, or null when it is gone, as when its
 * capture was deleted since it was listed. Anything but a JSON list of
 * digests throws: a refs file read as listing nothing would let a sweep
 * remove the blobs its chunk refers to.
 */
async function readRefs(key) {
  const path = join(ROOT, ...key.split('/'));
  if (!inside(path)) throw new Error(`refusing to read outside ${CAPTURES}: ${key}`);
  let text;
  try {
    text = await storedText(path);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const digests = JSON.parse(text);
  if (!Array.isArray(digests) || !digests.every((digest) => typeof digest === 'string' && DIGEST.test(digest))) {
    throw new Error(`${key} does not hold a list of digests`);
  }
  return digests;
}

/** How many blobs one page of view=blobs lists at most. */
const BLOBS_PAGE = 1000;
/**
 * How many refs files one page of view=blobs reads at most, and how many
 * bytes of them, or one larger: what keeps a page well within 20 seconds
 * however large the project is.
 */
const REFS_PAGE = 200;
const REFS_PAGE_BYTES = 2_000_000;
/**
 * How many directories one page of a walk reads at most: it stops there and
 * goes on from that directory in the next. Directories with nothing to give,
 * as the captures of a project that keep no refs, would otherwise let a
 * page's work grow with the project.
 */
const WALK_DIRS = 1000;

/** What the names on each level of a walk must be. A blob's: sha256/<hh>/<hex>. A refs file's below its project: <id>/refs/<seq>/<hex>.json. */
const BLOB_LEVELS = [(name) => name === 'sha256', (name) => /^[0-9a-f]{2}$/.test(name), (name) => /^[0-9a-f]{64}$/.test(name)];
const REFS_LEVELS = [(name) => safeName(name) !== null, (name) => name === 'refs', (name) => /^\d{6,}$/.test(name), (name) => /^[0-9a-f]{64}\.json$/.test(name)];

/**
 * The paths of the files below `dir`, each a list of the names that lead to
 * it, one for each of `levels`, in order by those names, from just after the
 * path `after`, or from the start of the directory a shorter `after` names.
 * Only the directories on the way are read, so a page of a walk costs what
 * it reads and not what comes before it, and where one page ended is all the
 * next needs. A directory that is not there is empty; any other failure
 * throws: a file left out of a walk would let a sweep free what it lists.
 * When `budget.dirs` runs out, the walk ends, with the directory it did not
 * read in `budget.stopped`.
 */
async function* walkInOrder(dir, levels, after, budget, path = []) {
  if (budget.dirs <= 0) {
    budget.stopped = path;
    return;
  }
  budget.dirs -= 1;
  let names;
  try {
    names = (await readdir(dir)).sort();
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
    throw err;
  }
  const [level, ...below] = levels;
  const [from, ...within] = after;
  for (const name of names) {
    if (!level(name) || (from !== undefined && name < from)) continue;
    if (!below.length) {
      if (name !== from) yield [...path, name];
      continue;
    }
    yield* walkInOrder(join(dir, name), below, name === from ? within : [], budget, [...path, name]);
    if (budget.stopped) return;
  }
}

/** A file's stat, or null when it is gone since its directory was read. */
const statOf = (path) =>
  stat(path).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

/** A cursor for a client to send back as it was sent, which names the project it belongs to, and the sweep whose walk it is. */
const cursorFor = (project, walk, at, sweep = null) => Buffer.from(JSON.stringify({ project, ...(sweep ? { sweep } : {}), walk, at })).toString('base64url');

/** Where a `cursor` parameter says a walk of `project` is, the start when there is none, or null for one this view, of this sweep or of none, did not give. */
function cursorOf(raw, project, sweep = null) {
  if (raw === null) return { walk: 'blobs', at: [] };
  let value;
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const known = value?.project === project && (value?.sweep ?? null) === sweep && (value?.walk === 'blobs' || (value?.walk === 'refs' && project !== null));
  return known && Array.isArray(value.at) && value.at.every((name) => typeof name === 'string') ? { walk: value.walk, at: value.at } : null;
}

/** A `limit` parameter: the most blobs, or refs files, a page may hold; none means as many as it holds, and anything but an integer of 1 or more is null, for a 400. */
function limitOf(raw) {
  if (raw === null) return Infinity;
  return /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : null;
}

/** One page of blobs, a project's or with project null every project's: { blobs: [{ project, digest, size, written }], next }. */
async function blobPage(project, after, limit) {
  const top = project === null ? BLOBS_DIR : blobsOf(project);
  const levels = project === null ? [(name) => blobsOf(name) !== null, ...BLOB_LEVELS] : BLOB_LEVELS;
  const budget = { dirs: WALK_DIRS };
  const blobs = [];
  let last = after;
  for await (const path of walkInOrder(top, levels, after, budget)) {
    const name = project ?? path[0];
    const digest = `sha256:${path.at(-1)}`;
    if (blobs.length === limit) return { blobs, next: last };
    const info = await statOf(join(top, ...path));
    if (!info) continue;
    blobs.push({ project: name, digest, size: info.size, written: info.mtimeMs });
    last = path;
  }
  return { blobs, next: budget.stopped ?? null };
}

/** One page of the refs files of a project, as paths below its directory: { paths, next }. */
async function refsPage(project, after, limit) {
  const top = join(CAPTURES, project);
  const budget = { dirs: WALK_DIRS };
  const paths = [];
  let bytes = 0;
  let last = after;
  for await (const path of walkInOrder(top, REFS_LEVELS, after, budget)) {
    const info = await statOf(join(top, ...path));
    if (!info) continue;
    if (paths.length && (paths.length === limit || bytes + info.size > REFS_PAGE_BYTES)) return { paths, next: last };
    paths.push(path);
    bytes += info.size;
    last = path;
  }
  return { paths, next: budget.stopped ?? null };
}

/**
 * One page of a walk of a project's blobs and the references its captures
 * keep, the blobs first, so that a refs file written while the blobs are
 * walked is walked itself. Bounded by BLOBS_PAGE and REFS_PAGE, whatever the
 * project holds. Removes nothing.
 */
async function blobsView(project, walk, limit, sweep = null) {
  if (walk.walk === 'blobs') {
    const { blobs, next } = await blobPage(project, walk.at, Math.min(limit, BLOBS_PAGE));
    const now = Date.now();
    return {
      project,
      blobs: blobs.map((blob) => ({ digest: blob.digest, bytes: blob.size, age: Math.max(0, Math.floor((now - blob.written) / 1000)) })),
      refs: [],
      // Past the last page of the blobs: the first of the references.
      cursor: next === null ? cursorFor(project, 'refs', [], sweep) : cursorFor(project, 'blobs', next, sweep),
    };
  }
  const { paths, next } = await refsPage(project, walk.at, Math.min(limit, REFS_PAGE));
  const refs = new Set();
  for (let i = 0; i < paths.length; i += 8) {
    const read = await Promise.all(paths.slice(i, i + 8).map((path) => readRefs(['captures', project, ...path].join('/'))));
    // A refs file gone when it is read belonged to a capture deleted since it was listed, whose references no longer count.
    for (const digests of read) for (const digest of digests ?? []) refs.add(digest);
  }
  const end = sweep === null ? {} : { walked: walkProof(project, sweep) };
  return { project, blobs: [], refs: [...refs], ...(next === null ? end : { cursor: cursorFor(project, 'refs', next, sweep) }) };
}

/** One page of every project's blobs, as what it found of each, in order by name: a client adds up a project's rows, which can span pages. */
async function blobTotalsView(walk, limit) {
  const { blobs, next } = await blobPage(null, walk.at, Math.min(limit, BLOBS_PAGE));
  const rows = new Map();
  for (const blob of blobs) {
    let row = rows.get(blob.project);
    if (!row) rows.set(blob.project, (row = { project: blob.project, blobs: 0, bytes: 0 }));
    row.blobs += 1;
    row.bytes += blob.size;
  }
  return { projects: [...rows.values()], ...(next === null ? {} : { cursor: cursorFor(null, 'blobs', next) }) };
}

/**
 * Removes the directories of a project's blobs that removing `digests` left
 * empty: their shards, then sha256/, tmp/ and the project's own, each only
 * when it is empty, so that a project swept of every blob, as a conformance
 * run's project of its own is, leaves no directory behind. An upload that
 * finds a directory gone while it makes it or writes in it makes it again
 * (writeBlob()). One that cannot be removed for another reason is left, with
 * a warning: its blobs are removed by then.
 */
async function removeEmptied(project, digests) {
  const own = blobsOf(project);
  const shards = [...new Set(digests.map((digest) => dirname(blobPath(project, digest))))];
  for (const dir of [...shards, join(own, 'sha256'), join(own, 'tmp'), own]) {
    try {
      await rmdir(dir);
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) console.warn(`could not remove an empty blob directory ${dir}: ${err}`);
    }
  }
}

/**
 * One removal of a sweep: the blobs of `digests` that the project has, or
 * null, with nothing removed, when the sweep's mark is gone or an upload op
 * of the project is under way. The check comes immediately before the
 * removal. The last removal then takes the mark away, so that a failure
 * before that leaves a request a client can send again, and the directories
 * of a project with no blob left go with it.
 */
async function removeSwept(project, sweep, digests, last) {
  if (!(await sweepIntact(project, sweep)) || opsUnderWay.has(project)) return null;
  const removed = [];
  for (const digest of digests) {
    try {
      await rm(blobPath(project, digest));
      removed.push(digest);
    } catch (err) {
      // Removed already, by another sweep.
      if (err.code !== 'ENOENT') throw err;
    }
  }
  if (last) await clearSweep(project);
  await removeEmptied(project, digests);
  return removed;
}

// --- the four routes --------------------------------------------------------

/**
 * On every response of the API, errors and the download included
 * (docs/protocol.md, Headers): the protocol's version, never cached, and
 * nosniff, so that a browser reads a body only as the type it says.
 */
const API_HEADERS = {
  'cache-control': 'no-store',
  'x-netcapture-protocol': String(PROTOCOL_VERSION),
  'x-content-type-options': 'nosniff',
};

const json = (res, status, body, extra = {}) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...API_HEADERS, ...extra });
  res.end(text);
};

function authorized(req) {
  // Header only. A secret in the query string would be written to access logs.
  const supplied = req.headers['x-netcapture-secret'] || '';
  // Hash both sides so neither the length nor the content of the secret is
  // observable in how long the comparison takes.
  const a = createHash('sha256').update(String(supplied), 'utf8').digest();
  const b = createHash('sha256').update(SECRET, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** Body in, JSON out, refusing anything past the advertised limit. */
async function readPayload(req) {
  const gzipped = req.headers['x-netcapture-encoding'] === 'gzip';
  const chunks = [];
  let bytes = 0;
  const sink = async function* (source) {
    for await (const piece of source) {
      bytes += piece.length;
      // Checked after decompression: maxChunkBytes is the uncompressed size a
      // client measures its batch against, and a gzip bomb stops here rather
      // than in memory.
      if (bytes > MAX_CHUNK_BYTES) throw Object.assign(new Error('too big'), { tooBig: true });
      chunks.push(piece);
    }
  };
  if (gzipped) await pipeline(req, createGunzip(), sink);
  else await pipeline(req, sink);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function ingest(req, res, url) {
  if (req.method === 'GET') {
    // The capabilities handshake, unauthenticated by design: it reveals nothing
    // about what has been recorded, and a client that could not reach it before
    // authenticating would be unable to tell a wrong secret from a server that
    // does not speak netcapture.
    return json(res, 200, {
      protocol: PROTOCOL_VERSION,
      server: 'netcapture-reference',
      storage: `filesystem (${ROOT})`,
      maxChunkBytes: MAX_CHUNK_BYTES,
      encodings: ['gzip', 'identity'],
      views: ['index', 'entry', 'search', 'projects', 'chunks', 'chunk', ...(EVENTS ? ['events', 'event'] : []), ...(BLOBS ? ['blob', 'blobs'] : [])],
      features: FEATURES,
      ui: '/captures',
    });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

  let payload;
  try {
    payload = await readPayload(req);
  } catch (err) {
    if (err?.tooBig) {
      // The rest of the body is still unread on the connection, which would
      // hold the client's next request on it until the keep-alive timeout
      // closed it, so it is closed now.
      return json(res, 413, { error: 'chunk too large', maxChunkBytes: MAX_CHUNK_BYTES }, { connection: 'close' });
    }
    return json(res, 400, { error: `unreadable body: ${String(err.message || err)}` });
  }

  const id = safeName(payload.captureId);
  const project = safeName(payload.project, 'default');
  if (!id) return json(res, 400, { error: 'bad captureId' });
  if (!project) return json(res, 400, { error: 'bad project' });
  const capture = dir(project, id);
  if (!capture) return json(res, 400, { error: 'bad captureId' });

  // A removal of a sweep of the project waits for it (see Reports and sweeps).
  const ended = operationBegins(project);
  try {
    return await ingestOp(res, payload, project, id, capture);
  } finally {
    ended();
  }
}

/** One upload op of a project, its request read and its names checked. */
async function ingestOp(res, payload, project, id, capture) {
  if (payload.op === 'start') {
    // The listed fields are stored, and no others: an unrecognised field is
    // ignored. The policy is one only while the feature is advertised.
    const policy = FEATURES.includes('policy') ? acceptPolicy(payload.policy) : undefined;
    const meta = {
      id,
      project,
      label: String(payload.label ?? ''),
      startedAt: String(payload.startedAt ?? new Date().toISOString()),
      userAgent: String(payload.userAgent ?? ''),
      scope: String(payload.scope ?? ''),
      bodies: String(payload.bodies ?? ''),
      redacted: Boolean(payload.redacted),
      ...(policy ? { policy } : {}),
      status: 'recording',
    };
    await writeJson(join(capture, 'meta.json'), meta);
    return json(res, 200, { ok: true, capture: meta });
  }

  if (payload.op === 'chunk') {
    const seq = Number(payload.seq);
    if (!Number.isInteger(seq) || seq < 1) return json(res, 400, { error: 'bad seq' });
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    const pages = Array.isArray(payload.pages) ? payload.pages : [];
    // The events feature: the seq's events, stored as sent, replace what it
    // had. An absent field, an empty list or anything that is not a list
    // means none, and removes what the seq had, as a chunk sent again
    // replaces its entries. The reply counts what was stored: a client that
    // sent events and finds no count in the reply learns that this server
    // did not keep them. Without the feature, events are a field this
    // server does not recognise.
    const events = EVENTS ? (Array.isArray(payload.events) ? payload.events : []) : null;
    // The blobs feature: the blobs the chunk's entries and events reference,
    // kept by seq in refs/ for the sweep that frees the blobs no capture
    // references, and counted in the reply, which tells a client that this
    // server knows them for references. Whichever chunk and events end up
    // stored at the seq, the ones sent before or these, which may yet fail
    // to be written, their references must be listed, or a sweep would free
    // blobs they refer to. Two uploads of a seq can also overlap, a resend
    // racing the original whose acknowledgement was lost, and one refs file
    // per seq that each rewrote could end as one upload's references beside
    // the other's chunk. So each set of references a seq is sent with is a
    // file of its own, written before the chunk, named by the SHA-256 of
    // its bytes, the digests sorted, as JSON: the same set sent again is the
    // same file, with the same bytes, so no write changes what a refs file
    // lists, and only the capture's deletion removes one. A seq sent again
    // with other references, or none, keeps what it listed, which a sweep
    // may keep a blob longer for, and never shorter.
    //
    // References are what a sweep must not miss, so a chunk with any ends a
    // sweep of the project: when it begins, so that a write in progress when
    // a sweep checks has done so already, and once they are stored, for a
    // sweep that began while it was under way and whose walk may have gone
    // past them (see Reports and sweeps).
    const refs = BLOBS ? chunkReferences(entries, events ?? []) : [];
    if (refs.length) {
      const name = createHash('sha256').update(JSON.stringify(refs)).digest('hex');
      await clearSweep(project);
      await writeJson(join(capture, 'refs', pad(seq), `${name}.json`), refs);
      await clearSweep(project);
    }
    await writeJson(join(capture, 'chunks', `${pad(seq)}.json`), entries);
    if (pages.length) await writeJson(join(capture, 'pages', `${pad(seq)}.json`), pages);
    if (events) {
      const path = join(capture, 'events', `${pad(seq)}.json`);
      if (events.length) await writeJson(path, events);
      else if (inside(path)) await rm(path, { force: true });
    }
    return json(res, 200, {
      ok: true,
      seq,
      entries: entries.length,
      ...(events ? { events: events.length } : {}),
      ...(BLOBS ? { refs: refs.length } : {}),
    });
  }

  if (payload.op === 'finish') {
    const path = join(capture, 'meta.json');
    const current = await readJson(path);
    if (!current) return json(res, 404, { error: 'no such capture' });
    const next = {
      ...current,
      endedAt: String(payload.endedAt ?? new Date().toISOString()),
      entries: Number(payload.entries) || 0,
      chunks: Number(payload.chunks) || 0,
      // The events feature: the number of events the client recorded, when
      // it gives one. Anything else leaves the stored count as it was.
      ...(EVENTS && Number.isSafeInteger(payload.events) && payload.events >= 0 ? { events: payload.events } : {}),
      status: 'finished',
    };
    await writeJson(path, next);
    return json(res, 200, { ok: true, capture: next });
  }

  // The blobs feature. Blobs belong to the project, not to the capture, which
  // need not exist yet: a client uploads a chunk's blobs before the chunk.
  // `have` answers for this project alone, so that whether another project
  // holds some content cannot be asked.
  if (payload.op === 'have' && BLOBS) {
    const { digests } = payload;
    if (!Array.isArray(digests) || digests.length > MAX_HAVE_DIGESTS || !digests.every((d) => typeof d === 'string' && DIGEST.test(d))) {
      return json(res, 400, { error: `digests must be a list of at most ${MAX_HAVE_DIGESTS} sha256 digests` });
    }
    // A client told a blob is there will not upload it, so a sweep ends here.
    await clearSweep(project);
    // Each once, in the order first given.
    const asked = [...new Set(digests)];
    const present = await Promise.all(asked.map((digest) => hasBlob(project, digest)));
    return json(res, 200, { ok: true, missing: asked.filter((_, i) => !present[i]) });
  }

  if (payload.op === 'blob' && BLOBS) {
    const upload = blobUpload(payload);
    if (upload.error) return json(res, 400, { error: upload.error });
    // As for a chunk's references: a sweep must not remove what was just
    // stored, which a client has been told it has, and is about to refer to.
    await clearSweep(project);
    await writeBlob(project, payload.digest, upload.bytes);
    await clearSweep(project);
    return json(res, 200, { ok: true, digest: payload.digest, bytes: upload.bytes.length });
  }

  return json(res, 400, { error: 'unknown op' });
}

async function chunksOf(capture) {
  return (await walk(join(capture, 'chunks'))).map((f) => f.path);
}

/** A file's text, gzipped or not, or null when there is no such file. Any other failure throws. */
async function readText(path) {
  if (!inside(path)) return null;
  try {
    return await storedText(path);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** The seq of a chunk file, from its name (000004.json), or null for any other file. */
function seqOf(path) {
  const match = /(\d+)\.json$/.exec(path);
  const seq = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

/**
 * The seq a view=chunk request names: an integer of 1 or more, written as
 * one (no sign, exponent, leading zero or space), or null for anything else.
 */
function seqParam(raw) {
  return /^[1-9][0-9]*$/.test(raw ?? '') && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

/** Stored chunk or pages text, checked to be a JSON array before it is spliced into a response. */
function arrayText(text, what) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) throw new Error(`stored ${what} is not a JSON array`);
  return trimmed;
}

/**
 * The JSON array a chunk or pages file holds, or [] when there is no such
 * file. A file that cannot be read, or holds anything else, throws. A view
 * that took it for an empty chunk would answer with a capture that only
 * looks complete, every later entry renumbered.
 */
async function readArray(path) {
  const text = await readText(path);
  if (text === null) return [];
  const value = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error(`${path} does not hold a JSON array`);
  return value;
}

/** A capture's chunks in seq order, each an array of entries, one held at a time. */
async function* chunkEntriesOf(capture) {
  for (const path of await chunksOf(capture)) yield await readArray(path);
}

/** A capture's events files in seq order, as { seq, path }. */
async function eventFilesOf(capture) {
  const files = [];
  for (const file of await walk(join(capture, 'events'))) {
    const seq = seqOf(file.path);
    if (seq !== null) files.push({ seq, path: file.path });
  }
  return files.sort((a, b) => a.seq - b.seq);
}

/**
 * A row of view=events: the event's members except its detail, after n and
 * seq, which replace any members of those names. An event that is not an
 * object has no members to give, and its row is n and seq alone.
 * Object.fromEntries rather than assignment, so that a member named
 * __proto__ stays a member.
 */
function eventRow(event, n, seq) {
  const members = event && typeof event === 'object' && !Array.isArray(event) ? Object.entries(event) : [];
  return Object.fromEntries([
    ['n', n],
    ['seq', seq],
    ...members.filter(([key]) => key !== 'detail' && key !== 'n' && key !== 'seq'),
  ]);
}

/**
 * The `after` of view=events, and the `n` of view=event: an integer of 0 or
 * more, written as one (no sign, exponent, leading zero or space), or null
 * for anything else.
 */
function countParam(raw) {
  return /^(0|[1-9][0-9]*)$/.test(raw ?? '') && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

/**
 * A JSON response written as `parts` produces it, rather than built in memory
 * first, so that a view of a large capture neither holds the whole result nor
 * waits for it before sending the first byte. A write the client is not
 * reading yet is waited for. A failure part way through destroys the
 * response instead of ending it, so that a client sees an error, never an
 * answer that only looks complete.
 */
async function stream(res, parts, extra = {}) {
  res.writeHead(200, { 'content-type': 'application/json', ...API_HEADERS, ...extra });
  try {
    for await (const part of parts) {
      if (res.destroyed) return;
      if (!res.write(part)) {
        await new Promise((done) => {
          const go = () => {
            res.off('drain', go);
            res.off('close', go);
            done();
          };
          res.on('drain', go);
          res.on('close', go);
        });
      }
    }
    res.end();
  } catch (err) {
    console.error('[error] while streaming', err);
    res.destroy(err);
  }
}

/** The `type` of an entry's _initiator or _target, when it is an object that has one. */
const typeOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value.type : undefined);

const summarise = (entry, n) => {
  // The blobs feature: a body a blob holds is a body, which the reads put
  // back, and `blob` says the row has one.
  const inBlob = (holder) => BLOBS && referenceDigest(holder) !== null;
  const blob = inBlob(entry.response?.content) || inBlob(entry.request?.postData);
  return {
    n,
    at: entry.startedDateTime,
    ms: Math.round(entry.time ?? 0),
    method: entry.request?.method,
    url: entry.request?.url,
    status: entry.response?.status,
    type: entry._resourceType,
    mime: entry.response?.content?.mimeType,
    size: entry.response?.content?.size ?? entry.response?.bodySize,
    hasBody: Boolean(entry.response?.content?.text) || inBlob(entry.response?.content),
    posted: Boolean(entry.request?.postData?.text) || inBlob(entry.request?.postData),
    tab: entry._tabId,
    error: entry._error,
    // The events feature: what joins an entry to the events, each when the
    // entry has it. Events name a page, a frame and a request by these.
    ...(EVENTS
      ? {
          page: entry.pageref,
          frame: entry._frameId,
          req: entry._requestId,
          initiator: typeOf(entry._initiator),
          op: entry._operation,
          target: typeOf(entry._target),
        }
      : {}),
    ...(blob ? { blob: true } : {}),
  };
};

async function captureRoute(req, res, url, rawId) {
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
  const id = safeName(rawId);
  const project = safeName(url.searchParams.get('project'), 'default');
  const capture = id && project && dir(project, id);
  if (!capture) return json(res, 400, { error: 'bad id' });

  const meta = await readJson(join(capture, 'meta.json'));
  if (!meta) return json(res, 404, { error: 'no such capture' });
  const view = url.searchParams.get('view');

  // The index and search are streamed: rows go out as each chunk is read, and
  // the totals, known only at the end, follow them. JSON does not order an
  // object's members, and clients must not depend on their order.
  if (view === 'index') {
    return stream(res, (async function* () {
      yield `{"capture":${JSON.stringify(meta)},"entries":[`;
      let n = 0;
      for await (const entries of chunkEntriesOf(capture)) {
        let rows = '';
        for (const entry of entries) rows += (n ? ',' : '') + JSON.stringify(summarise(entry, n++));
        if (rows) yield rows;
      }
      yield `],"count":${n}}`;
    })());
  }

  // The chunk views read the stored form: view=chunks lists the chunk files
  // with their sizes and the sizes of their pages and events files, from one
  // listing of the capture, and view=chunk splices one chunk's entries, pages
  // and events files into its response as they are, without parsing them. A
  // reader fetches only the chunks it has not seen, or whose sizes have
  // changed since. Every size is listed because view=chunk returns each file:
  // a seq re-sent with the same entries and more pages changes only its
  // pages file.
  if (view === 'chunks') {
    const chunks = [];
    const pages = new Map();
    const events = new Map();
    for (const file of await walk(capture)) {
      // captures/<project>/<id>/<chunks|pages|events>/<seq>.json
      const [, , , kind, name, ...deeper] = file.rel.split('/');
      const seq = name && !deeper.length ? seqOf(name) : null;
      if (seq === null) continue;
      if (kind === 'chunks') chunks.push({ seq, bytes: file.size, pages: 0, events: 0 });
      else if (kind === 'pages') pages.set(seq, file.size);
      // Events a server without the feature does not have.
      else if (kind === 'events' && EVENTS) events.set(seq, file.size);
    }
    for (const chunk of chunks) {
      chunk.pages = pages.get(chunk.seq) ?? 0;
      chunk.events = events.get(chunk.seq) ?? 0;
    }
    chunks.sort((a, b) => a.seq - b.seq);
    return json(res, 200, { capture: id, chunks });
  }

  if (view === 'chunk') {
    const seq = seqParam(url.searchParams.get('seq'));
    if (seq === null) return json(res, 400, { error: 'seq must be an integer of 1 or more' });
    const entries = await readText(join(capture, 'chunks', `${pad(seq)}.json`));
    if (entries === null) return json(res, 404, { error: 'no such chunk' });
    const pages = await readText(join(capture, 'pages', `${pad(seq)}.json`));
    const events = EVENTS ? await readText(join(capture, 'events', `${pad(seq)}.json`)) : null;
    const parts = [
      `{"capture":${JSON.stringify(id)},"seq":${seq},"entries":`,
      arrayText(entries, 'chunk'),
      ',"pages":',
      pages === null ? '[]' : arrayText(pages, 'pages'),
      ...(EVENTS ? [',"events":', events === null ? '[]' : arrayText(events, 'events')] : []),
      '}',
    ];
    return stream(res, parts);
  }

  // The events feature's views. view=events streams a row per event, in seq
  // order and then in the order sent, numbered from 0 across the capture,
  // each the event without its detail; with `after`, only the rows after
  // that n, and the count of every event all the same. view=event returns
  // one event whole, by its n. An events file that cannot be read breaks
  // view=events off and makes view=event an error, as a chunk file does
  // the views of entries.
  if (view === 'events' && EVENTS) {
    const rawAfter = url.searchParams.get('after');
    const after = rawAfter === null ? -1 : countParam(rawAfter);
    if (after === null) return json(res, 400, { error: 'after must be an integer of 0 or more' });
    const files = await eventFilesOf(capture);
    return stream(res, (async function* () {
      yield `{"capture":${JSON.stringify(id)},"events":[`;
      let n = 0;
      let rows = 0;
      for (const { seq, path } of files) {
        let text = '';
        for (const event of await readArray(path)) {
          if (n > after) text += (rows++ ? ',' : '') + JSON.stringify(eventRow(event, n, seq));
          n += 1;
        }
        if (text) yield text;
      }
      yield `],"count":${n}}`;
    })());
  }

  if (view === 'event' && EVENTS) {
    const n = countParam(url.searchParams.get('n'));
    if (n === null) return json(res, 400, { error: 'n must be an integer of 0 or more' });
    let i = 0;
    for (const { path } of await eventFilesOf(capture)) {
      const events = await readArray(path);
      if (n < i + events.length) return json(res, 200, { capture: id, n, event: events[n - i] });
      i += events.length;
    }
    return json(res, 404, { error: 'out of range', count: i });
  }

  // The blobs feature: a blob of the capture's project, by its digest,
  // whether or not this capture refers to it. It needs a capture that
  // exists, as every view does, which keeps the route's checks the same.
  if (view === 'blob' && BLOBS) {
    const hex = DIGEST.exec(url.searchParams.get('digest') ?? '')?.[1];
    if (!hex) return json(res, 400, { error: 'digest must be sha256: and 64 lowercase hex digits' });
    const source = await openBlob(project, `sha256:${hex}`);
    if (!source) return json(res, 404, { error: 'no such blob' });
    return stream(res, source, blobHeaders(hex));
  }

  if (view === 'entry') {
    // Number(null) is 0, so a missing n would otherwise mean entry 0. A chunk
    // that cannot be read is a 500, never skipped, which would answer with
    // another entry than the n asked for.
    const raw = url.searchParams.get('n');
    const n = Number(raw);
    if (!raw || !Number.isInteger(n) || n < 0) return json(res, 400, { error: 'n required' });
    let i = 0;
    for await (const entries of chunkEntriesOf(capture)) {
      if (n < i + entries.length) {
        const entry = entries[n - i];
        // The blobs feature: the bodies blobs hold put back, streamed from
        // the blobs; with blobs=refs, the entry as stored.
        if (BLOBS && url.searchParams.get('blobs') !== 'refs' && entryReferences(entry).length) {
          return stream(res, (async function* () {
            yield `{"capture":${JSON.stringify(id)},"n":${n},"entry":`;
            yield* rehydrated(entry, project);
            yield '}';
          })());
        }
        return json(res, 200, { capture: id, n, entry });
      }
      i += entries.length;
    }
    return json(res, 404, { error: 'out of range', count: i });
  }

  if (view === 'search') {
    const q = url.searchParams.get('q') ?? '';
    if (!q) return json(res, 400, { error: 'q required' });
    const where = url.searchParams.get('in') ?? 'all';
    const limit = Math.min(500, Number(url.searchParams.get('limit')) || 50);
    const needle = q.toLowerCase();
    // The blobs feature: with blobs=on, the text bodies blobs hold are
    // searched too, unless only URLs are: each blob once, at most
    // MAX_BLOB_SEARCHES and MAX_BLOB_SEARCH_BYTES a request, the others
    // counted as skipped, as is a blob the project lacks or one that holds
    // more than its reference says. A blob is read only for an entry that can
    // still be a row: one whose URL and inline bodies do not match, while
    // the hits before it are below the limit. A blob a body refers to in
    // base64 is not searched; an inline body is searched as its text,
    // base64 included, as in release 1.0.
    const blobSearch = BLOBS && url.searchParams.get('blobs') === 'on';
    const found = new Map();
    const skipped = new Set();
    let tried = 0;
    let asked = 0;
    const textRefs = (entry) => (blobSearch && where !== 'url' ? entryReferences(entry).filter((ref) => !ref.base64) : []);
    return stream(res, (async function* () {
      yield `{"capture":${JSON.stringify(id)},"q":${JSON.stringify(q)},"in":${JSON.stringify(where)},"entries":[`;
      let n = 0;
      let hits = 0;
      const matches = (entry) => {
        const url_ = entry.request?.url ?? '';
        const post = entry.request?.postData?.text ?? '';
        const body = entry.response?.content?.text ?? '';
        const hay = where === 'url' ? url_ : where === 'body' ? `${post}\n${body}` : `${url_}\n${post}\n${body}`;
        return hay.toLowerCase().includes(needle);
      };
      /**
       * Whether one of the text blobs of `entry` holds the needle, each read
       * once a request: all of an entry's are read, as the application reads
       * them, so that both count the same blobs searched.
       */
      const inBlobs = async (entry) => {
        let any = false;
        for (const { digest, bytes } of textRefs(entry)) {
          if (!found.has(digest) && !skipped.has(digest)) {
            if (tried >= MAX_BLOB_SEARCHES || asked + bytes > MAX_BLOB_SEARCH_BYTES) {
              skipped.add(digest);
              continue;
            }
            tried += 1;
            asked += bytes;
            const has = await blobHas(project, digest, needle, bytes);
            if (has === null) skipped.add(digest);
            else found.set(digest, has);
          }
          if (found.get(digest) === true) any = true;
        }
        return any;
      };
      for await (const entries of chunkEntriesOf(capture)) {
        let rows = '';
        for (const entry of entries) {
          if (hits < limit && (matches(entry) || (blobSearch && (await inBlobs(entry))))) rows += (hits++ ? ',' : '') + JSON.stringify(summarise(entry, n));
          n += 1;
        }
        if (rows) yield rows;
      }
      const blobs = blobSearch ? `,"blobsSearched":${found.size},"blobsSkipped":${skipped.size}` : '';
      yield `],"scanned":${n},"hits":${hits}${blobs}}`;
    })());
  }

  // The HAR itself, spliced chunk by chunk so a capture larger than this
  // process's memory still downloads. Every chunk is already a JSON array, so
  // the text is spliced without parsing and re-serialising it. A chunk that
  // cannot be read, or is not an array, breaks the download off (see
  // stream()); one deleted since it was listed is left out.
  const pagesFiles = await walk(join(capture, 'pages'));
  const byId = new Map();
  for (const file of pagesFiles) for (const page of await readArray(file.path)) byId.set(page.id, page);
  const pages = [...byId.values()].map(({ _tabId, _startTs, ...page }) => page);

  const head = JSON.stringify({
    version: '1.2',
    creator: { name: 'netcapture-reference', version: '1.3.0', _protocol: PROTOCOL_VERSION },
    browser: { name: 'Chrome', version: meta.userAgent ?? '' },
    pages,
    _capture: meta,
  });

  const paths = await chunksOf(capture);
  const eventFiles = EVENTS ? await eventFilesOf(capture) : [];
  return stream(
    res,
    (async function* () {
      yield `{"log":${head.slice(0, -1)},"entries":[`;
      let first = true;
      for (const path of paths) {
        const text = await readText(path);
        if (text === null) continue;
        const stored = arrayText(text, 'chunk');
        // The blobs feature: a chunk that refers to blobs is read, and its
        // entries written with the bodies the blobs hold put back. Only a
        // chunk whose text names a `_blob` can, so no other is parsed.
        if (BLOBS && stored.includes('"_blob"')) {
          const entries = JSON.parse(stored);
          if (entries.some((entry) => entryReferences(entry).length)) {
            for (const entry of entries) {
              if (!first) yield ',';
              first = false;
              yield* rehydrated(entry, project);
            }
            continue;
          }
        }
        const inner = stored.slice(1, -1).trim();
        if (!inner) continue;
        yield first ? inner : `,${inner}`;
        first = false;
      }
      yield ']';
      // The events feature: log._events, after the entries, each seq's events
      // file spliced as stored, in seq order. A capture without events has
      // no _events, and downloads as it did before the feature.
      let events = false;
      for (const { path } of eventFiles) {
        const text = await readText(path);
        if (text === null) continue;
        const inner = arrayText(text, 'events').slice(1, -1).trim();
        if (!inner) continue;
        yield events ? `,${inner}` : `,"_events":[${inner}`;
        events = true;
      }
      yield events ? ']}}' : '}}';
    })(),
    { 'content-disposition': `attachment; filename="${id}.har"` },
  );
}

async function listRoute(req, res, url) {
  if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

  // The blobs feature's report and sweep. Without the feature, view=blobs is
  // a view this server does not know: the listing, and a delete that names
  // no capture.
  const written = () => json(res, 409, { error: 'project written during sweep', retryAfter: WRITTEN_RETRY_AFTER }, { 'retry-after': String(WRITTEN_RETRY_AFTER) });
  const sweepId = url.searchParams.get('sweep');
  if (BLOBS && url.searchParams.get('view') === 'blobs' && req.method === 'GET') {
    const limit = limitOf(url.searchParams.get('limit'));
    if (limit === null) return json(res, 400, { error: 'limit must be an integer of 1 or more' });
    const named = url.searchParams.has('project');
    const project = named ? safeName(url.searchParams.get('project')) : null;
    if (named && !project) return json(res, 400, { error: 'bad project' });
    if (sweepId !== null && (!project || !SWEEP_ID.test(sweepId))) return json(res, 400, { error: 'bad sweep' });
    const walk = cursorOf(url.searchParams.get('cursor'), project, sweepId);
    if (!walk) return json(res, 400, { error: 'bad cursor' });
    // The walk of a sweep: said as soon as it is known that it was for nothing.
    if (sweepId !== null && !(await sweepIntact(project, sweepId))) return written();
    return json(res, 200, project ? await blobsView(project, walk, limit, sweepId) : await blobTotalsView(walk, limit));
  }
  if (BLOBS && url.searchParams.get('view') === 'blobs' && req.method === 'DELETE') {
    // Never a default project: a sweep removes blobs, of the project it names.
    const project = safeName(url.searchParams.get('project'));
    if (!project) return json(res, 400, { error: 'a sweep needs a project' });
    if (sweepId === null) return json(res, 200, { ok: true, sweep: await beginSweep(project) });
    if (!SWEEP_ID.test(sweepId)) return json(res, 400, { error: 'bad sweep' });
    const body = sweepBody(await readPayload(req).catch(() => null));
    if (!body) return json(res, 400, { error: `a removal needs digests, a list of at most ${SWEEP_BATCH} sha256 digests` });
    if (body.walked !== walkProof(project, sweepId)) return json(res, 400, { error: "a removal needs the `walked` that the last page of its sweep's walk gave" });
    const removed = await removeSwept(project, sweepId, body.digests, body.last);
    return removed ? json(res, 200, { ok: true, removed }) : written();
  }

  if (req.method === 'DELETE') {
    const id = safeName(url.searchParams.get('id'));
    const project = safeName(url.searchParams.get('project'), 'default');
    // A recursive delete, so only ever of one capture's own directory.
    const target = id && project && dir(project, id);
    if (!target) return json(res, 400, { error: 'bad id' });
    const removed = (await walk(target)).length;
    await rm(target, { recursive: true, force: true });
    // A project exists exactly as long as it has captures; an empty directory
    // would still appear in the listing. rmdir refuses a directory that holds
    // anything, which is the check wanted here.
    await rmdir(dirname(target)).catch(() => {});
    return json(res, 200, { ok: true, removed });
  }

  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });

  if (url.searchParams.get('view') === 'projects') {
    const byProject = new Map();
    for (const file of await walk(CAPTURES)) {
      const [, project, id] = file.rel.split('/');
      if (!project || !id) continue;
      let row = byProject.get(project);
      if (!row) byProject.set(project, (row = { captures: new Set(), bytes: 0, newest: null }));
      row.captures.add(id);
      row.bytes += file.size;
      if (!row.newest || id > row.newest) row.newest = id;
    }
    const projects = [...byProject.entries()]
      .map(([project, r]) => ({ project, captures: r.captures.size, bytes: r.bytes, newest: r.newest }))
      .sort((a, b) => newestFirst(a.newest ?? '', b.newest ?? ''));
    return json(res, 200, { projects });
  }

  const wanted = url.searchParams.get('project') ? safeName(url.searchParams.get('project')) : null;
  if (url.searchParams.get('project') && !wanted) return json(res, 400, { error: 'bad project' });
  const limit = Math.min(200, Number(url.searchParams.get('limit')) || 50);
  // A cursor rather than an offset: captures arrive while a client pages, and
  // "older than the last id seen" stays correct where "skip 50" would not.
  const before = url.searchParams.get('before') ? safeName(url.searchParams.get('before')) : null;
  if (url.searchParams.get('before') && !before) return json(res, 400, { error: 'bad before' });

  const files = await walk(wanted ? join(CAPTURES, wanted) : CAPTURES);
  const bytesByDir = new Map();
  const metaFiles = [];
  for (const file of files) {
    const parts = file.rel.split('/');
    if (parts.length < 4) continue;
    bytesByDir.set(parts.slice(0, 3).join('/'), (bytesByDir.get(parts.slice(0, 3).join('/')) ?? 0) + file.size);
    if (file.rel.endsWith('/meta.json')) metaFiles.push(file);
  }
  // Ids lead with a timestamp, so sorting on the id keeps a mixed-project
  // listing in time order rather than grouped by project name.
  const idOf = (file) => file.rel.split('/')[2] ?? '';
  metaFiles.sort((a, b) => newestFirst(idOf(a), idOf(b)));
  const page = (before ? metaFiles.filter((f) => idOf(f) < before) : metaFiles).slice(0, limit);

  const captures = [];
  for (const file of page) {
    const meta = await readJson(file.path);
    if (!meta) continue;
    captures.push({
      ...meta,
      bytes: bytesByDir.get(`captures/${meta.project}/${meta.id}`) ?? 0,
      har: `/api/captures/${meta.id}?project=${meta.project}`,
      index: `/api/captures/${meta.id}?project=${meta.project}&view=index`,
    });
  }
  return json(res, 200, { captures });
}

// --- web UI (optional; advertised as `ui` in the handshake) -----------------
//
// A static shell holding no data, which is why it is served without a secret.
// The page asks for the secret, keeps it in sessionStorage for the life of the
// tab, and reads the same JSON API as everything else with the secret in a
// header. It never goes in a URL: URLs reach history, access logs and Referer,
// and this secret grants access to every session cookie in the captures.
//
// Everything from the API reaches the DOM through textContent, never innerHTML:
// labels and project names are arbitrary text.

const BROWSE_PAGE = `<!doctype html>
<meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width">
<title>netcapture</title>
<style>
  body { font: 14px/1.5 ui-monospace, Menlo, monospace; margin: 2rem auto; max-width: 60rem; padding: 0 1rem; color-scheme: light dark; }
  table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: .3rem .8rem .3rem 0; border-bottom: 1px solid #8884; }
  button { font: inherit; cursor: pointer; } .muted { opacity: .6; }
</style>
<h1>netcapture</h1><div id="app"></div>
<script>
  const app = document.getElementById('app');
  let secret = sessionStorage.getItem('netcapture.secret') || '';
  const el = (tag, text, onclick) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (onclick) node.onclick = onclick;
    return node;
  };
  const size = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.ceil(n / 1e3) + ' KB');
  const show = (...nodes) => app.replaceChildren(...nodes);

  async function api(path, init) {
    const res = await fetch(path, { ...init, headers: { 'x-netcapture-secret': secret } });
    if (res.status === 401) {
      sessionStorage.removeItem('netcapture.secret');
      secret = '';
      unlock('The server rejected that secret.');
      throw new Error('unauthorized');
    }
    return res;
  }

  function unlock(note) {
    const form = el('form');
    const input = el('input');
    input.type = 'password';
    input.placeholder = 'NETCAPTURE_SECRET';
    input.autocomplete = 'off';
    form.append(input, ' ', el('button', 'Unlock'));
    form.onsubmit = (event) => {
      event.preventDefault();
      secret = input.value.trim();
      sessionStorage.setItem('netcapture.secret', secret);
      projects();
    };
    show(el('p', note || 'Enter the server secret to view captures.'), form);
  }

  async function projects() {
    const { projects } = await (await api('/api/captures?view=projects')).json();
    if (!projects.length) return show(el('p', 'No captures yet.'));
    const table = el('table');
    table.append(row('th', ['project', 'captures', 'size', 'newest']));
    for (const p of projects) {
      const tr = row('td', ['', p.captures, size(p.bytes), p.newest]);
      tr.firstChild.append(el('button', p.project, () => captures(p.project)));
      table.append(tr);
    }
    show(table);
  }

  async function captures(project) {
    const { captures } = await (await api('/api/captures?limit=200&project=' + encodeURIComponent(project))).json();
    if (!captures.length) return projects();
    const table = el('table');
    table.append(row('th', ['capture', 'label', 'status', 'requests', 'size', '']));
    for (const c of captures) {
      const tr = row('td', [c.id, c.label, c.status, c.entries ?? '', size(c.bytes), '']);
      tr.lastChild.append(el('button', 'download', () => download(c)), ' ', el('button', 'delete', () => remove(c)));
      table.append(tr);
    }
    show(el('p', null), table);
    app.firstChild.append(el('button', '← projects', projects), ' ', el('strong', project));
  }

  function row(cell, values) {
    const tr = el('tr');
    for (const value of values) tr.append(el(cell, String(value)));
    return tr;
  }

  async function download(c) {
    // A link cannot send the secret header, so the file is fetched and saved
    // from a Blob URL.
    const blob = await (await api(c.har)).blob();
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = c.id + '.har';
    a.click();
    // Revocation is delayed because some browsers read the Blob asynchronously.
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function remove(c) {
    if (!confirm('Delete ' + c.id + ' from ' + c.project + '? This cannot be undone.')) return;
    await api('/api/captures?id=' + encodeURIComponent(c.id) + '&project=' + encodeURIComponent(c.project), { method: 'DELETE' });
    captures(c.project);
  }

  (secret ? projects() : Promise.resolve(unlock())).catch(() => {});
</script>
`;

/**
 * The headers of BROWSE_PAGE, as docs/implementing-a-server.md asks of a web
 * UI. The page shows what recorded pages wrote, so its policy runs its one
 * script and applies its one style sheet, each named by its hash, loads
 * nothing, connects only to this server, posts no form, and keeps every
 * other site from framing it; nosniff, and no Referer.
 */
const BROWSE_HEADERS = (() => {
  const hash = (tag) => {
    const body = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(BROWSE_PAGE)?.[1];
    if (body === undefined) throw new Error(`BROWSE_PAGE has no <${tag}>`);
    return `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;
  };
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': [
      "default-src 'none'",
      `script-src ${hash('script')}`,
      `style-src ${hash('style')}`,
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  };
})();

// --- wiring -----------------------------------------------------------------

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = async () => {
    if (url.pathname === '/api/ingest') return ingest(req, res, url);
    if (url.pathname === '/api/captures') return listRoute(req, res, url);
    const one = url.pathname.match(/^\/api\/captures\/([^/]+)$/);
    if (one) return captureRoute(req, res, url, decodeURIComponent(one[1]));
    if (url.pathname === '/captures') {
      res.writeHead(200, BROWSE_HEADERS);
      return res.end(BROWSE_PAGE);
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(
        `netcapture reference server, protocol ${PROTOCOL_VERSION}\n` +
          `storing captures in ${ROOT}\n\n` +
          `point the extension here, then: netcapture --url <this url> list\n` +
          `or browse what it recorded at /captures\n`,
      );
    }
    return json(res, 404, { error: 'not found' });
  };
  route().catch((err) => {
    console.error('[error]', url.pathname, err);
    // Once a response has begun, ending it would pass for a complete one.
    if (!res.headersSent) json(res, 500, { error: 'server error' });
    else res.destroy();
  });
});

await mkdir(CAPTURES, { recursive: true });
if (IGNORED_FEATURES.length) {
  console.warn(
    `NETCAPTURE_FEATURES names ${IGNORED_FEATURES.join(', ')}, which this server does not implement; ` +
      `it advertises ${FEATURES.length ? FEATURES.join(', ') : 'no features'}`,
  );
}
server.listen({ port: PORT, host: HOST }, () => {
  // The port it got, which --port 0 leaves to the system.
  const address = `http://${HOST ? (HOST.includes(':') ? `[${HOST}]` : HOST) : 'localhost'}:${server.address().port}`;
  console.log(`netcapture reference server on ${address}`);
  console.log(`storing captures in ${ROOT}`);
  console.log(`features: ${FEATURES.length ? FEATURES.join(', ') : 'none'}`);
  console.log(`conformance check: node cli/verify.mjs ${address}`);
});
