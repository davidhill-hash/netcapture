// The blobs feature's report and sweep in the application, over Vercel Blob
// storage, with fake-blob.mjs in place of the SDK: app/api/captures/route.ts
// with view=blobs, and lib/sweep.ts, which it runs, with blobs uploaded and
// referred to through app/api/ingest/route.ts as a client sends them.
//
//   node lib/tests/blob-sweep.test.mjs
//
// A sweep lists the project's objects, reads every refs object the listing
// names, and lists the project again immediately before it removes the
// blobs it chose. The fake SDK calls a hook before every call, so that a
// write is made to land exactly between the two listings, where on the
// filesystem reference-server/tests/blob-sweep.test.mjs holds the sweep with
// a FIFO: a chunk, a start, a finish, a blob uploaded, the chosen blob
// uploaded again, each must leave every blob in place and answer 409; a
// capture deleted meanwhile must not. The listings are paged, as the
// service pages them, refs objects, whose keys name their bytes, are read
// through the cache, and the store's
// rate limit is answered with 503 and Retry-After, with nothing removed.
// reference-server/tests/blob-sweep.test.mjs runs the same report and sweep
// over HTTP against the application on the filesystem.
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { gzipSync } from 'node:zlib';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `blob sweep: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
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

const ingestRoute = await import('../../app/api/ingest/route.ts');
const capturesRoute = await import('../../app/api/captures/route.ts');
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

const DAY = 86_400;
const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const blobKeyOf = (project, digest) => `blobs/${project}/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`;
const setting = (value) => {
  if (value === undefined) delete process.env.NETCAPTURE_FEATURES;
  else process.env.NETCAPTURE_FEATURES = value;
};

/** POST /api/ingest with `payload`, gzipped, as a client sends it. */
async function ingest(payload) {
  const res = await ingestRoute.POST(
    new Request('http://127.0.0.1/api/ingest', {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify(payload)),
    }),
  );
  return { status: res.status, body: await res.json().catch(() => null) };
}
/** GET or DELETE /api/captures?<query>, with the secret unless `secret` is null. */
async function captures(method, query, secret = SECRET) {
  const route = method === 'GET' ? capturesRoute.GET : capturesRoute.DELETE;
  const res = await route(new Request(`http://127.0.0.1/api/captures?${query}`, { method, headers: secret ? { 'x-netcapture-secret': secret } : {} }));
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
/** Every page of a walk of view=blobs, `query` after the view, or the first refusal; `between` runs after each page but the last. */
async function walk(query, between) {
  const pages = [];
  let res;
  do {
    const cursor = pages.at(-1)?.cursor;
    res = await captures('GET', `view=blobs${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (res.status !== 200) return { ...res, pages };
    pages.push(res.body);
    if (res.body.cursor) await between?.(pages.length);
  } while (res.body.cursor);
  return { ...res, pages };
}
/** What a client makes of a whole walk of `project`: the digests its captures refer to joined with its blobs. */
async function report(project, grace = DAY) {
  const walked = await walk(`&project=${project}`);
  if (walked.status !== 200) return walked;
  const bytes = (blobs) => blobs.reduce((sum, blob) => sum + blob.bytes, 0);
  const blobs = walked.pages.flatMap((page) => page.blobs);
  const refs = new Set(walked.pages.flatMap((page) => page.refs));
  const unreferenced = blobs.filter((blob) => !refs.has(blob.digest));
  const removable = unreferenced.filter((blob) => blob.age >= grace);
  return {
    ...walked,
    body: {
      project,
      blobs: blobs.length,
      bytes: bytes(blobs),
      referenced: blobs.length - unreferenced.length,
      unreferenced: unreferenced.length,
      unreferencedBytes: bytes(unreferenced),
      grace,
      removable: removable.length,
      removableBytes: bytes(removable),
    },
  };
}
/** Every project that has blobs, its rows of every page added up. */
async function totals() {
  const walked = await walk('');
  const rows = new Map();
  for (const { project, blobs, bytes } of walked.pages.flatMap((page) => page.projects ?? [])) {
    const row = rows.get(project) ?? { project, blobs: 0, bytes: 0 };
    rows.set(project, { project, blobs: row.blobs + blobs, bytes: row.bytes + bytes });
  }
  return [...rows.values()];
}
/**
 * A sweep, begun once the clock has passed the millisecond the last write
 * was made in: one begun in that millisecond takes the write for one made
 * while it runs, as a store's time is no finer.
 */
async function sweep(project, grace) {
  const now = Date.now();
  while (Date.now() === now) await new Promise((done) => setTimeout(done, 1));
  return captures('DELETE', `view=blobs&project=${project}${grace === undefined ? '' : `&grace=${grace}`}`);
}

/** Uploads `bytes` to `project` as a blob, as text, or as data with `asData`, and returns its digest. */
async function upload(project, bytes, { asData = false } = {}) {
  const digest = sha(bytes);
  const reply = await ingest({
    op: 'blob',
    captureId: 'sweep-uploads',
    project,
    digest,
    bytes: bytes.length,
    ...(asData ? { data: bytes.toString('base64') } : { text: bytes.toString('utf8') }),
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return digest;
}
/** Which of `digests` the project lacks, by `have`. */
async function have(project, digests) {
  const reply = await ingest({ op: 'have', captureId: 'sweep-uploads', project, digests });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body.missing;
}
/** Makes a blob look uploaded `seconds` ago. */
const age = (project, digest, seconds) => fakeBlob.uploadedAt.set(blobKeyOf(project, digest), new Date(Date.now() - seconds * 1000));
/** Its stored size, gzipped or not. */
const storedSize = (project, digest) => Buffer.byteLength(fakeBlob.objects.get(blobKeyOf(project, digest)));
const content = (name) => Buffer.from(`${name} `.padEnd(3000, name.slice(0, 1)), 'utf8');
const start = (project, id) => ingest({ op: 'start', captureId: id, project, label: 'sweep', startedAt: new Date().toISOString() });
const finish = (project, id) => ingest({ op: 'finish', captureId: id, project, entries: 1, chunks: 1 });
const entry = (n, digest, bytes) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 28, 12, 0, n)).toISOString(),
  request: { method: 'GET', url: `https://shop.example.com/assets/${n}.js`, headers: [] },
  response: { status: 200, headers: [], content: digest ? { size: bytes, mimeType: 'application/javascript', _blob: { digest, bytes } } : { size: 2, text: 'hi' } },
});
const chunk = (project, id, seq, entries, events) => ingest({ op: 'chunk', captureId: id, project, seq, entries, pages: [], ...(events ? { events } : {}) });
/** The calls the fake SDK saw from `from` on, as "fn key". */
const callsSince = (from) => fakeBlob.calls.slice(from).map((call) => `${call.fn} ${call.key}`);

// --- without the feature ---------------------------------------------------------
{
  setting(undefined);
  const caps = await (await ingestRoute.GET()).json();
  const from = fakeBlob.calls.length;
  const listed = await captures('GET', 'view=blobs&project=acme-shop');
  const deleted = await captures('DELETE', 'view=blobs&project=acme-shop');
  check('Vercel Blob, NETCAPTURE_FEATURES unset: the handshake lists no view=blobs', () => assert.ok(!caps.views.includes('blobs'), JSON.stringify(caps.views)));
  check('Vercel Blob, NETCAPTURE_FEATURES unset: GET view=blobs is the listing, and DELETE view=blobs a delete without an id: 400', () => {
    assert.ok(listed.status === 200 && Array.isArray(listed.body.captures), JSON.stringify(listed.body));
    assert.equal(deleted.status, 400);
    assert.ok(!callsSince(from).some((call) => call.includes('blobs/')), callsSince(from).join(', '));
  });
}

setting('policy,events,blobs');
const caps = await (await ingestRoute.GET()).json();
check('Vercel Blob, blobs listed: the handshake lists view=blobs beside view=blob', () => assert.ok(caps.views.includes('blob') && caps.views.includes('blobs'), JSON.stringify(caps.views)));

// --- the report and a sweep ------------------------------------------------------
const P = 'acme-shop';
const Q = 'blog';
const A = '20261028T120000Z-sweep';
const B = { r1: content('r1'), r2: content('r2'), u1: content('u1'), u2: content('u2') };
const D = {};
for (const [name, bytes] of Object.entries(B)) D[name] = await upload(P, bytes, { asData: name === 'r2' });
await upload(Q, B.u1);
age(P, D.u1, 2 * DAY);
age(Q, D.u1, 2 * DAY);
await start(P, A);
await chunk(P, A, 1, [entry(0, D.r1, B.r1.length)]);
await chunk(P, A, 2, [entry(1)], [{ id: 'e.1', kind: 'snapshot', t: 1, detail: { doc: { _blob: { digest: D.r2, bytes: B.r2.length } } } }]);
const size = Object.fromEntries(Object.keys(B).map((name) => [name, storedSize(P, D[name])]));
check('text blobs are stored gzipped, so that their stored size is what the report adds up', () => assert.ok(size.r1 < B.r1.length && size.r2 === B.r2.length, JSON.stringify(size)));

{
  const from = fakeBlob.calls.length;
  const r = await report(P);
  const refsReads = fakeBlob.calls.slice(from).filter((call) => call.fn === 'get');
  check('the report of a project counts its blobs, those its captures refer to, and those a sweep would remove, by their stored size', () => {
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.headers.get('x-netcapture-protocol'), '1');
    assert.deepEqual(r.body, {
      project: P,
      blobs: 4,
      bytes: size.r1 + size.r2 + size.u1 + size.u2,
      referenced: 2,
      unreferenced: 2,
      unreferencedBytes: size.u1 + size.u2,
      grace: DAY,
      removable: 1,
      removableBytes: size.u1,
    });
  });
  check('the report reads every refs object through the cache, and no blob: a refs object is written to be cached, as its key names its bytes', () => {
    assert.ok(refsReads.length === 2 && refsReads.every((call) => call.key.includes('/refs/') && call.options?.useCache === true), JSON.stringify(refsReads));
    const puts = fakeBlob.calls.filter((call) => call.fn === 'put' && call.key.startsWith(`captures/${P}/${A}/`));
    const refsPuts = puts.filter((call) => call.key.includes('/refs/'));
    assert.ok(refsPuts.length === 2 && refsPuts.every((call) => call.options?.cacheControlMaxAge >= 30 * DAY), JSON.stringify(refsPuts));
    assert.ok(puts.filter((call) => !call.key.includes('/refs/')).every((call) => call.options?.cacheControlMaxAge === 0), JSON.stringify(puts));
  });
  check('the report removes nothing', () => assert.ok(!callsSince(from).some((call) => call.startsWith('del ')), callsSince(from).join(', ')));
  const r0 = await report(P, 0);
  check('with grace=0 the report counts every unreferenced blob as one a sweep would remove', () => assert.deepEqual([r0.body.removable, r0.body.removableBytes], [2, size.u1 + size.u2]));
  const all = await captures('GET', 'view=blobs');
  check('without a project, a page lists every project that has blobs, by name, one with no capture included', () =>
    assert.deepEqual(all.body, { projects: [{ project: P, blobs: 4, bytes: size.r1 + size.r2 + size.u1 + size.u2 }, { project: Q, blobs: 1, bytes: storedSize(Q, D.u1) }] }));
}

