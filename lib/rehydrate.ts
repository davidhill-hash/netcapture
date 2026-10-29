// What the reads of the `blobs` feature do with a blob's content
// (docs/protocol.md, Feature `blobs`, Reads). The reads that predate the
// feature give bodies whole: the HAR download and view=entry put the content
// of the blob an entry's response.content or request.postData refers to back
// in place, as its `text`, so that a client of release 1.0 reads every body,
// and view=search&blobs=on searches the text blobs hold. Pure but for the
// blobs they are handed: `open` reads one (CaptureStore.readBlob), so that
// they are tested on their own (lib/tests/rehydrate.test.mjs).
//
// A body is streamed from its blob into the response, never held whole, and
// the references under an event's detail are never put back: a reader of
// events reads them with view=blob.

import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import { referenceDigest } from './blobs';
import { BLOB_CSP } from './security-headers.mjs';

/** Opens a project's blob, as CaptureStore.readBlob does: its bytes, or null when the project has none at that digest. */
export type OpenBlob = (digest: string) => Promise<Readable | null>;

/** The most blobs one view=search&blobs=on reads. */
export const MAX_BLOB_SEARCHES = 200;

/**
 * The most bytes of blobs one view=search&blobs=on reads, by the `bytes`
 * their references give: 50 MB, which a storage that bills transfer, as
 * Vercel Blob does, and a search's time both bound. A blob is read no
 * further than its reference says, so a reference that says less than its
 * blob holds cannot take a search past it.
 */
export const MAX_BLOB_SEARCH_BYTES = 50_000_000;

/** How many entries' blobs, at most two each, a search reads ahead of the entry it tests. */
export const SEARCH_AHEAD = 3;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether a body's blob holds bytes its text gives in base64: a response's content says so by `encoding`, a request's postData by `_encoding`. */
export const isBase64 = (holder: Record<string, unknown>): boolean => holder.encoding === 'base64' || holder._encoding === 'base64';

/** A reference that a read puts back: where it is in its entry, the object, its digest and the bytes it says the blob holds, and how its text is written. */
export interface EntryReference {
  at: 'request' | 'response';
  member: 'postData' | 'content';
  holder: Record<string, unknown>;
  digest: string;
  bytes: number;
  base64: boolean;
}

/**
 * The references of an entry that reads put back, request.postData first:
 * references (referenceDigest()) in the two places a body is, and nowhere
 * else.
 */
