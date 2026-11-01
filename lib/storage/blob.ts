// CaptureStore backed by Vercel Blob. A capture is a set of objects, not one
// file:
//
//   captures/<project>/<id>/meta.json          what this recording is
//   captures/<project>/<id>/chunks/000001.json a batch of HAR entries, as uploaded
//   captures/<project>/<id>/pages/000001.json  the navigations in that batch
//   captures/<project>/<id>/events/000001.json the page activity sent with it
//   captures/<project>/<id>/refs/000001/<hex>.json
//                                              the blobs a chunk sent as seq 1
//                                              references, one object for each
//                                              set sent (the blobs feature)
//   blobs/<project>/sha256/<hh>/<hex>          a blob of the project (the blobs feature)
//
// Chunking keeps a capture readable while it is still recording, limits a
// failed upload to one retry, and keeps reassembly a concatenation in sequence
// order rather than a parse. Everything is written with access:'private': a HAR
// holds live session cookies, so these objects must not be fetchable by URL.

import 'server-only';

import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

import { BlobNotFoundError, BlobServiceRateLimited, del, get, head, list, put } from '@vercel/blob';

import {
  BLOB_ROOT,
  blobAtRest,
  blobKey,
  blobOfKey,
  blobsPrefix,
  captureKey,
  chunkRows,
  dedupePages,
  eventRows,
  isRefsKey,
  isStorageKey,
  jsonAtRest,
  pad,
  pageOf,
  projectKey,
  readInOrder,
  refsList,
  refsObject,
  ROOT,
  StorageBusy,
  storedArray,
  storedText,
  sweepKey,
  sweepOfMark,
  summariseProjects,
  unpacked,
} from './shared';
import type { CaptureMeta, CaptureStore, HarEntry, ListedBlob, ProjectSummary } from './types';

// Every key and listing prefix is built by captureKey() or projectKey(), which
// refuse a name that is not one. A key is a string here, not a path, but the
// SDK puts it in a URL path to read it, and a URL resolves "." and ".."
// segments: captures/./acme-shop/chunks/000001.json would be written under
// one name and read as acme-shop's capture "chunks", and captures/../x read
// from outside captures/. A key that arrives from elsewhere, from a caller
// or a listing, is read only if it is one captureKey() could have built
// (isStorageKey). 1.0.0 stored keys with such segments as sent, and they are
// left out of every listing.
const dir = (project: string, id: string) => captureKey(project, id);
const metaPath = (project: string, id: string) => captureKey(project, id, 'meta.json');
const chunkPath = (project: string, id: string, seq: number) =>
  captureKey(project, id, 'chunks', `${pad(seq)}.json`);
const pagePath = (project: string, id: string, seq: number) =>
  captureKey(project, id, 'pages', `${pad(seq)}.json`);
const eventsPath = (project: string, id: string, seq: number) =>
  captureKey(project, id, 'events', `${pad(seq)}.json`);

async function readJson<T>(pathname: string): Promise<T | null> {
  if (!isStorageKey(pathname)) return null;
  try {
    // useCache:false: a capture is read while it is still recording, so a
    // cached listing or chunk would yield a truncated HAR.
    const result = await get(pathname, { access: 'private', useCache: false });
    if (!result || result.statusCode !== 200 || !result.stream) return null;
    return JSON.parse(await storedText(Buffer.from(await new Response(result.stream).arrayBuffer()))) as T;
  } catch (err) {
    const message = String(err);
    if (!/not found|404/i.test(message)) console.warn('[store] read failed:', pathname, message);
    return null;
  }
}

/**
 * An object's text, gzipped or not, or null when there is no such object. Unlike readJson(),
 * any other failure throws, so that a caller can tell "not stored" from
 * "could not be read".
 */
async function readText(pathname: string): Promise<string | null> {
  if (!isStorageKey(pathname)) return null;
  let result;
  try {
    result = await get(pathname, { access: 'private', useCache: false });
  } catch (err) {
    if (/not found|404/i.test(String(err))) return null;
    throw err;
  }
  if (!result) return null;
  if (result.statusCode !== 200 || !result.stream) throw new Error(`read ${pathname}: status ${result.statusCode}`);
  return storedText(Buffer.from(await new Response(result.stream).arrayBuffer()));
}