{
  // Listed a page of two objects at a time, the report and the sweep read every page.
  fakeBlob.listing.pageSize = 2;
  const paged = await report(P);
  const all = await totals();
  const from = fakeBlob.calls.length;
  const s1 = await sweep(P);
  const sweepLists = fakeBlob.calls.slice(from).filter((call) => call.fn === 'list');
  fakeBlob.listing.pageSize = 1000;
  check('listed in pages, the report and the totals count every object', () => {
    assert.deepEqual([paged.body.blobs, paged.body.referenced, paged.body.removable], [4, 2, 1]);
    assert.deepEqual(all.map((row) => row.blobs), [4, 1]);
  });
  check('a sweep removes the unreferenced blobs uploaded more than a day ago, and keeps the rest', () =>
    assert.deepEqual(s1.body, { ok: true, removed: 1, bytes: size.u1, kept: 3, keptBytes: size.r1 + size.r2 + size.u2 }));
  check('... after listing the project twice, each listing to its last page', () => assert.ok(sweepLists.filter((call) => call.cursor).length >= 4, JSON.stringify(sweepLists)));
}
{
  const missing = await have(P, Object.values(D));
  const inQ = await have(Q, [D.u1]);
  check('... have then reports the blob it removed missing, and the same bytes in another project present', () => {
    assert.deepEqual(missing, [D.u1]);
    assert.deepEqual(inQ, []);
  });
  const s2 = await sweep(P, 0);
  const left = await have(P, [D.r1, D.r2, D.u2]);
  check('a sweep with grace=0 removes every blob no capture refers to, however new, and keeps those its entries and events refer to', () => {
    assert.deepEqual(s2.body, { ok: true, removed: 1, bytes: size.u2, kept: 2, keptBytes: size.r1 + size.r2 });
    assert.deepEqual(left, [D.u2]);
  });
}

