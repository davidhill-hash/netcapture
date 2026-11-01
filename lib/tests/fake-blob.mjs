// A stand-in for @vercel/blob, for the tests in lib/tests: the calls
// lib/storage/blob.ts makes, over an in-memory map, each recording the
// pathname or prefix it was given, and the two error classes it tells apart.
//
// get() resolves its pathname the way the real SDK's request does: the SDK
// appends the pathname to the store's URL, and a URL resolves "." and ".."
// segments, so a pathname with one reads another object than it names.

import { createHash } from 'node:crypto';

/** Stored objects, by pathname: a string, or a Buffer for one put as bytes. */
export const objects = new Map();
/**
 * When each stored object was last put, by pathname, as the service's
 * `uploadedAt`: every put a later time than the one before, as two puts
 * of an object are told apart by it, and never later than the clock, as a
 * sweep compares it with the time it began. A test sets one to make an
 * object look uploaded long ago; an object stored without a put is listed
 * as uploaded at the epoch.
 */
export const uploadedAt = new Map();
/**
 * How many objects one list() call returns at most, whatever `limit` asks:
 * the service's page is a thousand. With `noCursor`, list() answers with
 * hasMore true and no cursor, which the service's types allow.
 */
export const listing = { pageSize: 1000, noCursor: false };
/** Every call made, in order: { fn, key }, and a put's options. */
export const calls = [];
/**
 * Errors get(), head(), put() and del() throw instead of doing their work, by
 * pathname, as the SDK throws when the service fails a request. A stored
 * object stays stored and listed. A BlobServiceRateLimited is what head()
 * and put() throw; get() throws what the SDK's get() throws for the same
 * 429 (see get()). Under `list:<prefix>`, the error list() throws for that
 * prefix, as the service fails a listing.
 */
export const failing = new Map();
/**
 * Pathnames the cache answers 404 for: a get() through it says the object is
 * not stored, though it is, and a get() past it reads it. The real cache keeps
 * a 404 for a while, which a put of the same key does not end at once.
 */
export const cachedAway = new Set();
/** How long head() takes, in milliseconds, and the most calls of it that were in flight at once. */
export const heads = { delay: 0, inFlight: 0, most: 0 };
/** The same for get() of a blob, an object under blobs/: how long it takes to answer, and the most in flight at once. */
export const blobGets = { delay: 0, inFlight: 0, most: 0 };
/**
 * `before`, when set, is awaited with { fn, key } at the start of every
 * call, before it does its work, so that a test can look at what is stored
 * between any two calls, and hold one back to order calls as it chooses.
 * `afterPut`, when set, is awaited with the pathname once a put has stored.
 */
export const hooks = { before: null, afterPut: null };

export class BlobError extends Error {
  constructor(message) {
    super(`Vercel Blob: ${message}`);
  }
}
/** What the SDK throws for a pathname that is not stored. */
export class BlobNotFoundError extends BlobError {
  constructor() {
    super('The requested blob does not exist');
  }
}
/** What it throws when the store is rate limited, with the seconds the service asked a client to wait. */
export class BlobServiceRateLimited extends BlobError {
  constructor(seconds) {
    super(`Too many requests please lower the number of concurrent requests${seconds ? ` - try again in ${seconds} seconds` : ''}.`);
    this.retryAfter = seconds ?? 0;
  }
}

/** What the SDK's get() throws when the service answers a read with 503. */
export const unavailable = () =>
  Object.assign(new Error('Vercel Blob: Failed to fetch blob: 503 Service Unavailable'), { name: 'BlobError' });
/** A read of an object that is not stored, as one deleted after it was listed. */
export const notFound = () => new Error('BlobNotFoundError: The requested blob does not exist (404)');

const STORE = 'https://store.private.blob.vercel-storage.com/';

/** The time of the last put, so that the next is later. */
let lastPut = 0;

