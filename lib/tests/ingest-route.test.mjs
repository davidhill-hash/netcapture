// The application's upload route, app/api/ingest/route.ts, run in this
// process over Vercel Blob storage, with fake-blob.mjs in place of the SDK:
// what it offers there and what it stores, as NETCAPTURE_FEATURES asks.
//
//   node lib/tests/ingest-route.test.mjs
//
// On Vercel Blob the blobs feature is off unless the operator lists it, since
// it multiplies a recording's storage operations and a Hobby store that goes
// over its allowance is locked for 30 days. Off, the route answers its ops as
// ops it does not know, and stores what it stored before the feature; listed,
// it looks blobs up and stores them, answers the store's rate limit on any
// write with 503 and Retry-After, keeps the blobs each chunk references, before the chunk,
// counting them in its reply, and stores chunks and events gzipped.
// reference-server/tests/blobs.test.mjs checks the same of the application on
// the filesystem, over HTTP, with the feature listed there too.
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { gunzipSync, gzipSync } from 'node:zlib';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `ingest route: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
  );
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    if (specifier === '@vercel/blob') return { url: new URL('./fake-blob.mjs', import.meta.url).href, shortCircuit: true };
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const SECRET = 'test-secret';
process.env.NETCAPTURE_SECRET = SECRET;
// So that lib/store.ts picks the Vercel Blob backend.
delete process.env.NETCAPTURE_DIR;
delete process.env.NETCAPTURE_FEATURES;
delete process.env.VERCEL;

const { GET, POST } = await import('../../app/api/ingest/route.ts');
const fakeBlob = await import('./fake-blob.mjs');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the requests, then check. A promise
    // here would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the requests before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

// The route logs the failures it meets, which here are the point.
const logged = [];
console.error = (...args) => logged.push(args.map(String).join(' '));

const PROJECT = 'acme-shop';
const ID = '20261028T000000Z-ingest';
const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const TEXT = '{"note":"café","items":[1,2,3]}';
const TEXT_DIGEST = sha(Buffer.from(TEXT));
const BINARY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
const blobKeyOf = (digest) => `blobs/${PROJECT}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;

/** POST /api/ingest with `payload`, as the extension sends it. */
async function ingest(payload) {
  const res = await POST(
    new Request('http://127.0.0.1/api/ingest', {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify({ captureId: ID, project: PROJECT, ...payload })),
    }),
  );
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
const handshake = async () => (await GET()).json();
/** The features the route resolves for a NETCAPTURE_FEATURES setting, `undefined` for none. */
const setting = (value) => {
  if (value === undefined) delete process.env.NETCAPTURE_FEATURES;
  else process.env.NETCAPTURE_FEATURES = value;
};
const stored = () => [...fakeBlob.objects.keys()].sort();
const chunkKey = (dir, seq) => `captures/${PROJECT}/${ID}/${dir}/${String(seq).padStart(6, '0')}.json`;
/** An entry whose response body is the blob of `digest`. */
const referring = (digest) => ({ request: { method: 'GET', url: 'https://shop.example.com/app.js' }, response: { status: 200, content: { size: 12, _blob: { digest, bytes: 12 } } } });