{
  const refused = [];
  const from = fakeBlob.calls.length;
  for (const [method, query] of [
    ['GET', 'view=blobs&project=..'],
    ['GET', `view=blobs&project=${P}&limit=0`],
    ['GET', `view=blobs&project=${P}&limit=1e3`],
    ['GET', `view=blobs&project=${P}&cursor=not-a-cursor`],
    ['GET', `view=blobs&cursor=${Buffer.from(JSON.stringify({ project: P, walk: 'blobs', at: null })).toString('base64url')}`],
    ['GET', `view=blobs&project=${P}&cursor=${Buffer.from(JSON.stringify({ project: Q, walk: 'blobs', at: null })).toString('base64url')}`],
    ['DELETE', 'view=blobs'],
    ['DELETE', 'view=blobs&project=.'],
    ['DELETE', `view=blobs&project=${P}&grace=`],
  ]) {
    const res = await captures(method, query);
    if (res.status !== 400) refused.push(`${method} ${query}: ${res.status}`);
  }
  const unauthorized = await captures('DELETE', `view=blobs&project=${P}`, null);
  check('a page or a sweep with a project made only of dots, a page with a malformed limit or cursor, or the cursor of another walk, and a sweep with a malformed grace or without a project, are 400, before any storage call', () => {
    assert.deepEqual(refused, []);
    assert.deepEqual(callsSince(from), []);
  });
  check('a sweep without the secret is 401', () => assert.equal(unauthorized.status, 401));
}