/**
 * A blob call's failure, as the route should answer it: Vercel Blob's rate
 * limit becomes StorageBusy, which the route answers with 503 and
 * Retry-After while it offers blobs, so that a client waits rather than
 * retries at once.
 */
function blobFailure(err: unknown): unknown {
  return err instanceof BlobServiceRateLimited ? new StorageBusy(Math.max(1, err.retryAfter || 1), err) : err;
}

/**
 * A failed get()'s error, as blobFailure() gives one. get() is a plain fetch
 * of the object rather than a call of the Blob API, and never throws
 * BlobServiceRateLimited: the store's 429 reaches it as a BlobError that
 * names the status ("Failed to fetch blob: 429 Too Many Requests"), with no
 * Retry-After, so the wait is a second.
 */
function readFailure(err: unknown): unknown {
  if (err instanceof Error && /\bFailed to fetch blob: 429\b/.test(err.message)) return new StorageBusy(1, err);
  return blobFailure(err);
}

// addRandomSuffix:false with allowOverwrite:true makes a write idempotent on
// its pathname, so a retried chunk replaces itself instead of adding a copy.
// With `compress`, the object is the gzip of the JSON, and says so in its
// type; a read tells the two forms apart by their bytes, not by the type.
// `cacheSeconds` is how long a read through the cache may be answered from
// it: 0 but for an object whose pathname names its bytes (BLOB_CACHE_SECONDS).
async function writeJson(pathname: string, value: unknown, compress = false, cacheSeconds = 0): Promise<void> {
  const data = await jsonAtRest(value, compress);
  try {
    await put(pathname, data, {
      access: 'private',
      contentType: compress ? 'application/gzip' : 'application/json',
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: cacheSeconds,
    });
  } catch (err) {
    throw blobFailure(err);
  }
}

/** Deletes objects of the upload route, failing as writeJson() does. */
async function remove(pathname: string): Promise<void> {
  try {
    await del(pathname);
  } catch (err) {
    throw blobFailure(err);
  }
}

/**
 * How long a blob, or a refs object, may be cached, in seconds. A blob's
 * address is the digest of its bytes, and a refs object's names the digest
 * of the list it holds, so what is stored at either never changes, and a
 * read the CDN answers costs no operation. Chunks, events and metadata,
 * which do change, are written with 0 and read past the cache.
 */
const BLOB_CACHE_SECONDS = 365 * 24 * 60 * 60;

/** How many lookups one `have` keeps in flight: Hobby allows about 20 a second. */
const HAVE_CONCURRENCY = 10;