// --- off, by default ------------------------------------------------------------
{
  setting(undefined);
  const caps = await handshake();
  const replies = [
    await ingest({ op: 'have', digests: [TEXT_DIGEST] }),
    await ingest({ op: 'blob', digest: TEXT_DIGEST, bytes: Buffer.byteLength(TEXT), text: TEXT }),
  ];
  check('Vercel Blob, NETCAPTURE_FEATURES unset: the handshake lists policy and events, and not blobs', () =>
    assert.deepEqual(caps.features, ['policy', 'events']));
  check('Vercel Blob, NETCAPTURE_FEATURES unset: have and blob are ops it does not know, and nothing is stored', () => {
    assert.deepEqual(replies.map((r) => [r.status, r.body]), [[400, { error: 'unknown op' }], [400, { error: 'unknown op' }]]);
    assert.deepEqual(stored(), []);
  });
  const from = fakeBlob.calls.length;
  const chunk = await ingest({ op: 'chunk', seq: 1, entries: [referring(TEXT_DIGEST)], pages: [] });
  const calls = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  check('Vercel Blob, NETCAPTURE_FEATURES unset: a chunk is stored as before, with no refs and no refs count', () => {
    assert.deepEqual(chunk.body, { ok: true, seq: 1, entries: 1, events: 0 });
    // Two objects, written together, in either order.
    assert.deepEqual(calls.sort(), [`del ${chunkKey('events', 1)}`, `put ${chunkKey('chunks', 1)}`]);
    assert.equal(fakeBlob.objects.get(chunkKey('chunks', 1)), JSON.stringify([referring(TEXT_DIGEST)]));
  });
  fakeBlob.failing.set(chunkKey('chunks', 2), new fakeBlob.BlobServiceRateLimited(7));
  const limited = await ingest({ op: 'chunk', seq: 2, entries: [], pages: [] });
  fakeBlob.failing.clear();
  check("Vercel Blob, NETCAPTURE_FEATURES unset: the store's rate limit on a chunk is a 502, as before blobs", () =>
    assert.deepEqual([limited.status, limited.body, limited.headers.get('retry-after')], [502, { error: 'ingest failed' }, null]));
  fakeBlob.objects.clear();
}