// --- what one page costs -------------------------------------------------------------
{
  // 450 refs objects, beside as many chunks, in seven captures. However many
  // the project holds, one page makes one listing and reads at most 200.
  const R = 'refs-pages';
  const pad = (n) => String(n).padStart(6, '0');
  const listed = [];
  for (let n = 0; n < 450; n++) {
    const digest = sha(`refs page ${n}`);
    const id = `20261028T19000${n % 7}Z-pages`;
    fakeBlob.objects.set(`captures/${R}/${id}/refs/${pad(n + 1)}/${sha(`refs file ${n}`).slice(7)}.json`, JSON.stringify([digest]));
    fakeBlob.objects.set(`captures/${R}/${id}/chunks/${pad(n + 1)}.json`, '[]');
    listed.push(digest);
  }
  const costs = [];
  let from = fakeBlob.calls.length;
  const walked = await walk(`&project=${R}`, () => {
    costs.push(fakeBlob.calls.slice(from));
    from = fakeBlob.calls.length;
  });
  costs.push(fakeBlob.calls.slice(from));
  const reached = walked.pages.flatMap((page) => page.refs);
  check('a page of a walk makes one listing and reads at most 200 refs objects, however many the project holds', () => {
    assert.equal(walked.status, 200, JSON.stringify(walked.body));
    for (const calls of costs) {
      assert.equal(calls.filter((call) => call.fn === 'list').length, 1, calls.map((call) => call.fn).join());
      assert.ok(calls.filter((call) => call.fn === 'get').length <= 200);
      assert.equal(calls.filter((call) => !['list', 'get'].includes(call.fn)).length, 0);
    }
  });
  check('... and the pages between them reach every refs object, each once', () => assert.deepEqual([...reached].sort(), [...listed].sort()));

  // A listing holds more refs objects than a page reads, so the next page
  // lists it again: a capture deleted between the two moves what is listed.
  const ids = [...new Set([...fakeBlob.objects.keys()].filter((key) => key.startsWith(`captures/${R}/`)).map((key) => key.split('/')[2]))].sort();
  const removeCapture = (id) => {
    for (const key of [...fakeBlob.objects.keys()]) if (key.startsWith(`captures/${R}/${id}/`)) fakeBlob.objects.delete(key);
  };
  const lostFirst = ids[0];
  const kept = await walk(`&project=${R}`, (page) => {
    if (page === 2) removeCapture(lostFirst);
  });
  const afterDelete = new Set(kept.pages.flatMap((page) => page.refs));
  const survivors = [...fakeBlob.objects.keys()].filter((key) => key.includes('/refs/')).filter((key) => key.startsWith(`captures/${R}/`));
  const wanted = survivors.map((key) => JSON.parse(fakeBlob.objects.get(key))[0]);
  check('a capture deleted between two pages leaves no refs object of another capture unread', () => assert.deepEqual(wanted.filter((digest) => !afterDelete.has(digest)), []));

  // The last key a page read goes with its capture: the listing is read
  // again from its start, which reads some twice and leaves none out.
  const before = walked.pages.length;
  const lastRead = await walk(`&project=${R}`, (page) => {
    if (page !== 2) return;
    for (const id of ids.slice(1, 4)) removeCapture(id);
  });
  const stillThere = [...fakeBlob.objects.keys()].filter((key) => key.startsWith(`captures/${R}/`) && key.includes('/refs/')).map((key) => JSON.parse(fakeBlob.objects.get(key))[0]);
  const seen = new Set(lastRead.pages.flatMap((page) => page.refs));
  check('a capture deleted with the last refs object a page read leaves none of the others unread', () => {
    assert.ok(before > 0);
    assert.deepEqual(stillThere.filter((digest) => !seen.has(digest)), []);
  });
  for (const id of ids) removeCapture(id);
}