async function listUnder(prefix: string) {
  const found: { pathname: string; size: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const blob of page.blobs) {
      if (isStorageKey(blob.pathname)) found.push({ pathname: blob.pathname, size: blob.size });
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return found.sort((a, b) => a.pathname.localeCompare(b.pathname));
}

/** One list() call, failing as writeJson() does. */
async function listed(options: { prefix: string; cursor?: string; limit: number }) {
  try {
    return await list(options);
  } catch (err) {
    throw blobFailure(err);
  }
}

/**
 * Where a listing goes on from, or null at its end. A listing that has more
 * and gives no cursor to it throws: taken for its end, it would leave out of
 * a walk what it did not show, and a sweep would free what those refs list.
 */
function nextOf(page: { hasMore: boolean; cursor?: string }): string | null {
  if (!page.hasMore) return null;
  if (!page.cursor) throw new Error('a listing has more and gives no cursor to it');
  return page.cursor;
}

/** The digests the refs object at `key` lists, read through the cache or past it, or null when that read finds none. */
async function refsAt(key: string, useCache: boolean): Promise<string[] | null> {
  let result;
  try {
    result = await get(key, { access: 'private', useCache });
  } catch (err) {
    if (err instanceof BlobNotFoundError || /not found|404/i.test(String(err))) return null;
    throw readFailure(err);
  }
  if (!result) return null;
  if (result.statusCode !== 200 || !result.stream) throw new Error(`read ${key}: status ${result.statusCode}`);
  return refsList(await storedText(Buffer.from(await new Response(result.stream).arrayBuffer())), key);
}

/**
 * How long a removal of a sweep waits from the sweep's mark, in seconds. An
 * operation under way when the mark was stored may still store references the
 * walk went past, and on Vercel it runs in a function of its own, which no
 * other can see or count. What bounds it is the time a function may run:
 * app/api/ingest/route.ts's maxDuration, 60 seconds, which has to stay below
 * this. The ten beyond it are for SWEEP_MARK_PUT_MS and the clocks of two
 * functions, which NTP keeps within a second or so of each other.
 */
const SWEEP_SETTLE = 70;

/** The longest the put of a mark may take for the time in it to count: part of what SWEEP_SETTLE has beyond maxDuration. */
const SWEEP_MARK_PUT_MS = 5000;

/** How many blobs one del() removes: as deleteCapture() removes a capture's objects. */
const DELETE_BATCH = 500;

export const blobStore: CaptureStore = {
  name: 'vercel-blob',

  async startCapture(meta) {
    const doc: CaptureMeta = { ...meta, status: 'recording' };
    await writeJson(metaPath(meta.project, meta.id), doc);
    return doc;
  },

  async writeChunk(project, id, seq, entries, pages, options) {
    await writeJson(chunkPath(project, id, seq), entries, Boolean(options?.compress));
    if (pages?.length) await writeJson(pagePath(project, id, seq), pages);
  },

  async writeEvents(project, id, seq, events, options) {
    const pathname = eventsPath(project, id, seq);
    // A delete of an object that is not stored succeeds, and costs no
    // operation that Vercel bills, so a seq sent without events needs no
    // listing first to find out whether it had some.
    if (events.length) await writeJson(pathname, events, Boolean(options?.compress));
    else await remove(pathname);
  },

  // One put, of an object no other list is ever written to: no read before
  // it, and no delete when a seq is sent again without references. Its key
  // names its bytes, so it may be cached as a blob is (readRefs()).
  async writeRefs(project, id, seq, digests) {
    if (!digests.length) return;
    const refs = refsObject(project, id, seq, digests);
    await writeJson(refs.key, refs.digests, false, BLOB_CACHE_SECONDS);
  },

  async finishCapture(project, id, patch) {
    const current = await readJson<CaptureMeta>(metaPath(project, id));
    if (!current) return null;
    const next: CaptureMeta = { ...current, ...patch, status: 'finished' };
    await writeJson(metaPath(project, id), next);
    return next;
  },

  // One head() for each digest, a simple operation, HAVE_CONCURRENCY at a
  // time: a hundred take about five seconds at Hobby's rate.
  async missingBlobs(project, digests) {
    const keys = digests.map((digest) => blobKey(project, digest));
    const present: boolean[] = [];
    const lookup = (key: string) =>
      head(key).then(
        () => true,
        (err) => {
          if (err instanceof BlobNotFoundError) return false;
          throw blobFailure(err);
        },
      );
    for await (const found of readInOrder(keys, lookup, HAVE_CONCURRENCY)) present.push(found);
    return digests.filter((_, i) => !present[i]);
  },

  // One put(), at the blob's final address: the route has checked the bytes
  // against the digest in memory, so nothing unchecked is ever stored there.
  async writeBlob(project, digest, bytes, options) {
    const key = blobKey(project, digest);
    const data = await blobAtRest(bytes, Boolean(options?.compress));
    try {
      await put(key, data, {
        access: 'private',
        contentType: 'application/octet-stream',
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: BLOB_CACHE_SECONDS,
      });
    } catch (err) {
      throw blobFailure(err);
    }
  },

  // Read through the cache: what is at a blob's address never changes, and
  // a read the CDN answers costs no operation (BLOB_CACHE_SECONDS). A blob
  // a sweep removed can be served for a short time after.
  async readBlob(project, digest) {
    const key = blobKey(project, digest);
    let result;
    try {
      result = await get(key, { access: 'private', useCache: true });
    } catch (err) {
      if (err instanceof BlobNotFoundError || /not found|404/i.test(String(err))) return null;
      throw readFailure(err);
    }
    if (!result) return null;
    if (result.statusCode !== 200 || !result.stream) throw new Error(`read ${key}: status ${result.statusCode}`);
    return unpacked(Readable.fromWeb(result.stream as WebReadableStream<Uint8Array>));
  },

  // Read through the cache, as a blob is: the bytes at a refs object's key
  // never change, so a cached copy is the same list, and a walk's reads cost
  // no operation once the CDN has them. The listing says which refs objects
  // there are, and a cached copy of one deleted since is never asked for.
  // A 404 from the cache says less: the same key can be put again, by a
  // capture deleted and imported again under its id, and a 404 kept from
  // before would drop the references of a live capture from the walk, so
  // an object is gone only when the store itself says so.
  async readRefs(key) {
    if (!isRefsKey(key)) throw new Error(`not a refs object: ${JSON.stringify(key)}`);
    return (await refsAt(key, true)) ?? refsAt(key, false);
  },

  // One list() call, an advanced operation, the page the service gives.
  async blobPage(project, cursor, limit) {
    const prefix = project === null ? `${BLOB_ROOT}/` : `${blobsPrefix(project)}sha256/`;
    const page = await listed({ prefix, cursor: cursor ?? undefined, limit });
    const blobs: ListedBlob[] = [];
    for (const blob of page.blobs) {
      const found = blobOfKey(blob.pathname);
      if (found) blobs.push({ ...found, size: blob.size, written: new Date(blob.uploadedAt).getTime() });
    }
    return { blobs, cursor: nextOf(page) };
  },

  // One list() call of the project's objects, of which the refs objects are
  // perhaps a third. It lists a thousand, more than a page reads, which costs
  // fewer advanced operations than listing as few as it reads, so one
  // listing can last two pages or more: the cursor is the service's for that
  // listing, and the last key read from it. A page goes on with the first
  // refs object after that key, by the keys and not by a position, because
  // a capture deleted between two pages moves what is listed after it, and
  // the key itself can go with it: this reads none twice and leaves none
  // out, and so never gives a cursor it gave before. It is listed again for
  // the next page because a cursor of the service's is all a page can leave
  // behind.
  async refsPage(project, cursor, limit, maxBytes) {
    const [at, after = ''] = (cursor ?? '').split('\n');
    const page = await listed({ prefix: `${projectKey(project)}/`, cursor: at || undefined, limit: 1000 });
    const refs = page.blobs.filter((blob) => isRefsKey(blob.pathname, project) && blob.pathname > after).sort((a, b) => (a.pathname < b.pathname ? -1 : 1));
    const within = (key: string) => `${at ?? ''}\n${key}`;
    const keys: string[] = [];
    let bytes = 0;
    for (const { pathname, size } of refs) {
      if (keys.length && (keys.length === limit || bytes + size > maxBytes)) return { keys, cursor: within(keys.at(-1)!), after: within };
      keys.push(pathname);
      bytes += size;
    }
    return { keys, cursor: nextOf(page), after: within };
  },

  // One put, an advanced operation, for each sweep. The time in the mark is
  // what readSweepMark() counts a wait from, and it was taken before the put,
  // so a put that took long leaves it behind the moment the mark landed: an
  // operation that began in between could outlast the wait. Such a mark is
  // not used: a client begins again, which replaces it.
  async writeSweepMark(project, sweep) {
    const key = sweepKey(project);
    const at = Date.now();
    try {
      await put(key, JSON.stringify({ sweep, at }), { access: 'private', contentType: 'application/json', addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 0 });
    } catch (err) {
      throw blobFailure(err);
    }
    if (Date.now() - at > SWEEP_MARK_PUT_MS) throw new StorageBusy(1);
  },

  // Past the cache: the mark is what says that nothing was written, and a
  // cached copy would still say so after a write removed it.
  async readSweepMark(project) {
    const key = sweepKey(project);
    let result;
    try {
      result = await get(key, { access: 'private', useCache: false });
    } catch (err) {
      if (err instanceof BlobNotFoundError || /not found|404/i.test(String(err))) return null;
      throw readFailure(err);
    }
    if (!result) return null;
    if (result.statusCode !== 200 || !result.stream) throw new Error(`read ${key}: status ${result.statusCode}`);
    const mark = sweepOfMark(await storedText(Buffer.from(await new Response(result.stream).arrayBuffer())));
    if (!mark) return null;
    const left = Math.ceil(SWEEP_SETTLE - (Date.now() - mark.at) / 1000);
    return { sweep: mark.sweep, unsettled: Math.min(Math.max(left, 0), SWEEP_SETTLE) };
  },

  // A delete of an object that is not stored succeeds and is not billed, as
  // for a seq sent without events, so every operation that can add a
  // reference can make this one, and no read that a write could land after.
  async clearSweep(project) {
    await remove(sweepKey(project));
  },

  // del() of an object that is not stored succeeds and says nothing of it,
  // and a head() of each digest would be a thousand reads a removal, so
  // this answers every digest as no longer stored, which it is
  // (docs/protocol.md, the sweep). A delete is not billed. A cached read of
  // a blob removed can still be served for a short time (view=blob).
  async removeBlobs(project, digests) {
    const keys = digests.map((digest) => blobKey(project, digest));
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      try {
        await del(keys.slice(i, i + DELETE_BATCH));
      } catch (err) {
        throw blobFailure(err);
      }
    }
    return [...digests];
  },

  async listCaptures(project, limit, before) {
    const all = await listUnder(project ? `${projectKey(project)}/` : `${ROOT}/`);
    const bytesByDir = new Map<string, number>();
    const metaPaths: string[] = [];
    for (const blob of all) {
      const parts = blob.pathname.split('/');
      if (parts.length < 4) continue;
      const key = parts.slice(0, 3).join('/');
      bytesByDir.set(key, (bytesByDir.get(key) ?? 0) + blob.size);
      if (blob.pathname.endsWith('/meta.json')) metaPaths.push(blob.pathname);
    }
    const metas = await Promise.all(pageOf(metaPaths, limit, before).map((p) => readJson<CaptureMeta>(p)));
    return metas
      .filter((m): m is CaptureMeta => Boolean(m))
      .map((m) => ({ ...m, bytes: bytesByDir.get(`${ROOT}/${m.project}/${m.id}`) ?? 0 }));
  },

  async listProjects(): Promise<ProjectSummary[]> {
    return summariseProjects(await listUnder(`${ROOT}/`));
  },

  async readMeta(project, id) {
    return readJson<CaptureMeta>(metaPath(project, id));
  },

  async readPages(project, id) {
    const blobs = await listUnder(`${dir(project, id)}/pages/`);
    const all: Record<string, unknown>[] = [];
    for (const blob of blobs) {
      all.push(...(storedArray(await readText(blob.pathname), blob.pathname) as Record<string, unknown>[]));
    }
    return dedupePages(all);
  },

  async chunkKeys(project, id) {
    return (await listUnder(`${dir(project, id)}/chunks/`)).map((b) => b.pathname);
  },

  async readChunk(key) {
    return storedArray(await readText(key), key) as HarEntry[];
  },

  async readChunkText(key) {
    return readText(key);
  },

  async eventKeys(project, id) {
    return eventRows(await listUnder(`${dir(project, id)}/events/`));
  },

  async readEvents(key) {
    return storedArray(await readText(key), key);
  },

  async readEventsText(key) {
    return readText(key);
  },

  async readSeqEvents(project, id, seq) {
    // Routes refuse any other seq; no key is built from one.
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    const pathname = eventsPath(project, id, seq);
    const text = await readText(pathname);
    return text === null ? null : storedArray(text, pathname);
  },

  async listChunks(project, id) {
    return chunkRows(await listUnder(`${dir(project, id)}/`));
  },

  async readStoredChunk(project, id, seq) {
    // Routes refuse any other seq; no key is built from one.
    if (!Number.isSafeInteger(seq) || seq < 1) return null;
    const entries = await readText(chunkPath(project, id, seq));
    if (entries === null) return null;
    const [pages, events] = await Promise.all([readText(pagePath(project, id, seq)), readText(eventsPath(project, id, seq))]);
    return { entries, pages, events };
  },

  async deleteCapture(project, id) {
    const blobs = await listUnder(`${dir(project, id)}/`);
    if (!blobs.length) return 0;
    for (let i = 0; i < blobs.length; i += 500) {
      await del(blobs.slice(i, i + 500).map((b) => b.pathname));
    }
    return blobs.length;
  },
};
