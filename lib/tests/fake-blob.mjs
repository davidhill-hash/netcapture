// A stand-in for @vercel/blob, for lib/tests/storage.test.mjs: the four calls
// lib/storage/blob.ts makes, over an in-memory map, each recording the
// pathname or prefix it was given.
//
// get() resolves its pathname the way the real SDK's request does: the SDK
// appends the pathname to the store's URL, and a URL resolves "." and ".."
// segments, so a pathname with one reads another object than it names.

/** Stored objects, by pathname. */
export const objects = new Map();
/** Every call made, in order: { fn, key }. */
export const calls = [];

const STORE = 'https://store.private.blob.vercel-storage.com/';

export async function put(pathname, body) {
  calls.push({ fn: 'put', key: pathname });
  objects.set(pathname, String(body));
  return { pathname, url: `${STORE}${pathname}` };
}

export async function get(pathname) {
  calls.push({ fn: 'get', key: pathname });
  const resolved = new URL(`${STORE}${pathname}`).pathname.slice(1);
  if (!objects.has(resolved)) throw new Error('BlobNotFoundError: The requested blob does not exist (404)');
  return { statusCode: 200, stream: new Blob([objects.get(resolved)]).stream() };
}

export async function list({ prefix = '' } = {}) {
  calls.push({ fn: 'list', key: prefix });
  const blobs = [...objects.entries()]
    .filter(([pathname]) => pathname.startsWith(prefix))
    .map(([pathname, text]) => ({ pathname, size: Buffer.byteLength(text) }));
  return { blobs, hasMore: false, cursor: undefined };
}

export async function del(pathnames) {
  for (const pathname of [pathnames].flat()) {
    calls.push({ fn: 'del', key: pathname });
    objects.delete(pathname);
  }
}