// --- failures: nothing removed -------------------------------------------------------
{
  const U = await upload(P, content('failures'));
  const refsKey = [...fakeBlob.objects.keys()].find((key) => key.startsWith(`captures/${P}/${A}/refs/000001/`));
  const from = fakeBlob.calls.length;
  fakeBlob.failing.set(`list:captures/${P}/`, new fakeBlob.BlobServiceRateLimited(7));
  const busyReport = await report(P, 0);
  const busySweep = await sweep(P, 0);
  fakeBlob.failing.delete(`list:captures/${P}/`);
  fakeBlob.failing.set(`list:blobs/`, new fakeBlob.BlobServiceRateLimited(3));
  const busyTotals = await captures('GET', 'view=blobs');
  fakeBlob.failing.delete('list:blobs/');
  fakeBlob.failing.set(refsKey, fakeBlob.unavailable());
  const unreadable = await sweep(P, 0);
  fakeBlob.failing.delete(refsKey);
  const original = fakeBlob.objects.get(refsKey);
  fakeBlob.objects.set(refsKey, '{"not":"a list"}');
  const junk = await sweep(P, 0);
  fakeBlob.objects.set(refsKey, original);
  const removed = callsSince(from).filter((call) => call.startsWith('del '));
  const still = await have(P, [U, D.r1]);
  check("the store's rate limit on a listing is 503 with Retry-After, for the report, the sweep and the totals", () => {
    assert.deepEqual([busyReport.status, busySweep.status, busyTotals.status], [503, 503, 503]);
    assert.deepEqual([busySweep.headers.get('retry-after'), busySweep.body.retryAfter, busyTotals.headers.get('retry-after')], ['7', 7, '3']);
  });
  check('a refs object that cannot be read, or holds anything but a list of digests, fails the sweep with 502', () => assert.deepEqual([unreadable.status, junk.status], [502, 502]));
  check('... and no failure removed anything', () => {
    assert.deepEqual(removed, []);
    assert.deepEqual(still, []);
  });
  await sweep(P, 0);
}

// --- races: a write between the two listings -------------------------------------
/**
 * Runs a sweep of a project of its own, which has one blob no capture refers
 * to, uploaded two days ago, and calls `write` once the sweep has read the
 * refs objects its first listing named, before its second listing lists
 * anything: the sweep lists the project's captures and its blobs together,
 * and both of the second listings wait for the write. Resolves to { res,
 * wrote, deletes, present }: the sweep's reply, the write's, the blobs the
 * sweep removed, and whether the blob it chose is still there.
 */
