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
// write with 503 and Retry-After, keeps the blobs each chunk references,
// before the chunk, counting them in its reply, and stores chunks and events
// gzipped. Two uploads of one seq that overlap, split at every storage call,
// leave it listing every blob its stored chunk and events refer to.
// reference-server/tests/blobs.test.mjs checks the same of the application on
// the filesystem, over HTTP, with the feature listed there too.
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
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
const { chunkReferences } = await import('../blobs.ts');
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
/**
 * Where the route keeps one set of references a chunk sent as `seq` names:
 * refs/<seq>/<hex>.json in the capture, <hex> the SHA-256 of the object's
 * bytes, the digests sorted, as JSON (docs/protocol.md, Storage layout).
 */
const refsKeyOf = (seq, digests) =>
  `captures/${PROJECT}/${ID}/refs/${String(seq).padStart(6, '0')}/${createHash('sha256').update(JSON.stringify([...digests].sort())).digest('hex')}.json`;
/** The keys of a seq's refs objects, sorted. */
const refsUnder = (seq) => stored().filter((key) => key.startsWith(`captures/${PROJECT}/${ID}/refs/${String(seq).padStart(6, '0')}/`));
/** Every digest a seq's refs objects list, each once, sorted. */
const listedFor = (seq) => [...new Set(refsUnder(seq).flatMap((key) => JSON.parse(fakeBlob.objects.get(key))))].sort();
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

  // Each chunk with references also costs a refs write while blobs are
  // offered, and every op shares the store's rate: a chunk, its events or
  // its refs rate-limited is answered as a blob is.
  const busyWrites = [];
  for (const [what, key, payload] of [
    ['a chunk', chunkKey('chunks', 8), { op: 'chunk', seq: 8, entries: [], pages: [] }],
    ['its events', chunkKey('events', 9), { op: 'chunk', seq: 9, entries: [], pages: [], events: [{ id: 'e', kind: 'click', t: 1 }] }],
    ['its refs', refsKeyOf(10, [TEXT_DIGEST]), { op: 'chunk', seq: 10, entries: [referring(TEXT_DIGEST)], pages: [] }],
    ['a start', `captures/${PROJECT}/${ID}/meta.json`, { op: 'start' }],
  ]) {
    fakeBlob.failing.set(key, new fakeBlob.BlobServiceRateLimited(7));
    const reply = await ingest(payload);
    fakeBlob.failing.clear();
    busyWrites.push([what, reply.status, reply.headers.get('retry-after')]);
  }
  check("with blobs, the store's rate limit on any write is 503, with Retry-After", () =>
    assert.deepEqual(busyWrites, [['a chunk', 503, '7'], ['its events', 503, '7'], ['its refs', 503, '7'], ['a start', 503, '7']]));

  // A chunk's references: put before the chunk, with nothing read first, as
  // an object of their own, and counted in its reply. A seq sent again
  // keeps them: with the same references it puts the same object again, and
  // without any it touches none.
  const refs2 = refsKeyOf(2, [TEXT_DIGEST, sha(BINARY)]);
  let from = fakeBlob.calls.length;
  const withRefs = await ingest({ op: 'chunk', seq: 2, entries: [referring(TEXT_DIGEST), referring(sha(BINARY)), referring(TEXT_DIGEST)], pages: [] });
  const order = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  const refs = fakeBlob.objects.get(refs2);
  const storedChunk = fakeBlob.objects.get(chunkKey('chunks', 2));
  from = fakeBlob.calls.length;
  const same = await ingest({ op: 'chunk', seq: 2, entries: [referring(sha(BINARY)), referring(TEXT_DIGEST)], pages: [] });
  const sameCalls = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  from = fakeBlob.calls.length;
  const without = await ingest({ op: 'chunk', seq: 2, entries: [], pages: [] });
  const resent = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  const isRefs = (call) => call.includes(`/${ID}/refs/`);
  check('with blobs, the chunk is stored gzipped, and its refs as they are', () => {
    assert.ok(Buffer.isBuffer(storedChunk) && storedChunk[0] === 0x1f && storedChunk[1] === 0x8b, String(storedChunk).slice(0, 40));
    assert.deepEqual(JSON.parse(gunzipSync(storedChunk)), [referring(TEXT_DIGEST), referring(sha(BINARY)), referring(TEXT_DIGEST)]);
    assert.equal(typeof refs, 'string');
  });
  check("a chunk's reply counts the blobs it references, once each, and its refs are put first, at refs/<seq>/<the SHA-256 of their bytes>.json, with nothing read", () => {
    assert.deepEqual(withRefs.body, { ok: true, seq: 2, entries: 3, events: 0, refs: 2 });
    assert.equal(refs, JSON.stringify([TEXT_DIGEST, sha(BINARY)].sort()));
    // Around the refs, the two removals of a sweep's mark (lib/sweep.ts), and the chunk after them.
    const mark = `del blobs/${PROJECT}/sweep.json`;
    assert.deepEqual(order.slice(0, 3), [mark, `put ${refs2}`, mark], order.join(', '));
    assert.ok(order.indexOf(`put ${chunkKey('chunks', 2)}`) > 2, order.join(', '));
    assert.deepEqual(order.filter((call) => call.startsWith('get ')), [], order.join(', '));
  });
  check('a seq sent again with the same references puts the same refs object, and one sent without references touches none', () => {
    assert.equal(same.body?.refs, 2, JSON.stringify(same.body));
    assert.deepEqual(sameCalls.filter(isRefs), [`put ${refs2}`], sameCalls.join(', '));
    assert.deepEqual(without.body, { ok: true, seq: 2, entries: 0, events: 0, refs: 0 });
    assert.deepEqual(resent.filter(isRefs), [], resent.join(', '));
    assert.deepEqual(refsUnder(2), [refs2]);
  });

  // A seq sent again with other references, whose chunk is then not
  // stored: the chunk stored before still refers to what it did, so the seq
  // must list that still, beside the new ones. Once the new chunk is stored,
  // it lists both, each set in an object of its own, which no later write
  // replaces: the set a seq had can be the stored chunk's again, when an
  // upload of it that overlapped this one stores its chunk last.
  const [A, B] = [sha(Buffer.from('a')), sha(Buffer.from('b'))];
  await ingest({ op: 'chunk', seq: 7, entries: [referring(A)], pages: [] });
  fakeBlob.failing.set(chunkKey('chunks', 7), fakeBlob.unavailable());
  const failedResend = await ingest({ op: 'chunk', seq: 7, entries: [referring(B)], pages: [] });
  fakeBlob.failing.clear();
  const during = listedFor(7);
  from = fakeBlob.calls.length;
  const resend = await ingest({ op: 'chunk', seq: 7, entries: [referring(B)], pages: [] });
  const resendCalls = fakeBlob.calls.slice(from).map((c) => `${c.fn} ${c.key}`);
  const listedAfter = listedFor(7);
  check('a seq sent again whose chunk is not stored still lists the references of the chunk that is, and the new ones', () => {
    assert.equal(failedResend.status, 502, JSON.stringify(failedResend.body));
    assert.deepEqual(during, [A, B].sort());
  });
  check('and once its chunk is stored, both, each in an object of its own, the new one put before the chunk and nothing after it', () => {
    assert.equal(resend.body?.refs, 1, JSON.stringify(resend.body));
    assert.deepEqual(listedAfter, [A, B].sort());
    assert.deepEqual(refsUnder(7), [refsKeyOf(7, [A]), refsKeyOf(7, [B])].sort());
    assert.equal(resendCalls[1], `put ${refsKeyOf(7, [B])}`, resendCalls.join(', '));
    assert.equal(isRefs(resendCalls.at(-1)), false, resendCalls.join(', '));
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

// --- overlapping uploads of one seq ----------------------------------------------
// Two uploads of one seq can overlap: a resend races the original whose
// acknowledgement was lost, with other references when it carries more
// entries or bodies inline. Whichever upload's chunk and events end up
// stored, the seq's refs must list every blob they refer to, at every moment,
// or a sweep could free a blob that a stored chunk still needs. A run lets the
// first upload make its first `split` storage calls, holds the rest until the
// second upload has been answered, then lets them go, and looks at what is
// stored before every call and once both are answered. Every split is run,
// with either upload first, for a seq sent for the first time and for one
// stored before with references of its own.
{
  setting('policy,events,blobs');
  fakeBlob.objects.clear();
  const OVERLAP_ID = '20261028T000001Z-overlap';
  const SEQ = 4;
  const pad = (seq) => String(seq).padStart(6, '0');
  const keyOf = (dir) => `captures/${PROJECT}/${OVERLAP_ID}/${dir}/${pad(SEQ)}.json`;
  const parsed = (value) => {
    const bytes = Buffer.from(value);
    return JSON.parse((bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString('utf8'));
  };
  /**
   * The digests the seq's stored chunk and events refer to that no refs
   * object of the seq lists: one whose key below refs/ begins with the seq,
   * however it is named there.
   */
  const unlisted = () => {
    const stored = (key) => (fakeBlob.objects.has(key) ? parsed(fakeBlob.objects.get(key)) : []);
    const kept = new Set();
    for (const [key, value] of fakeBlob.objects) {
      if (key.startsWith(`captures/${PROJECT}/${OVERLAP_ID}/refs/${pad(SEQ)}`)) for (const digest of parsed(value)) kept.add(digest);
    }
    return chunkReferences(stored(keyOf('chunks')), stored(keyOf('events'))).filter((digest) => !kept.has(digest));
  };
  /** An upload of the seq whose entry and event each refer to a blob of `tag`'s own. */
  const upload = (tag) => {
    const [entryBlob, eventBlob] = ['entry', 'event'].map((what) => sha(Buffer.from(`${tag} ${what}`)));
    return {
      op: 'chunk',
      captureId: OVERLAP_ID,
      seq: SEQ,
      pages: [],
      entries: [referring(entryBlob)],
      events: [{ id: `${tag}.1`, kind: 'snapshot', t: 1, detail: { doc: referring(eventBlob).response.content } }],
    };
  };
  const who = new AsyncLocalStorage();

  async function overlap(first, second, split, prior) {
    fakeBlob.objects.clear();
    await ingest({ op: 'start', captureId: OVERLAP_ID });
    if (prior) await ingest(prior);
    let found = null;
    let made = 0;
    let holding;
    const held = new Promise((done) => (holding = done));
    let release;
    const released = new Promise((done) => (release = done));
    fakeBlob.hooks.before = async ({ fn, key }) => {
      const missing = unlisted();
      if (missing.length) found ??= `before ${fn} ${key}, ${missing.length} not listed`;
      if (who.getStore() !== 'first' || made++ < split) return;
      holding();
      await released;
    };
    try {
      const firstReply = who.run('first', () => ingest(first));
      const wasHeld = await Promise.race([firstReply.then(() => false), held.then(() => true)]);
      const secondReply = await who.run('second', () => ingest(second));
      release();
      const replies = [await firstReply, secondReply];
      const missing = unlisted();
      if (missing.length) found ??= `once both are answered, ${missing.length} not listed`;
      return { wasHeld, replies, found };
    } finally {
      fakeBlob.hooks.before = null;
    }
  }

  const [A, B, C] = ['a', 'b', 'c'].map(upload);
  const lost = [];
  const refused = [];
  /** Each state and order in which a run held the first upload back. */
  const heldIn = new Set();
  let runs = 0;
  for (const [state, prior] of [['a seq sent for the first time', null], ['a seq stored before', C]]) {
    for (const [first, second, order] of [[A, B, 'a first'], [B, A, 'b first']]) {
      for (let split = 0; split < 20; split += 1) {
        const run = await overlap(first, second, split, prior);
        runs += 1;
        for (const reply of run.replies) {
          if (reply.status !== 200 || reply.body?.refs !== 2) refused.push(`${state}, ${order}, split ${split}: ${reply.status} ${JSON.stringify(reply.body)}`);
        }
        if (run.found) lost.push(`${state}, ${order}, split ${split}: ${run.found}`);
        if (!run.wasHeld) break;
        heldIn.add(`${state}, ${order}`);
      }
    }
  }
  fakeBlob.objects.clear();
  check('two uploads of one seq with other references, overlapping at any point, are both stored and counted', () => {
    assert.deepEqual(refused, []);
    assert.equal(heldIn.size, 4, `the first upload was held back in ${[...heldIn].join('; ') || 'no run'}`);
  });
  check("at every moment of two overlapping uploads of one seq, its refs list every blob its stored chunk and events refer to", () =>
    assert.deepEqual(lost, [], `${lost.length} of ${runs} runs`));
}

console.log('ingest route');
console.log(results.join('\n'));
