// Helpers shared by every storage backend: name validation, the listing order,
// paging, HAR assembly, ordered concurrent reads and the form objects take at
// rest.

import { createHash } from 'node:crypto';
import { Readable, pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { createGunzip, gunzip, gzip } from 'node:zlib';

import { PROTOCOL_VERSION } from '../protocol';
import type { CaptureMeta, ChunkInfo, EventsKey } from './types';

export const ROOT = 'captures';
/**
 * The root of the blobs feature's objects: a sibling of captures/, never
 * below it, where every listing takes the third segment of a key for a
 * capture id.
 */
export const BLOB_ROOT = 'blobs';
export const DEFAULT_PROJECT = 'default';

export const pad = (n: number) => String(n).padStart(6, '0');

/**
 * The seq of a stored chunk, from its key or path (`.../chunks/000004.json`),
 * or null for an object that is not one.
 */
export function seqOf(path: string): number | null {
  const match = /(?:^|\/)(\d+)\.json$/.exec(path);
  const seq = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

const NAME = /^[A-Za-z0-9._-]{1,120}$/;
/** ".", ".." or a longer run of dots. */
const DOTS_ONLY = /^\.+$/;

/**
 * Whether `value` is a valid id or project name (docs/protocol.md, Names).
 *
 * The character class excludes the separators needed for path traversal, on a
 * blob key and on a real filesystem alike. It admits a name made only of
 * dots, which is refused separately: "." and ".." are path segments that a
 * filesystem resolves, and that a URL normalises (the Blob SDK puts the key in
 * a URL path), so such a name leads out of the capture it names, into another
 * project or out of captures/ altogether.
 */
export function isName(value: string): boolean {
  return NAME.test(value) && !DOTS_ONLY.test(value);
}

/**
 * Validates a client-supplied id or project name before it becomes part of a
 * storage path. A name that is not one is rejected rather than rewritten:
 * clients normalise names before sending them.
 */
export function safeName(raw: unknown, fallback: string | null = null): string | null {
  const value = String(raw ?? '').trim();
  if (!value) return fallback;
  return isName(value) ? value : null;
}

/**
 * The storage key of a project, `captures/<project>`, for listing it.
 *
 * Routes refuse an invalid name before it reaches storage (safeName). This is
 * the second check, where the name becomes a key, so that no backend depends
 * on every caller having made the first: it throws rather than build a key
 * from a name that is not one, and every key it builds lies under captures/.
 */
export function projectKey(project: string): string {
  if (!isName(project)) throw new Error(`invalid project name: ${JSON.stringify(project)}`);
  return `${ROOT}/${project}`;
}

/**
 * The storage key of a capture, or of a file in it, as `captures/<project>/<id>/<path...>`.
 * Throws, as projectKey() does, unless both names are valid, so every key it
 * builds lies under that capture's own prefix. `path` is the backend's own
 * file names (meta.json, chunks/000001.json), never a client's.
 */
export function captureKey(project: string, id: string, ...path: string[]): string {
  if (!isName(id)) throw new Error(`invalid capture id: ${JSON.stringify(id)}`);
  return [projectKey(project), id, ...path].join('/');
}

/** `sha256:` and 64 lowercase hex digits, as lib/blobs.ts checks a digest. */
const DIGEST = /^sha256:([0-9a-f]{64})$/;

/** The digest of no bytes: the one blob that is stored as no bytes. */
export const EMPTY_DIGEST = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/**
 * The storage key of a blob, `blobs/<project>/sha256/<hh>/<hex>`, the first
 * two hex digits a shard so that no directory holds them all. It throws, as
 * captureKey() does, unless the project is a valid name and the digest is
 * one, so every key it builds lies under that project's own blobs. Blobs
 * belong to a project, not to a capture: one is stored once however many
 * captures of the project reference it.
 */
export function blobKey(project: string, digest: string): string {
  if (!isName(project)) throw new Error(`invalid project name: ${JSON.stringify(project)}`);
  const hex = DIGEST.exec(digest)?.[1];
  if (!hex) throw new Error(`invalid digest: ${JSON.stringify(digest)}`);
  return `${BLOB_ROOT}/${project}/sha256/${hex.slice(0, 2)}/${hex}`;
}

/**
 * The prefix of a project's blobs, `blobs/<project>/`, for listing them. It
 * throws, as blobKey() does, for a name that is not one.
 */
export function blobsPrefix(project: string): string {
  if (!isName(project)) throw new Error(`invalid project name: ${JSON.stringify(project)}`);
  return `${BLOB_ROOT}/${project}/`;
}

/**
 * Where a sweep of a project keeps its mark (lib/sweep.ts): beside the
 * project's blobs, and at no blob's address. It throws, as blobKey() does,
 * for a name that is not one.
 */
export function sweepKey(project: string): string {
  return `${blobsPrefix(project)}sweep.json`;
}

/** What a stored sweep mark holds, or null for anything else: a mark that cannot be read is no mark, and stops its sweep. */
export function sweepOfMark(text: string | null): { sweep: string; at: number } | null {
  try {
    const { sweep, at } = JSON.parse(text ?? 'null') ?? {};
    return typeof sweep === 'string' ? { sweep, at: Number.isFinite(at) ? at : 0 } : null;
  } catch {
    return null;
  }
}

/** A blob's key as blobKey() builds it: its project, its shard and its hex digits. */
const BLOB_KEY = /^blobs\/([^/]+)\/sha256\/([0-9a-f]{2})\/([0-9a-f]{64})$/;

/**
 * The project and digest of a blob, from its key, or null for a key that is
 * not one blobKey() could have built: a write in progress under tmp/, or a
 * file at no blob's address.
 */
export function blobOfKey(key: string): { project: string; digest: string } | null {
  const match = BLOB_KEY.exec(key);
  if (!match || !isName(match[1]!) || match[3]!.slice(0, 2) !== match[2]) return null;
  return { project: match[1]!, digest: `sha256:${match[3]}` };
}

/** A refs object's key as refsObject() builds it. */
const REFS_KEY = /^captures\/[^/]+\/[^/]+\/refs\/\d{6,}\/[0-9a-f]{64}\.json$/;

/**
 * Whether `key` is the key of a refs object (refsObject()) of a capture:
 * `captures/<project>/<id>/refs/<seq>/<hex>.json`, both names valid. With
 * `project`, of that project's captures only.
 */
export function isRefsKey(key: string, project?: string): boolean {
  if (!REFS_KEY.test(key) || !isStorageKey(key)) return false;
  return project === undefined || key.split('/')[1] === project;
}

/**
 * The digests a stored refs object lists, from its text. Anything but a JSON
 * list of digests throws, naming `key`: a refs object read as listing
 * nothing would let a sweep free the blobs its chunk refers to.
 */
export function refsList(text: string, key: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${key} is not JSON`);
  }
  if (!Array.isArray(value) || !value.every((digest) => typeof digest === 'string' && DIGEST.test(digest))) {
    throw new Error(`${key} does not hold a list of digests`);
  }
  return value as string[];
}

/**
 * Where one set of the digests a seq's chunk references is stored (the blobs
 * feature), and the list stored there: `captures/<project>/<id>/refs/<seq>/<hex>.json`,
 * the digests sorted and each once, as JSON, and <hex> the SHA-256 of that
 * JSON, the object's bytes. A seq sent again with other references gets an
 * object of its own beside the first, and one sent again with the same
 * references lands on the same key with the same bytes, so that no refs
 * object is ever replaced by another list. Two uploads of a seq can overlap,
 * and whichever of them stores the seq's chunk or events last, the blobs
 * they refer to stay listed, which one object per seq that each upload
 * rewrote could not promise without a lock. It throws, as captureKey() does,
 * for a name that is not one.
 */
export function refsObject(project: string, id: string, seq: number, digests: string[]): { key: string; digests: string[] } {
  const listed = [...new Set(digests)].sort();
  const hex = createHash('sha256').update(JSON.stringify(listed)).digest('hex');
  return { key: captureKey(project, id, 'refs', pad(seq), `${hex}.json`), digests: listed };
}

/**
 * A storage failure that a client should retry after `retryAfter` seconds,
 * such as Vercel Blob's rate limit. The ingest route answers it with 503 and
 * Retry-After, where other failures are a 502.
 */
export class StorageBusy extends Error {
  retryAfter: number;
  constructor(retryAfter: number, cause?: unknown) {
    super(`storage is busy; retry in ${retryAfter} s`, { cause });
    this.retryAfter = retryAfter;
  }
}

/**
 * Whether `key` is a storage key as captureKey() builds them: under captures/,
 * with every segment a valid name. A key that is not one names one object and
 * reaches another once a path or a URL resolves its "." or ".." segment, so a
 * backend reads, lists and returns only keys that pass this. It applies to
 * keys that come back from a caller (chunkKeys hands them out) or from a
 * listing, where an earlier version may have stored such a key as sent.
 */
export function isStorageKey(key: string): boolean {
  const [root, ...rest] = key.split('/');
  return root === ROOT && rest.length > 0 && rest.every(isName);
}

/**
 * Newest first, by plain string (byte) order on the id. Deliberately not
 * localeCompare, which varies with the machine's locale: this order is part of
 * the protocol, since `?before=` pages against it and other implementations
 * must reproduce it. Ids are ASCII by construction, so code-unit order is byte
 * order.
 */
export const newestFirst = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);

/**
 * One page of a listing of meta.json paths: newest first, optionally only ids
 * strictly older than `before`, at most `limit`. Sorted on the id alone, which
 * keeps a mixed-project listing in time order rather than grouped by project.
 */
export function pageOf(metaPaths: string[], limit: number, before?: string | null): string[] {
  const idOf = (path: string) => path.split('/')[2] ?? '';
  const sorted = [...metaPaths].sort((a, b) => newestFirst(idOf(a), idOf(b)));
  return (before ? sorted.filter((p) => idOf(p) < before) : sorted).slice(0, limit);
}

/**
 * The rows of view=chunks, from one listing of a capture's objects (keys as
 * captureKey() builds them, with their sizes): each seq that has a chunk, in
 * seq order, with the size of its chunk, of its pages and of its events, 0
 * for one it does not have. All three are listed because view=chunk returns
 * all three: a seq re-sent with the same entries and more pages changes only
 * its pages object.
 */
export function chunkRows(objects: { pathname: string; size: number }[]): ChunkInfo[] {
  const chunks: ChunkInfo[] = [];
  const pages = new Map<number, number>();
  const events = new Map<number, number>();
  for (const { pathname, size } of objects) {
    // captures/<project>/<id>/<chunks|pages|events>/<seq>.json
    const parts = pathname.split('/');
    const seq = parts.length === 5 ? seqOf(pathname) : null;
    if (seq === null) continue;
    if (parts[3] === 'chunks') chunks.push({ seq, bytes: size, pages: 0, events: 0 });
    else if (parts[3] === 'pages') pages.set(seq, size);
    else if (parts[3] === 'events') events.set(seq, size);
  }
  return chunks
    .map((chunk) => ({ ...chunk, pages: pages.get(chunk.seq) ?? 0, events: events.get(chunk.seq) ?? 0 }))
    .sort((a, b) => a.seq - b.seq);
}

/**
 * The seqs that have events, in seq order, from a listing of a capture's
 * events/ objects (keys as captureKey() builds them).
 */
export function eventRows(objects: { pathname: string }[]): EventsKey[] {
  const rows: EventsKey[] = [];
  for (const { pathname } of objects) {
    const parts = pathname.split('/');
    const seq = parts.length === 5 && parts[3] === 'events' ? seqOf(pathname) : null;
    if (seq !== null) rows.push({ seq, key: pathname });
  }
  return rows.sort((a, b) => a.seq - b.seq);
}

export function harHeader(meta: CaptureMeta | null, pages: unknown[]) {
  return {
    version: '1.2',
    creator: { name: 'netcapture', version: '1.0.1', _protocol: PROTOCOL_VERSION },
    browser: { name: 'Chrome', version: meta?.userAgent ?? '' },
    pages,
    _capture: meta ?? undefined,
  };
}

/** A page is re-sent as its load timings arrive, so the last version wins. */
export function dedupePages(all: Record<string, unknown>[]): unknown[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const page of all) byId.set(String(page.id), page);
  return [...byId.values()].map(({ _tabId, _startTs, ...page }) => page);
}

/**
 * Rolls a flat listing of every object under the capture root into per-project
 * totals. A project exists exactly when something is stored under it: there is
 * no project registry, so this derivation is part of the protocol.
 */
export function summariseProjects(
  paths: { pathname: string; size: number }[],
): { project: string; captures: number; bytes: number; newest: string | null }[] {
  const byProject = new Map<string, { captures: Set<string>; bytes: number; newest: string | null }>();
  for (const blob of paths) {
    const [, project, id] = blob.pathname.split('/');
    if (!project || !id) continue;
    let row = byProject.get(project);
    if (!row) byProject.set(project, (row = { captures: new Set(), bytes: 0, newest: null }));
    row.captures.add(id);
    row.bytes += blob.size;
    // Ids lead with a timestamp, so the lexical maximum is the most recent.
    if (!row.newest || id > row.newest) row.newest = id;
  }
  return [...byProject.entries()]
    .map(([project, row]) => ({
      project,
      captures: row.captures.size,
      bytes: row.bytes,
      newest: row.newest,
    }))
    .sort((a, b) => newestFirst(a.newest ?? '', b.newest ?? ''));
}

/**
 * Whether stored bytes are gzip: they begin with its magic number, 1f 8b.
 * Neither JSON nor UTF-8 text can begin so (0x8b continues a character, and
 * 0x1f begins none), so a stored object is the gzip of its text when its
 * bytes begin so, and its text when they do not. Every read takes either
 * form, so that objects stored before compression at rest, or by a server
 * that stores them as they are, such as the reference server, mix freely
 * with compressed ones (docs/protocol.md, Storage layout).
 */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

const gunzipped = promisify(gunzip);
const gzipped = promisify(gzip);

/** The text of a stored object, from its bytes, gzipped or not. */
export async function storedText(bytes: Buffer): Promise<string> {
  return (isGzip(bytes) ? await gunzipped(bytes) : bytes).toString('utf8');
}

/** What is stored for a JSON value: its text, or with `compress` the gzip of it. */
export async function jsonAtRest(value: unknown, compress: boolean): Promise<string | Buffer> {
  const text = JSON.stringify(value);
  return compress ? gzipped(text) : text;
}

/**
 * What is stored for a blob: its gzip when `compress` asks for it, as the
 * application stores a blob uploaded as text, and its bytes otherwise. A blob
 * whose own bytes begin as gzip does, such as a body that is a gzip file, is
 * stored gzipped whatever `compress` says: a reader takes stored bytes that
 * begin so for the gzip of the blob, and would otherwise unpack it.
 */
export async function blobAtRest(bytes: Uint8Array, compress: boolean): Promise<Buffer> {
  return compress || isGzip(bytes) ? gzipped(bytes) : Buffer.from(bytes);
}

/**
 * A stored blob's bytes, as `source` reads them, unpacked from gzip when they
 * begin as gzip does: the stream of the bytes that were uploaded (see
 * blobAtRest()). The first bytes are read to tell, and given again first.
 * Destroying what it returns destroys `source`, whether or not it was read.
 */
export async function unpacked(source: Readable): Promise<Readable> {
  const pieces = source[Symbol.asyncIterator]();
  let head = Buffer.alloc(0);
  let ended = false;
  try {
    while (head.length < 2) {
      const step = await pieces.next();
      if (step.done) {
        ended = true;
        break;
      }
      head = Buffer.concat([head, step.value as Uint8Array]);
    }
  } catch (err) {
    source.destroy();
    throw err;
  }
  async function* rest(): AsyncGenerator<Uint8Array> {
    if (head.length) yield head;
    if (ended) return;
    for (;;) {
      const step = await pieces.next();
      if (step.done) return;
      yield step.value as Uint8Array;
    }
  }
  const bytes = Readable.from(rest(), { objectMode: false });
  // A stream destroyed before it is read never starts rest(), whose own end
  // would not then run: the source is let go of when this one closes.
  bytes.once('close', () => source.destroy());
  if (!isGzip(head)) return bytes;
  const out = createGunzip();
  // A failure of either ends the other, and the reader of `out` sees it.
  pipeline(bytes, out, () => {});
  return out;
}

/**
 * The JSON array a stored object holds, given its text, or [] for `null`, which
 * a store's read returns when there is no such object. Anything else throws,
 * text that is not JSON or not an array included: a chunk, pages or events
 * object is always written as an array, so a reader that took one it could
 * not read for an empty one would answer with a capture that only looks
 * complete, every later entry or event renumbered.
 */
export function storedArray(text: string | null, key: string): unknown[] {
  if (text === null) return [];
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw new Error(`${key} does not hold a JSON array`);
  return value;
}

/**
 * Reads chunks concurrently while yielding them in order. A long capture is
 * thousands of small objects and each read is a round trip, so reading them one
 * at a time is slow. A fixed window of reads stays in flight, which bounds the
 * memory a streaming caller holds to that window.
 *
 * A read that fails is thrown when its turn comes, and ends the generator.
 */
export async function* readInOrder<K, T>(
  keys: K[],
  read: (key: K) => Promise<T>,
  concurrency = 6,
): AsyncGenerator<T> {
  const start = (key: K) => {
    const pending = read(key);
    // A read can fail while it waits its turn, which may be long when the
    // client reads slowly. The await below reports it; until then it must
    // not count as an unhandled rejection, which ends the process.
    pending.catch(() => {});
    return pending;
  };
  const window: Promise<T>[] = [];
  let next = 0;
  while (next < keys.length && window.length < concurrency) window.push(start(keys[next++]!));
  while (window.length) {
    const value = await window.shift()!;
    if (next < keys.length) window.push(start(keys[next++]!));
    yield value;
  }
}