async function raced(name, write, setup) {
  const project = `race-${name}`;
  const bytes = content(`chosen ${name}`);
  const digest = await upload(project, bytes);
  age(project, digest, 2 * DAY);
  if (setup) await setup(project);
  const lists = new Map();
  let writing = null;
  let wrote;
  fakeBlob.hooks.before = async ({ fn, key, cursor }) => {
    if (fn !== 'list' || cursor || ![`captures/${project}/`, `blobs/${project}/`].includes(key)) return;
    lists.set(key, (lists.get(key) ?? 0) + 1);
    if (lists.get(key) !== 2) return;
    writing ??= write(project, digest, bytes).then((reply) => {
      wrote = reply;
    });
    await writing;
  };
  const from = fakeBlob.calls.length;
  let res;
  try {
    res = await sweep(project, 0);
  } finally {
    fakeBlob.hooks.before = null;
  }
  const deletes = callsSince(from).filter((call) => call.startsWith('del blobs/'));
  return { res, wrote, deletes, present: (await have(project, [digest])).length === 0 };
}

const races = [
  [
    'a new capture starts and stores a chunk that refers to the blob it chose',
    async (R, digest, bytes) => {
      await start(R, '20261028T130000Z-new');
      return chunk(R, '20261028T130000Z-new', 1, [entry(0, digest, bytes.length)]);
    },
  ],
  [
    'a capture recording since before it stores a chunk that refers to the blob it chose',
    async (R, digest, bytes) => chunk(R, '20261028T120000Z-live', 2, [entry(1, digest, bytes.length)]),
    async (R) => {
      await start(R, '20261028T120000Z-live');
      await chunk(R, '20261028T120000Z-live', 1, [entry(0)]);
    },
  ],
  ['a capture starts', async (R) => start(R, '20261028T140000Z-started')],
  [
    'a capture finishes',
    async (R) => finish(R, '20261028T120000Z-finished'),
    async (R) => {
      await start(R, '20261028T120000Z-finished');
      await chunk(R, '20261028T120000Z-finished', 1, [entry(0)]);
    },
  ],
  ['another blob is uploaded', async (R) => ({ status: 200, body: { digest: await upload(R, content(`new in ${R}`)) } })],
  ['the blob it chose is uploaded again', async (R, digest, bytes) => ({ status: 200, body: { digest: await upload(R, bytes) } })],
];
for (const [i, [what, write, setup]] of races.entries()) {
  const { res, wrote, deletes, present } = await raced(`w${i}`, write, setup);
  check(`a sweep during which ${what} removes nothing, and answers 409 with when to retry`, () => {
    assert.equal(wrote?.status, 200, JSON.stringify(wrote?.body));
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.deepEqual(res.body, { error: 'project written during sweep', retryAfter: 600 });
    assert.equal(res.headers.get('retry-after'), '600');
    assert.deepEqual(deletes, []);
    assert.ok(present);
  });
}
{
  const { res, present } = await raced('quiet', async () => ({ status: 200 }));
  check('a sweep during which nothing is written removes what it chose', () => {
    assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
    assert.ok(!present);
  });
}
{
  const { res, present } = await raced(
    'deleted',
    async (R) => captures('DELETE', `id=20261028T150000Z-deleted&project=${R}`),
    async (R) => {
      await start(R, '20261028T150000Z-deleted');
      await chunk(R, '20261028T150000Z-deleted', 1, [entry(0)]);
    },
  );
  check('a sweep during which a capture is deleted goes on, and removes what it chose', () => {
    assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
    assert.ok(!present);
  });
}

{
  // A blob uploaded once a sweep has begun, while its first listing is
  // being made: the same in both listings, it was stored while the sweep
  // ran, by its upload time, which with grace=0 too is a write, and it is
  // not a blob the sweep may choose.
  const project = 'race-begun';
  const chosen = await upload(project, content('chosen begun'));
  age(project, chosen, 2 * DAY);
  let late = null;
  fakeBlob.hooks.before = async ({ fn, key, cursor }) => {
    if (fn !== 'list' || cursor || key !== `blobs/${project}/` || late) return;
    late = upload(project, content('uploaded once the sweep began'));
    await late;
  };
  const from = fakeBlob.calls.length;
  let res;
  try {
    res = await sweep(project, 0);
  } finally {
    fakeBlob.hooks.before = null;
  }
  const deletes = callsSince(from).filter((call) => call.startsWith('del blobs/'));
  const present = await have(project, [chosen, await late]);
  check('a sweep with grace=0 during whose first listing a blob is uploaded removes nothing, and answers 409', () => {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.deepEqual(deletes, []);
    assert.deepEqual(present, []);
  });
}

