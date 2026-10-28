// A stand-in for @vercel/blob, for the tests in lib/tests: the calls
// lib/storage/blob.ts makes, over an in-memory map, each recording the
// pathname or prefix it was given, and the two error classes it tells apart.
//
// get() resolves its pathname the way the real SDK's request does: the SDK
// appends the pathname to the store's URL, and a URL resolves "." and ".."
// segments, so a pathname with one reads another object than it names.

/** Stored objects, by pathname: a string, or a Buffer for one put as bytes. */
export const objects = new Map();
/** Every call made, in order: { fn, key }, and a put's options. */
export const calls = [];
/**
 * Errors get(), head() and put() throw instead of doing their work, by
 * pathname, as the SDK throws when the service fails a request. A stored
 * object stays stored and listed. A BlobServiceRateLimited is what head()
 * and put() throw; get() throws what the SDK's get() throws for the same
 * 429 (see get()).
 */
export const failing = new Map();
/** How long head() takes, in milliseconds, and the most calls of it that were in flight at once. */
export const heads = { delay: 0, inFlight: 0, most: 0 };
/** The same for get() of a blob, an object under blobs/: how long it takes to answer, and the most in flight at once. */
export const blobGets = { delay: 0, inFlight: 0, most: 0 };
/**
 * `before`, when set, is awaited with { fn, key } at the start of every
 * call, before it does its work, so that a test can look at what is stored
 * between any two calls, and hold one back to order calls as it chooses.
 */
export const hooks = { before: null };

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

export async function put(pathname, body, options) {
  calls.push({ fn: 'put', key: pathname, options });
  if (hooks.before) await hooks.before({ fn: 'put', key: pathname });
  if (failing.has(pathname)) throw failing.get(pathname);
  objects.set(pathname, typeof body === 'string' ? body : Buffer.from(body));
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
  if (!objects.has(resolved)) throw notFound();
  return { statusCode: 200, stream: new Blob([objects.get(resolved)]).stream() };
}

export async function list({ prefix = '' } = {}) {
  calls.push({ fn: 'list', key: prefix });
  if (hooks.before) await hooks.before({ fn: 'list', key: prefix });
  const blobs = [...objects.entries()]
    .filter(([pathname]) => pathname.startsWith(prefix))
    .map(([pathname, text]) => ({ pathname, size: Buffer.byteLength(text) }));
  return { blobs, hasMore: false, cursor: undefined };
}

export async function del(pathnames) {
  for (const pathname of [pathnames].flat()) {
    calls.push({ fn: 'del', key: pathname });
    if (hooks.before) await hooks.before({ fn: 'del', key: pathname });
    objects.delete(pathname);
  }
}