export async function put(pathname, body, options) {
  calls.push({ fn: 'put', key: pathname, options });
  if (hooks.before) await hooks.before({ fn: 'put', key: pathname });
  if (failing.has(pathname)) throw failing.get(pathname);
  // A put in the same millisecond as the one before waits for the next.
  while (Date.now() <= lastPut) await new Promise((done) => setTimeout(done, 1));
  objects.set(pathname, typeof body === 'string' ? body : Buffer.from(body));
  lastPut = Date.now();
  uploadedAt.set(pathname, new Date(lastPut));
  await hooks.afterPut?.(pathname);
  return { pathname, url: `${STORE}${pathname}` };
}

export async function head(pathname) {
  calls.push({ fn: 'head', key: pathname });
  if (hooks.before) await hooks.before({ fn: 'head', key: pathname });
  heads.inFlight += 1;
  heads.most = Math.max(heads.most, heads.inFlight);
  try {
    if (heads.delay) await new Promise((done) => setTimeout(done, heads.delay));
    const resolved = new URL(`${STORE}${pathname}`).pathname.slice(1);
    if (failing.has(resolved)) throw failing.get(resolved);
    if (!objects.has(resolved)) throw new BlobNotFoundError();
    return { pathname: resolved, size: Buffer.byteLength(objects.get(resolved)), url: `${STORE}${resolved}` };
  } finally {
    heads.inFlight -= 1;
  }
}

export async function get(pathname, options) {
  calls.push({ fn: 'get', key: pathname, options });
  if (hooks.before) await hooks.before({ fn: 'get', key: pathname });
  const resolved = new URL(`${STORE}${pathname}`).pathname.slice(1);
  if (resolved.startsWith('blobs/')) {
    blobGets.inFlight += 1;
    blobGets.most = Math.max(blobGets.most, blobGets.inFlight);
    try {
      if (blobGets.delay) await new Promise((done) => setTimeout(done, blobGets.delay));
    } finally {
      blobGets.inFlight -= 1;
    }
  }
  if (failing.has(resolved)) {
    // The SDK's get() is a plain fetch of the object, not a call of the
    // Blob API, and never throws BlobServiceRateLimited: the store's 429
    // reaches it as a BlobError naming the status, with no Retry-After.
    const err = failing.get(resolved);
    throw err instanceof BlobServiceRateLimited ? new BlobError('Failed to fetch blob: 429 Too Many Requests') : err;
  }
  if (!objects.has(resolved) || (options?.useCache !== false && cachedAway.has(resolved))) throw notFound();
  return { statusCode: 200, stream: new Blob([objects.get(resolved)]).stream() };
}

/**
 * A page of the objects under `prefix`, by pathname, as the service lists
 * them: with their size, upload time and ETag, which is the same for the
 * same bytes, and a cursor to the next page when there is one.
 */
export async function list({ prefix = '', limit = 1000, cursor } = {}) {
  calls.push({ fn: 'list', key: prefix, cursor });
  if (hooks.before) await hooks.before({ fn: 'list', key: prefix, cursor });
  if (failing.has(`list:${prefix}`)) throw failing.get(`list:${prefix}`);
  const all = [...objects.keys()].filter((pathname) => pathname.startsWith(prefix)).sort();
  const from = cursor ? all.findIndex((pathname) => pathname > cursor) : 0;
  const page = (from === -1 ? [] : all.slice(from, from + Math.min(limit, listing.pageSize))).map((pathname) => {
    const bytes = objects.get(pathname);
    return {
      pathname,
      size: Buffer.byteLength(bytes),
      uploadedAt: uploadedAt.get(pathname) ?? new Date(0),
      etag: `"${createHash('md5').update(bytes).digest('hex')}"`,
    };
  });
  const last = page.at(-1)?.pathname;
  if (listing.noCursor) return { blobs: page, hasMore: true };
  const hasMore = last !== undefined && all.at(-1) !== last;
  return { blobs: page, hasMore, cursor: hasMore ? last : undefined };
}

export async function del(pathnames) {
  for (const pathname of [pathnames].flat()) {
    calls.push({ fn: 'del', key: pathname });
    if (hooks.before) await hooks.before({ fn: 'del', key: pathname });
    if (failing.has(pathname)) throw failing.get(pathname);
    objects.delete(pathname);
    uploadedAt.delete(pathname);
  }
}