// --- large sweeps: at most SWEEP_LIMIT blobs a sweep ---------------------------
/**
 * `count` blobs no capture refers to in `project`, stored straight into the
 * fake store, the n-th uploaded n seconds after two days ago, so that a sweep
 * removes them in that order. Resolves to their digests and texts, in order.
 */
function oldBlobs(project, count) {
  const made = [];
  const since = Date.now() - 2 * DAY * 1000;
  for (let n = 0; n < count; n++) {
    const bytes = Buffer.from(`old ${project} ${n} `.padEnd(200, '.'), 'utf8');
    const digest = sha(bytes);
    fakeBlob.objects.set(blobKeyOf(project, digest), bytes);
    fakeBlob.uploadedAt.set(blobKeyOf(project, digest), new Date(since + n * 1000));
    made.push({ digest, text: bytes.toString('utf8') });
  }
  return made;
}
{
  // A sweep that chose more than SWEEP_LIMIT removes the oldest of them and
  // says there are more. A chunk stored while it removes them, which refers
  // to one it has not removed yet, is seen by the next sweep, which then
  // keeps that blob.
  const project = 'large-sweep';
  const blobs = oldBlobs(project, 1200);
  const last = blobs.at(-1);
  let wrote = null;
  fakeBlob.hooks.before = async ({ fn, key }) => {
    if (fn !== 'del' || !key.startsWith(`blobs/${project}/`) || wrote) return;
    wrote = (async () => {
      await start(project, '20261028T190000Z-during');
      return chunk(project, '20261028T190000Z-during', 1, [entry(0, last.digest, Buffer.byteLength(last.text))]);
    })();
    await wrote;
  };
  const replies = [];
  try {
    for (let round = 0; round < 5; round++) {
      const res = await sweep(project, DAY);
      replies.push(res);
      if (res.status !== 200 || res.body?.more !== true) break;
    }
  } finally {
    fakeBlob.hooks.before = null;
  }
  const lastPresent = (await have(project, [last.digest])).length === 0;
  const left = [...fakeBlob.objects.keys()].filter((key) => key.startsWith(`blobs/${project}/`));
  const wroteReply = await wrote;
  check('a sweep that chose more blobs than it removes at once removes the oldest 1,000, and says there are more', () => {
    assert.equal(replies[0].status, 200, JSON.stringify(replies[0].body));
    assert.deepEqual([replies[0].body.removed, replies[0].body.kept, replies[0].body.more], [1000, 200, true]);
  });
  check('... the next, which a chunk stored while the first removed blobs refers to the newest of them, keeps that one, and removes the rest', () => {
    assert.equal(replies.length, 2, JSON.stringify(replies.map((res) => res.body)));
    assert.equal(wroteReply?.status, 200, JSON.stringify(wroteReply?.body));
    assert.deepEqual([replies[1].status, replies[1].body.removed, replies[1].body.kept, replies[1].body.more], [200, 199, 1, undefined]);
    assert.ok(lastPresent);
    assert.deepEqual(left, [blobKeyOf(project, last.digest)]);
  });
}
{
  // The second listing lists the blobs, then the captures: a chunk stored
  // while it lists the blobs, referring to the blob the sweep chose, is in
  // its listing of the captures.
  const project = 'race-listing';
  const bytes = content('chosen listing');
  const digest = await upload(project, bytes);
  age(project, digest, 2 * DAY);
  let lists = 0;
  let wrote = null;
  fakeBlob.hooks.before = async ({ fn, key, cursor }) => {
    if (fn !== 'list' || cursor || key !== `blobs/${project}/` || ++lists !== 2) return;
    wrote = (async () => {
      await start(project, '20261028T200000Z-listing');
      return chunk(project, '20261028T200000Z-listing', 1, [entry(0, digest, bytes.length)]);
    })();
    await wrote;
  };
  let res;
  try {
    res = await sweep(project, 0);
  } finally {
    fakeBlob.hooks.before = null;
  }
  const present = (await have(project, [digest])).length === 0;
  check("a sweep during whose second listing of the blobs a chunk refers to the blob it chose finds the chunk's refs in its listing of the captures: 409, and nothing removed", () => {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.ok(present);
  });
}

console.log('blob sweep (application, Vercel Blob)');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