// --- listed ---------------------------------------------------------------------
{
  setting('policy,events,blobs');
  const caps = await handshake();
  const before = await ingest({ op: 'have', digests: [TEXT_DIGEST, sha(BINARY), TEXT_DIGEST] });
  const sentText = await ingest({ op: 'blob', digest: TEXT_DIGEST, bytes: Buffer.byteLength(TEXT), text: TEXT });
  const sentBinary = await ingest({ op: 'blob', digest: sha(BINARY), bytes: BINARY.length, data: BINARY.toString('base64') });
  const after = await ingest({ op: 'have', digests: [TEXT_DIGEST, sha(BINARY)] });
  const keys = stored();
  check('NETCAPTURE_FEATURES=policy,events,blobs: the handshake lists blobs', () => assert.deepEqual(caps.features, ['policy', 'events', 'blobs']));
  check('have reports what the project lacks, each digest once; blob stores it', () => {
    assert.deepEqual(before.body, { ok: true, missing: [TEXT_DIGEST, sha(BINARY)] });
    assert.deepEqual(sentText.body, { ok: true, digest: TEXT_DIGEST, bytes: Buffer.byteLength(TEXT) });
    assert.deepEqual(sentBinary.body, { ok: true, digest: sha(BINARY), bytes: BINARY.length });
    assert.deepEqual(after.body, { ok: true, missing: [] });
  });
  check('a text blob is stored gzipped at its address, and a binary one as its bytes', () => {
    assert.deepEqual(keys, [blobKeyOf(TEXT_DIGEST), blobKeyOf(sha(BINARY))].sort());
    assert.equal(gunzipSync(fakeBlob.objects.get(blobKeyOf(TEXT_DIGEST))).toString('utf8'), TEXT);
    assert.deepEqual(Buffer.from(fakeBlob.objects.get(blobKeyOf(sha(BINARY)))), BINARY);
  });

  const puts = fakeBlob.calls.filter((c) => c.fn === 'put').length;
  const claimed = sha(Buffer.from('never uploaded'));
  const mismatch = await ingest({ op: 'blob', digest: claimed, bytes: Buffer.byteLength(TEXT), text: TEXT });
  const malformed = await ingest({ op: 'have', digests: ['sha256:abc'] });
  check('a blob that does not hash to its digest is 400, and nothing is put', () => {
    assert.equal(mismatch.status, 400, JSON.stringify(mismatch.body));
    assert.equal(typeof mismatch.body.error, 'string');
    assert.equal(fakeBlob.calls.filter((c) => c.fn === 'put').length, puts);
  });
  check('a have that is not a list of digests is 400', () => assert.equal(malformed.status, 400, JSON.stringify(malformed.body)));

  // The store's rate limit, on a lookup and on a put.
  fakeBlob.failing.set(blobKeyOf(claimed), new fakeBlob.BlobServiceRateLimited(12));
  const busyHave = await ingest({ op: 'have', digests: [claimed] });
  const bytes = Buffer.from('never uploaded');
  fakeBlob.failing.set(blobKeyOf(sha(bytes)), new fakeBlob.BlobServiceRateLimited(3));
  const busyBlob = await ingest({ op: 'blob', digest: sha(bytes), bytes: bytes.length, text: 'never uploaded' });
  fakeBlob.failing.set(blobKeyOf(claimed), fakeBlob.unavailable());
  const failed = await ingest({ op: 'have', digests: [claimed] });
  fakeBlob.failing.clear();
  check("the store's rate limit is 503, with Retry-After in the header and the body", () => {
    assert.equal(busyHave.status, 503, JSON.stringify(busyHave.body));
    assert.equal(busyHave.headers.get('retry-after'), '12');
    assert.deepEqual(busyHave.body, { error: 'storage is busy', retryAfter: 12 });
    assert.equal(busyHave.headers.get('x-netcapture-protocol'), '1');
    assert.equal(busyBlob.status, 503, JSON.stringify(busyBlob.body));
    assert.equal(busyBlob.headers.get('retry-after'), '3');
  });
  check('any other failure of the store is 502', () => assert.deepEqual([failed.status, failed.body], [502, { error: 'ingest failed' }]));

  // Each chunk also costs a refs write while blobs are offered, and every op
  // shares the store's rate: a chunk, its events or its refs rate-limited
  // is answered as a blob is.
  const busyWrites = [];
  for (const [what, key, payload] of [
    ['a chunk', chunkKey('chunks', 8), { op: 'chunk', seq: 8, entries: [], pages: [] }],
    ['its events', chunkKey('events', 9), { op: 'chunk', seq: 9, entries: [], pages: [], events: [{ id: 'e', kind: 'click', t: 1 }] }],
    ['its refs', chunkKey('refs', 10), { op: 'chunk', seq: 10, entries: [referring(TEXT_DIGEST)], pages: [] }],
    ['a start', `captures/${PROJECT}/${ID}/meta.json`, { op: 'start' }],
  ]) {
    fakeBlob.failing.set(key, new fakeBlob.BlobServiceRateLimited(7));
    const reply = await ingest(payload);
    fakeBlob.failing.clear();
    busyWrites.push([what, reply.status, reply.headers.get('retry-after')]);
  }
  check("with blobs, the store's rate limit on any write is 503, with Retry-After", () =>
    assert.deepEqual(busyWrites, [['a chunk', 503, '7'], ['its events', 503, '7'], ['its refs', 503, '7'], ['a start', 503, '7']]));

  // A chunk's references: kept before the chunk, counted in its reply, and
  // removed only after a chunk sent again without them.
  let from = fakeBlob.calls.length;
  const withRefs = await ingest({ op: 'chunk', seq: 2, entries: [referring(TEXT_DIGEST), referring(sha(BINARY)), referring(TEXT_DIGEST)], pages: [] });
  const order = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  const refs = fakeBlob.objects.get(chunkKey('refs', 2));
  const storedChunk = fakeBlob.objects.get(chunkKey('chunks', 2));
  from = fakeBlob.calls.length;
  const without = await ingest({ op: 'chunk', seq: 2, entries: [], pages: [] });
  const resent = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  check('with blobs, the chunk is stored gzipped, and its refs as they are', () => {
    assert.ok(Buffer.isBuffer(storedChunk) && storedChunk[0] === 0x1f && storedChunk[1] === 0x8b, String(storedChunk).slice(0, 40));
    assert.deepEqual(JSON.parse(gunzipSync(storedChunk)), [referring(TEXT_DIGEST), referring(sha(BINARY)), referring(TEXT_DIGEST)]);
    assert.equal(typeof refs, 'string');
  });
  check("a chunk's reply counts the blobs it references, once each, and its refs are read, then put before it", () => {
    assert.deepEqual(withRefs.body, { ok: true, seq: 2, entries: 3, events: 0, refs: 2 });
    assert.deepEqual(JSON.parse(refs), [TEXT_DIGEST, sha(BINARY)].sort());
    assert.deepEqual(order.slice(0, 2), [`get ${chunkKey('refs', 2)}`, `put ${chunkKey('refs', 2)}`], order.join(', '));
    assert.ok(order.includes(`put ${chunkKey('chunks', 2)}`), order.join(', '));
  });
  check('a seq sent again without references has its refs removed, after the chunk is stored', () => {
    assert.deepEqual(without.body, { ok: true, seq: 2, entries: 0, events: 0, refs: 0 });
    assert.equal(resent.at(-1), `del ${chunkKey('refs', 2)}`, resent.join(', '));
    assert.ok(resent.indexOf(`put ${chunkKey('chunks', 2)}`) < resent.length - 1, resent.join(', '));
    assert.equal(fakeBlob.objects.has(chunkKey('refs', 2)), false);
  });

  // A seq sent again with other references, whose chunk is then not
  // stored: the chunk stored before still refers to what it did, so its
  // refs must list that still, beside the new ones, until the new chunk is.
  const [A, B] = [sha(Buffer.from('a')), sha(Buffer.from('b'))];
  await ingest({ op: 'chunk', seq: 7, entries: [referring(A)], pages: [] });
  fakeBlob.failing.set(chunkKey('chunks', 7), fakeBlob.unavailable());
  const failedResend = await ingest({ op: 'chunk', seq: 7, entries: [referring(B)], pages: [] });
  fakeBlob.failing.clear();
  const during = JSON.parse(fakeBlob.objects.get(chunkKey('refs', 7)));
  from = fakeBlob.calls.length;
  const resend = await ingest({ op: 'chunk', seq: 7, entries: [referring(B)], pages: [] });
  const resendCalls = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  const resent7 = JSON.parse(fakeBlob.objects.get(chunkKey('refs', 7)));
  check('a seq sent again whose chunk is not stored still lists the references of the chunk that is, and the new ones', () => {
    assert.equal(failedResend.status, 502, JSON.stringify(failedResend.body));
    assert.deepEqual(during, [A, B].sort());
  });
  check('and once its chunk is stored, only its own, written after the chunk', () => {
    assert.equal(resend.body?.refs, 1, JSON.stringify(resend.body));
    assert.deepEqual(resent7, [B]);
    assert.equal(resendCalls.at(-1), `put ${chunkKey('refs', 7)}`, resendCalls.join(', '));
  });

  // Listed alone, blobs is all that is offered.
  setting('blobs');
  const alone = await handshake();
  const eventRefs = await ingest({ op: 'chunk', seq: 3, entries: [], pages: [], events: [{ id: 'e', kind: 'snapshot', t: 1, detail: { doc: referring(TEXT_DIGEST).response.content } }] });
  check('NETCAPTURE_FEATURES=blobs: the handshake lists blobs alone', () => assert.deepEqual(alone.features, ['blobs']));
  check('without the events feature, events are not stored, and their references not counted', () => {
    assert.deepEqual(eventRefs.body, { ok: true, seq: 3, entries: 0, refs: 0 });
    assert.equal(fakeBlob.objects.has(chunkKey('events', 3)), false);
  });
}

console.log('ingest route');
console.log(results.join('\n'));