export function entryReferences(entry: unknown): EntryReference[] {
  const found: EntryReference[] = [];
  if (!isObject(entry)) return found;
  for (const [at, member] of [
    ['request', 'postData'],
    ['response', 'content'],
  ] as const) {
    const parent = entry[at];
    const holder = isObject(parent) ? parent[member] : undefined;
    const digest = referenceDigest(holder);
    if (digest && isObject(holder)) found.push({ at, member, holder, digest, bytes: (holder._blob as { bytes: number }).bytes, base64: isBase64(holder) });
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
export async function* blobText(source: AsyncIterable<Uint8Array>, base64: boolean): AsyncGenerator<string> {
  if (base64) {
    let carry = Buffer.alloc(0);
    for await (const piece of source) {
      const bytes = carry.length ? Buffer.concat([carry, piece]) : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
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

/** How many blobs the HAR download opens ahead of the one it writes (rehydratedAll()). */
export const BLOBS_AHEAD = 4;

/** Destroys each of `sources` that is a stream. */
function destroyAll(sources: readonly (Readable | null | undefined)[]): void {
  for (const source of sources) source?.destroy();
}

/**
 * The blobs `refs` refer to (entryReferences()), opened in order: each a
 * stream of its bytes, or null for one the project lacks. A failure to open
 * one destroys those opened before it, and is thrown, so that a caller can
 * open an entry's blobs before it answers, and answer a storage that is busy
 * with its 503 rather than with a body broken off.
 */
export async function openSources(refs: readonly EntryReference[], open: OpenBlob): Promise<(Readable | null)[]> {
  const sources: (Readable | null)[] = [];
  try {
    for (const ref of refs) sources.push(await open(ref.digest));
    return sources;
  } catch (err) {
    destroyAll(sources);
    throw err;
  }
}

/**
 * An entry as JSON, piece by piece, with the content of each blob it refers
 * to put back as the reference's `text`, streamed from `sources`, the blobs
 * of `refs`, its references, as openSources() opens them, so that a body of
 * any size is never held whole. The reference keeps its `_blob`; one to a
 * blob the project lacks gains `_blobMissing: true` instead. The entry is
 * written with a marker in each text's place, which no entry can hold, and
 * the blob's text is written where the marker is. The sources are destroyed
 * once written, or when the reader stops.
 */
export async function* filled(entry: unknown, refs: readonly EntryReference[], sources: readonly (Readable | null)[]): AsyncGenerator<string> {
  try {
    let json: string;
    let markers: (string | null)[];
    do {
      const base = `netcapture-blob-${randomUUID()}`;
      markers = refs.map((_, i) => (sources[i] ? `"${base}-${i}"` : null));
      // A copy, member by member, with spread: a member named __proto__ stays one.
      let copy = entry as Record<string, unknown>;
      refs.forEach(({ at, member, holder }, i) => {
        const filled = markers[i] ? { ...holder, text: markers[i]!.slice(1, -1) } : { ...holder, _blobMissing: true };
        copy = { ...copy, [at]: { ...(copy[at] as Record<string, unknown>), [member]: filled } };
      });
      json = JSON.stringify(copy);
      // Again, in the unlikely event that the entry held a marker already.
    } while (markers.some((marker) => marker && json.indexOf(marker) !== json.lastIndexOf(marker)));
    const order = refs
      .map((_, i) => i)
      .filter((i) => markers[i])
      .sort((a, b) => json.indexOf(markers[a]!) - json.indexOf(markers[b]!));
    let from = 0;
    for (const i of order) {
      const at = json.indexOf(markers[i]!);
      yield `${json.slice(from, at)}"`;
      yield* blobText(sources[i]!, refs[i]!.base64);
      yield '"';
      from = at + markers[i]!.length;
    }
    yield json.slice(from);
  } finally {
    destroyAll(sources);
  }
}

/** An entry as JSON, piece by piece, as filled() writes it, its blobs opened first. */
export async function* rehydrated(entry: unknown, open: OpenBlob): AsyncGenerator<string> {
  const refs = entryReferences(entry);
  if (!refs.length) {
    yield JSON.stringify(entry);
    return;
  }
  yield* filled(entry, refs, await openSources(refs, open));
}

/**
 * `entries`, a chunk's, as the inside of a JSON array, piece by piece: each
 * written as rehydrated() writes it, with a comma between them. The blobs of
 * the entries after the one being written are opened while it is written, in
 * order, `ahead` at most opened and not yet written at any time, so that the
 * round trip a storage takes to open a blob overlaps the writing of others
 * rather than adding to it, and no more than a few blobs are held open. One
 * opened ahead is destroyed when the reader stops, or a read fails, before it
 * is written.
 */
export async function* rehydratedAll(entries: readonly unknown[], open: OpenBlob, ahead = BLOBS_AHEAD): AsyncGenerator<string> {
  const refs = entries.map(entryReferences);
  const digests = refs.flat().map((ref) => ref.digest);
  const opening: (Promise<Readable | null> | undefined)[] = [];
  let next = 0;
  let taken = 0;
  const topUp = () => {
    while (next < digests.length && next - taken < ahead) {
      const pending = open(digests[next]!);
      // A failure waits for its turn to be thrown, by the await below.
      pending.catch(() => {});
      opening[next++] = pending;
    }
  };
  try {
    for (let i = 0; i < entries.length; i++) {
      if (i) yield ',';
      const mine = refs[i]!;
      if (!mine.length) {
        yield JSON.stringify(entries[i]);
        continue;
      }
      const sources: (Readable | null)[] = [];
      try {
        for (let k = 0; k < mine.length; k++) {
          topUp();
          const pending = opening[taken]!;
          opening[taken++] = undefined;
          sources.push(await pending);
        }
      } catch (err) {
        destroyAll(sources);
        throw err;
      }
      topUp();
      yield* filled(entries[i], mine, sources);
    }
  } finally {
    for (let k = taken; k < next; k++) opening[k]?.then((source) => source?.destroy(), () => {});
  }
}

/**
 * Whether the text a blob holds has `needle`, given in lower case, whatever
 * the case of the text: read piece by piece, the end of each piece, as long
 * as the needle less one character, kept to be searched with the next, so
 * that a needle cut across two pieces is found. Null for a blob the project
 * lacks, and for one that holds more than `most` bytes, which is read no
 * further once it has.
 */
export async function blobHas(open: OpenBlob, digest: string, needle: string, most = Infinity): Promise<boolean | null> {
  const source = await open(digest);
  if (!source) return null;
  let length = 0;
  try {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const keep = needle.length - 1;
    let carry = '';
    const has = (text: string) => {
      if (text.toLowerCase().includes(needle)) return true;
      carry = keep ? text.slice(-keep) : '';
      // Not half a character either.
      if (/^[\udc00-\udfff]/.test(carry)) carry = text.slice(-keep - 1);
      return false;
    };
    for await (const piece of source) {
      length += (piece as Uint8Array).byteLength;
      if (length > most) return null;
      if (has(carry + decoder.decode(piece as Uint8Array, { stream: true }))) return true;
    }
    return has(carry + decoder.decode());
  } finally {
    source.destroy();
  }
}

/**
 * The headers of view=blob, besides the protocol's: bytes of no type, which
 * a browser saves rather than shows, and runs nothing of in a sandbox with
 * nothing allowed; and the digest, as Repr-Digest gives one, so that a
 * client can check what it was sent. The policy is the one next.config.mjs
 * gives such a response in place of a route's. Never cached, as no response
 * of the API is (RESPONSE_HEADERS): the secret is a header, and a browser's
 * cache keys a response on its URL, so a blob it kept would be given to a
 * request without the secret, and a Vary on the secret's header would have
 * the cache store the secret, or its hash, beside it.
 */
export function blobHeaders(digest: string): Record<string, string> {
  const hex = digest.slice('sha256:'.length);
  return {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${hex}"`,
    'Content-Security-Policy': BLOB_CSP,
    'Repr-Digest': `sha-256=:${Buffer.from(hex, 'hex').toString('base64')}:`,
  };
}
