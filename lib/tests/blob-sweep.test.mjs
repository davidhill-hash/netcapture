// The blobs feature's report and sweep in the application, over Vercel Blob
// storage, with fake-blob.mjs in place of the SDK: app/api/captures/route.ts
// with view=blobs, and lib/sweep.ts, which it runs, with blobs uploaded and
// referred to through app/api/ingest/route.ts as a client sends them.
//
//   node lib/tests/blob-sweep.test.mjs
//
// A page of a walk makes one listing and reads a bounded number of refs
// objects, whatever the project holds; a sweep is a series of requests, and
// each removal reads the sweep's mark, which whatever can add a reference
// removes, immediately before it removes anything. The fake SDK calls a hook
// before every call, so that a write is made to land before each storage call
// a sweep makes, one at a time, which is finer than the gaps between requests
// reference-server/tests/blob-sweep.test.mjs writes in over HTTP: a chunk
// that refers to the blob the sweep is about to remove must keep that blob
// wherever it lands up to the last check, and the test shows what it costs
// where no check can see it. Writes that are in progress when a sweep begins
// or checks are held at the storage call that makes them. A function on
// another instance cannot be seen, so a removal waits out the longest one can
// run, and a test makes a mark look older to go past that. The store's rate
// limit is answered with 503 and Retry-After, with nothing removed. The
// listings are paged, as the service pages them, and refs objects, whose keys
// name their bytes, are read through the cache. The real gc is run over the
// routes where what the client does with an answer is the point.
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
/** GET or DELETE /api/captures?<query>, with `body` as JSON if given, and the secret unless `secret` is null. */
async function captures(method, query, { secret = SECRET, body } = {}) {
  const route = method === 'GET' ? capturesRoute.GET : capturesRoute.DELETE;
  const res = await route(
    new Request(`http://127.0.0.1/api/captures?${query}`, {
      method,
      headers: secret ? { 'x-netcapture-secret': secret } : {},
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}
/** What the last page of each sweep's walk gave, by sweep, which a removal sends back. */
const proofs = new Map();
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
  const sweepId = /&sweep=([^&]+)/.exec(query)?.[1];
  if (sweepId) proofs.set(sweepId, res.body.walked);
  return { ...res, pages };
}
const sizeOf = (blobs) => blobs.reduce((sum, blob) => sum + blob.bytes, 0);
/** What a client makes of a whole walk of `project`: the digests its captures refer to joined with its blobs. */
async function report(project, grace = DAY, query = '') {
  const walked = await walk(`&project=${project}${query}`);
  if (walked.status !== 200) return walked;
  const blobs = walked.pages.flatMap((page) => page.blobs);
  const refs = new Set(walked.pages.flatMap((page) => page.refs));
  const unreferenced = blobs.filter((blob) => !refs.has(blob.digest));
  const removable = unreferenced.filter((blob) => blob.age >= grace);
  return {
    ...walked,
    chosen: [...removable].sort((a, b) => b.age - a.age),
    body: {
      project,
      blobs: blobs.length,
      bytes: sizeOf(blobs),
      referenced: blobs.length - unreferenced.length,
      unreferenced: unreferenced.length,
      unreferencedBytes: sizeOf(unreferenced),
      grace,
      removable: removable.length,
      removableBytes: sizeOf(removable),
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
 * Makes the mark of a sweep of `project` look stored `seconds` ago: past the
 * wait of a removal, and as a walk that took that long would find it, without
 * spending that long.
 */
function markAged(project, seconds = 120) {
  const key = `blobs/${project}/sweep.json`;
  if (!fakeBlob.objects.has(key)) return;
  const mark = JSON.parse(fakeBlob.objects.get(key));
  fakeBlob.objects.set(key, JSON.stringify({ ...mark, at: mark.at - seconds * 1000 }));
}
/** Begins a sweep whose wait is over, unless `fresh`, which is one just begun. */
async function begin(project, { fresh = false } = {}) {
  const res = await captures('DELETE', `view=blobs&project=${project}`);
  if (res.status === 200 && !fresh) markAged(project);
  return res;
}
/** One removal, with what the sweep's walk gave, unless `walked` says otherwise. */
const removal = (project, id, digests, last, walked = proofs.get(id)) =>
  captures('DELETE', `view=blobs&project=${project}&sweep=${id}`, { body: { digests, ...(last ? { last } : {}), ...(walked ? { walked } : {}) } });
/**
 * A whole sweep, as a client makes one: it begins, walks, and removes what it
 * chose, `batch` blobs a request, and stops at the first answer that is not
 * a 200. The body of a whole sweep says what it removed and what the project
 * keeps. `between` runs between two removals, and `limit` is the walk's.
 */
async function sweep(project, grace = DAY, { batch = 1000, limit, between } = {}) {
  const begun = await begin(project);
  if (begun.status !== 200) return begun;
  const found = await report(project, grace, `&sweep=${begun.body.sweep}${limit ? `&limit=${limit}` : ''}`);
  if (found.status !== 200) return found;
  const removed = [];
  for (let at = 0; at === 0 || at < found.chosen.length; at += batch) {
    const rows = found.chosen.slice(at, at + batch);
    const last = at + batch >= found.chosen.length;
    const res = await removal(project, begun.body.sweep, rows.map((blob) => blob.digest), last);
    if (res.status !== 200) return { ...res, removed };
    removed.push(...rows.filter((blob) => res.body.removed.includes(blob.digest)));
    if (last) break;
    await between?.();
  }
  return {
    status: 200,
    body: { ok: true, removed: removed.length, bytes: sizeOf(removed), kept: found.body.blobs - removed.length, keptBytes: found.body.bytes - sizeOf(removed) },
  };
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

/**
 * The two routes on a free port of 127.0.0.1, for the real CLI to be run
 * against: what it does is the client's half of a sweep, and has to be tested
 * against the store's answers. `before`, if given, sees each request first.
 */
async function served(before) {
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const url = new URL(req.url, 'http://127.0.0.1');
    await before?.(req.method, url);
    const handler = url.pathname === '/api/ingest' ? ingestRoute : capturesRoute;
    const headers = { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' };
    const reply = await handler[req.method](
      new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, ...(pieces.length ? { body: Buffer.concat(pieces) } : {}) }),
    );
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(Buffer.from(await reply.arrayBuffer()));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}
const CLI = fileURLToPath(new URL('../../cli/netcapture.mjs', import.meta.url));
const cacheDir = await mkdtemp(join(tmpdir(), 'netcapture-blob-sweep-'));
/** The CLI's exit code, stdout and stderr, run against `base` with nothing else in its environment. */
async function cli(base, ...args) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, XDG_CACHE_HOME: cacheDir, NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
}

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
  check("... after listing the blobs and the project's objects once each, to their last pages", () => assert.ok(sweepLists.filter((call) => call.cursor).length >= 2, JSON.stringify(sweepLists)));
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
    ['GET', `view=blobs&project=${P}&sweep=not-a-sweep`],
    ['GET', `view=blobs&sweep=${'a'.repeat(32)}`],
    ['DELETE', `view=blobs&project=${P}&sweep=not-a-sweep`],
    ['DELETE', `view=blobs&project=${P}&sweep=${'a'.repeat(32)}`],
  ]) {
    const res = await captures(method, query);
    if (res.status !== 400) refused.push(`${method} ${query}: ${res.status}`);
  }
  const noList = await captures('DELETE', `view=blobs&project=${P}&sweep=${'a'.repeat(32)}`, { body: { digests: 'all' } });
  const tooMany = await captures('DELETE', `view=blobs&project=${P}&sweep=${'a'.repeat(32)}`, { body: { digests: Array(1001).fill(D.r1) } });
  const unauthorized = await captures('DELETE', `view=blobs&project=${P}`, { secret: null });
  check('a page or a sweep with a project made only of dots, a page with a malformed limit, cursor or sweep id, or the cursor of another walk, a sweep without a project, and a removal with a malformed id, no body, a list of more than 1,000 or no list, are 400, before any storage call', () => {
    assert.deepEqual(refused, []);
    assert.deepEqual([noList.status, tooMany.status], [400, 400]);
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

  // The last key a page read goes with its capture: the walk goes on with
  // the first key after it, and leaves none out.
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

{
  // Three captures of refs objects, in one listing, whose pages end at the
  // last key of a capture. The capture with the last key a page read is
  // deleted before the next page, as `netcapture rm` can be during `gc`: the
  // next page goes on from where it was, and gives no cursor it gave before,
  // which gc would stop at as a loop.
  const R = 'refs-deleted';
  const pad = (n) => String(n).padStart(6, '0');
  const store = () => {
    for (const [id, count] of [['20261028T190000Z-a-cap', 200], ['20261028T190001Z-b-cap', 200], ['20261028T190002Z-c-cap', 50]]) {
      for (let n = 0; n < count; n++) {
        fakeBlob.objects.set(`captures/${R}/${id}/refs/${pad(n + 1)}/${sha(`${id} ${n}`).slice(7)}.json`, JSON.stringify([sha(`${id} refers ${n}`)]));
      }
    }
  };
  const removeB = () => {
    for (const key of [...fakeBlob.objects.keys()]) if (key.startsWith(`captures/${R}/20261028T190001Z-b-cap/`)) fakeBlob.objects.delete(key);
  };
  store();
  const old = await upload(R, content('refs-deleted'));
  age(R, old, 2 * DAY);
  const drive = async (...args) => {
    let pages = 0;
    const server = await served((method, url) => {
      if (method === 'GET' && url.searchParams.get('view') === 'blobs' && url.searchParams.has('cursor') && ++pages === 3) removeB();
      if (method === 'DELETE' && url.searchParams.has('sweep')) markAged(R);
    });
    try {
      return await cli(server.base, 'gc', '--project', R, ...args);
    } finally {
      await server.close();
    }
  };
  const dry = await drive('--dry-run');
  store();
  const swept = await drive();
  const missing = await have(R, [old]);
  check('gc --dry-run during which a capture is deleted with the last key a page read goes on to the end of the walk', () => {
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /1 unreferenced and uploaded more than 24h ago/);
  });
  check('... and so does a sweep, which removes what it chose', () => {
    assert.equal(swept.code, 0, swept.stderr);
    assert.match(swept.stdout, /removed 1 /);
    assert.deepEqual(missing, [old]);
  });

  // The cursors of that walk, from the route, with the capture deleted.
  store();
  const cursors = [];
  const walked = await walk(`&project=${R}`, (page) => {
    if (page === 3) removeB();
  });
  for (const page of walked.pages) if (page.cursor) cursors.push(page.cursor);
  check('no cursor of a walk during which a capture is deleted is one it gave before', () => {
    assert.equal(walked.status, 200, JSON.stringify(walked.body));
    assert.equal(new Set(cursors).size, cursors.length);
  });
  check('... and no refs object of a capture that stays is read twice, as a walk that started over would', () => {
    const refs = walked.pages.flatMap((page) => page.refs);
    assert.equal(new Set(refs).size, refs.length);
  });

  // A service that says there is more and gives no cursor to it has not
  // shown the rest, and a walk that took that for its end would count what it
  // has not read as absent.
  const list = fakeBlob.listing;
  list.noCursor = true;
  const cut = await report(R, 0);
  const cutBlobs = await captures('GET', 'view=blobs');
  list.noCursor = false;
  check('a listing that has more and gives no cursor fails the page, and never ends the walk', () => {
    assert.equal(cut.status, 502, JSON.stringify(cut.body));
    assert.equal(cutBlobs.status, 502, JSON.stringify(cutBlobs.body));
  });
  for (const key of [...fakeBlob.objects.keys()]) if (key.startsWith(`captures/${R}/`) || key.startsWith(`blobs/${R}/`)) fakeBlob.objects.delete(key);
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
  const open = await begin(P);
  await report(P, 0, `&sweep=${open.body.sweep}`);
  fakeBlob.failing.set(`blobs/${P}/sweep.json`, new fakeBlob.BlobServiceRateLimited(2));
  const busyCheck = await removal(P, open.body.sweep, [U], true);
  const busyPage = await captures('GET', `view=blobs&project=${P}&sweep=${open.body.sweep}`);
  fakeBlob.failing.set(`blobs/${P}/sweep.json`, fakeBlob.unavailable());
  const failedCheck = await removal(P, open.body.sweep, [U], true);
  fakeBlob.failing.delete(`blobs/${P}/sweep.json`);
  const removed = callsSince(from).filter((call) => call.startsWith('del blobs/') && !call.endsWith('/sweep.json'));
  const still = await have(P, [U, D.r1]);
  check("the store's rate limit on a listing is 503 with Retry-After, for a page of a walk and of the list of projects", () => {
    assert.deepEqual([busyReport.status, busySweep.status, busyTotals.status], [503, 503, 503]);
    assert.deepEqual([busySweep.headers.get('retry-after'), busySweep.body.retryAfter, busyTotals.headers.get('retry-after')], ['7', 7, '3']);
  });
  check('a refs object that cannot be read, or holds anything but a list of digests, fails the walk with 502, so that the sweep goes no further', () => assert.deepEqual([unreadable.status, junk.status], [502, 502]));
  check("the store's rate limit on the read of a sweep's mark is 503, and any other failure of it 502: it is never read as a mark that is there", () =>
    assert.deepEqual([busyCheck.status, busyPage.status, failedCheck.status], [503, 503, 502]));
  check('... and no failure removed anything', () => {
    assert.deepEqual(removed, []);
    assert.deepEqual(still, []);
  });

  // A last removal the store is too busy for keeps its mark, so that it can be sent again.
  const retried = await upload(P, content('retried'));
  const again = await begin(P);
  await report(P, 0, `&sweep=${again.body.sweep}`);
  const key = blobKeyOf(P, retried);
  fakeBlob.failing.set(key, new fakeBlob.BlobServiceRateLimited(1));
  const busyRemoval = await removal(P, again.body.sweep, [retried], true);
  fakeBlob.failing.delete(key);
  const secondTry = await removal(P, again.body.sweep, [retried], true);
  check('a last removal the store was too busy for can be sent again', () => {
    assert.equal(busyRemoval.status, 503, JSON.stringify(busyRemoval.body));
    assert.deepEqual(secondTry.body, { ok: true, removed: [retried] });
    assert.equal(fakeBlob.objects.has(`blobs/${P}/sweep.json`), false);
  });
  await sweep(P, 0);
}

{
  // A refs object that is listed and that the CDN answers 404 for, as it can
  // when a capture is deleted and imported again under its id, so that the
  // same key is put again: the walk asks past the cache before it takes the
  // object for gone, and leaves out only one that the store has not got.
  const R = 'refs-cached-away';
  const bytes = content('cached away');
  const digest = await upload(R, bytes);
  age(R, digest, 2 * DAY);
  await start(R, '20261028T121500Z-again');
  await chunk(R, '20261028T121500Z-again', 1, [entry(0, digest, bytes.length)]);
  const key = [...fakeBlob.objects.keys()].find((name) => name.startsWith(`captures/${R}/20261028T121500Z-again/refs/`));
  fakeBlob.cachedAway.add(key);
  const from = fakeBlob.calls.length;
  const res = await sweep(R, 0);
  const reads = fakeBlob.calls.slice(from).filter((call) => call.fn === 'get' && call.key === key);
  fakeBlob.cachedAway.delete(key);
  const left = await have(R, [digest]);
  check('a refs object the cache says is not there is read past the cache: the blob it lists stays', () => {
    assert.deepEqual([res.status, res.body?.removed, res.body?.kept], [200, 0, 1], JSON.stringify(res.body));
    assert.deepEqual(left, []);
    assert.deepEqual(reads.map((call) => call.options?.useCache), [true, false]);
  });

  // One that is really gone, past the cache too, went with its capture.
  await start(R, '20261028T121600Z-gone');
  await chunk(R, '20261028T121600Z-gone', 1, [entry(1, digest, bytes.length)]);
  const goneKey = [...fakeBlob.objects.keys()].find((name) => name.startsWith(`captures/${R}/20261028T121600Z-gone/refs/`));
  const walked = await (async () => {
    fakeBlob.hooks.before = async (call) => {
      if (call.fn === 'get' && call.key === goneKey) fakeBlob.objects.delete(goneKey);
    };
    try {
      return await report(R, 0);
    } finally {
      fakeBlob.hooks.before = null;
    }
  })();
  check('a refs object gone past the cache too is left out: its capture was deleted since it was listed', () => assert.deepEqual([walked.status, walked.body?.referenced], [200, 1], JSON.stringify(walked.body)));
  await captures('DELETE', `id=20261028T121500Z-again&project=${R}`);
  await captures('DELETE', `id=20261028T121600Z-gone&project=${R}`);
  await sweep(R, 0);
}

{
  // del() succeeds whether an object is stored or not, so a removal here
  // cannot leave out a digest the project lacks: it says the digest is gone,
  // which it is, and that must not count as storing anything.
  const R = 'never-uploaded';
  const stayed = await upload(R, content('stayed'));
  const ghost = sha('never uploaded');
  const open = await begin(R);
  await report(R, 0, `&sweep=${open.body.sweep}`);
  const res = await removal(R, open.body.sweep, [ghost], true);
  const left = await have(R, [ghost, stayed]);
  check('a removal of a digest the project lacks answers 200, says only that it is gone, and leaves the rest', () => {
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.removed.every((digest) => digest === ghost), JSON.stringify(res.body));
    assert.deepEqual(left, [ghost]);
  });
  await sweep(R, 0);
}

// --- what a sweep costs --------------------------------------------------------------
{
  const R = 'sweep-costs';
  const bytes = content('costs');
  const digest = await upload(R, bytes);
  age(R, digest, 2 * DAY);
  await start(R, '20261028T121000Z-costs');
  await chunk(R, '20261028T121000Z-costs', 1, [entry(0)]);
  const mark = `blobs/${R}/sweep.json`;
  const calls = async (run) => {
    const from = fakeBlob.calls.length;
    const result = await run();
    return { result, calls: fakeBlob.calls.slice(from) };
  };
  const begun = await calls(() => begin(R));
  const page = await calls(() => captures('GET', `view=blobs&project=${R}&sweep=${begun.result.body.sweep}`));
  await report(R, 0, `&sweep=${begun.result.body.sweep}`);
  const { result: removed, calls: removing } = await calls(() => removal(R, begun.result.body.sweep, [digest], true));
  check('beginning a sweep is one put of its mark, written past the cache', () => {
    assert.deepEqual(begun.calls.map((call) => `${call.fn} ${call.key}`), [`put ${mark}`]);
    assert.equal(begun.calls[0].options.cacheControlMaxAge, 0);
  });
  check('a page of the walk of a sweep reads the mark once, past the cache, on top of its listing', () => {
    assert.deepEqual(page.calls.map((call) => `${call.fn} ${call.key}`), [`get ${mark}`, `list blobs/${R}/sha256/`]);
    assert.equal(page.calls[0].options.useCache, false);
  });
  check("a removal reads the mark and then removes, and the last takes the mark with it, and nothing lists the project", () => {
    assert.deepEqual(removed.body, { ok: true, removed: [digest] });
    assert.deepEqual(removing.map((call) => `${call.fn} ${call.key}`), [`get ${mark}`, `del ${blobKeyOf(R, digest)}`, `del ${mark}`]);
    assert.equal(fakeBlob.objects.has(mark), false);
  });

  // What can add a reference, or tell a client that it need not upload a
  // blob, removes the mark, and what cannot makes no call for it.
  const ops = [
    ['start', () => start(R, '20261028T121100Z-ops'), 0],
    ['a chunk with no reference', () => chunk(R, '20261028T121100Z-ops', 1, [entry(0)]), 0],
    ['a chunk with a reference', () => chunk(R, '20261028T121100Z-ops', 2, [entry(1, D.r1, 10)]), 2],
    ['finish', () => finish(R, '20261028T121100Z-ops'), 0],
    ['have', () => have(R, [digest]), 1],
    ['blob', () => upload(R, bytes), 2],
  ];
  for (const [what, op, times] of ops) {
    const { calls: made } = await calls(op);
    const marks = made.filter((call) => call.key === mark);
    check(`${what} ${['makes no call for a sweep', "removes a sweep's mark once, with no read", "removes a sweep's mark twice, with no read"][times]}`, () =>
      assert.deepEqual(marks.map((call) => call.fn), Array(times).fill('del')));
  }
  const failing = `blobs/${R}/sweep.json`;
  fakeBlob.failing.set(failing, new fakeBlob.BlobServiceRateLimited(4));
  const refused = await calls(() => chunk(R, '20261028T121100Z-ops', 3, [entry(2, D.r1, 10)]));
  const refusedHave = await calls(() => ingest({ op: 'have', captureId: 'sweep-uploads', project: R, digests: [digest] }));
  const started = await start(R, '20261028T121101Z-ops');
  const plain = await chunk(R, '20261028T121101Z-ops', 1, [entry(0)]);
  const finished = await finish(R, '20261028T121101Z-ops');
  fakeBlob.failing.delete(failing);
  check("a chunk with references that cannot remove a sweep's mark is not stored: 503, and the client sends it again", () => {
    assert.equal(refused.result.status, 503, JSON.stringify(refused.result.body));
    assert.ok(!refused.calls.some((call) => call.fn === 'put'), JSON.stringify(refused.calls));
  });
  check("a have that cannot remove a sweep's mark says nothing of what the project has: 503", () => {
    assert.equal(refusedHave.result.status, 503, JSON.stringify(refusedHave.result.body));
    assert.ok(!refusedHave.calls.some((call) => call.fn === 'head'), JSON.stringify(refusedHave.calls));
  });
  check('a rate limit on the delete does not fail what adds no reference: a start, a finish and a chunk with none', () =>
    assert.deepEqual([started.status, plain.status, finished.status], [200, 200, 200]));
  setting('policy,events');
  const off = await calls(async () => {
    await start(R, '20261028T121200Z-off');
    await chunk(R, '20261028T121200Z-off', 1, [entry(0)]);
  });
  setting('policy,events,blobs');
  check('a server without the blobs feature makes no call for a sweep', () => assert.ok(!off.calls.some((call) => call.key === mark), JSON.stringify(off.calls.map((call) => call.key))));
}

// --- races: a write before each storage call of a sweep ------------------------------
/**
 * A project with a blob no capture refers to, X, uploaded two days ago, and a
 * capture that refers to another, K, from two seqs, so that a sweep walks a
 * page for each.
 */
async function raceProject(name) {
  const project = `race-${name}`;
  const bytes = content(`chosen ${name}`);
  const digest = await upload(project, bytes);
  age(project, digest, 2 * DAY);
  const kept = content(`kept ${name}`);
  const keptDigest = await upload(project, kept);
  await start(project, '20261028T120000Z-live');
  await chunk(project, '20261028T120000Z-live', 1, [entry(0, keptDigest, kept.length)]);
  await chunk(project, '20261028T120000Z-live', 2, [entry(1, keptDigest, kept.length), entry(2)]);
  return { project, bytes, digest };
}

/**
 * Runs a sweep with grace=0's choice of X alone, one page and one blob a
 * request, and calls `write` once, just before the sweep's `position`-th
 * storage call. Resolves to the sweep's answer, the write's, the calls the
 * sweep made, and whether X is still there.
 */
async function raced(name, position, write) {
  const fixture = await raceProject(name);
  const { project, digest, bytes } = fixture;
  let seen = 0;
  let writing = false;
  let wrote = null;
  const sweeps = [];
  fakeBlob.hooks.before = async (call) => {
    if (writing) return;
    sweeps.push(`${call.fn} ${call.key.startsWith('captures/') ? call.key.split('/').slice(3).join('/') : call.key.split('/').slice(2).join('/')}`);
    if (seen++ !== position) return;
    writing = true;
    wrote = await write(project, digest, bytes);
    writing = false;
  };
  let res;
  try {
    res = await sweep(project, DAY, { limit: 1 });
  } finally {
    fakeBlob.hooks.before = null;
  }
  return { res, wrote, sweeps, present: (await have(project, [digest])).length === 0 };
}

const NEW = '20261028T130000Z-new';
/** Stores a chunk of a new capture that refers to the blob the sweep is about to remove. */
const referTo = async (project, digest, bytes) => {
  await start(project, NEW);
  return chunk(project, NEW, 1, [entry(0, digest, bytes.length)]);
};

{
  // How many storage calls a sweep makes, and which is its last check: the
  // read of the mark in its removal, the last read of the mark.
  const quiet = await raced('quiet', Infinity, async () => {});
  const calls = quiet.sweeps;
  const lastCheck = calls.lastIndexOf('get sweep.json');
  check(`a sweep with nothing written removes what it chose (${calls.length} storage calls)`, () => {
    assert.deepEqual([quiet.res.status, quiet.res.body?.removed], [200, 1], JSON.stringify(quiet.res.body));
    assert.ok(!quiet.present);
    assert.equal(calls[0], 'put sweep.json');
    assert.ok(lastCheck > 3 && calls.length > lastCheck + 1, calls.join(', '));
  });

  // Before the mark is stored, the walk that follows finds the chunk's refs;
  // from there to the last check, the chunk removes the mark. Either way,
  // the blob is there, at every call up to and including that check.
  const lost = [];
  const unsaved = [];
  for (let position = 0; position <= lastCheck; position++) {
    const { res, wrote, present } = await raced(`at-${position}`, position, referTo);
    if (wrote?.status !== 200) unsaved.push(`${position} ${calls[position]}: ${wrote?.status}`);
    if (!present) lost.push(`${position} ${calls[position]}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  check(`a chunk stored before any of the ${lastCheck + 1} storage calls of a sweep up to its last check keeps the blob it refers to`, () => {
    assert.deepEqual(unsaved, []);
    assert.deepEqual(lost, []);
  });

  const first = await raced('first', 0, referTo);
  check('... before the mark, because the walk finds its refs: the sweep goes on, and keeps the blob', () => assert.deepEqual([first.res.status, first.res.body?.removed], [200, 0], JSON.stringify(first.res.body)));
  const onCheck = await raced('on-check', lastCheck, referTo);
  check('... and after it, because its mark is gone: 409, as at the last check itself, and nothing is removed', () => {
    assert.equal(onCheck.res.status, 409, JSON.stringify(onCheck.res.body));
    assert.deepEqual(onCheck.res.body, { error: 'project written during sweep', retryAfter: 600 });
    assert.equal(onCheck.res.headers.get('retry-after'), '600');
    assert.ok(!onCheck.sweeps.slice(lastCheck + 1).some((call) => call.startsWith('del ')), onCheck.sweeps.join(', '));
  });

  // What the check cannot see: a chunk stored after it, in the moment before
  // the blob is removed, refers to a blob the project then lacks.
  const after = await raced('after-check', lastCheck + 1, referTo);
  check('a chunk stored after the last check is the one write the sweep cannot see: it removes the blob, as the protocol says', () => {
    assert.equal(after.wrote?.status, 200);
    assert.deepEqual([after.res.status, after.res.body?.removed], [200, 1], JSON.stringify(after.res.body));
    assert.ok(!after.present);
  });
}

/** A storage call in the middle of a sweep's walk: five of them come before it. */
const WALKING = 5;
for (const [i, [what, write]] of [
  ['a capture recording since before it stores a chunk that refers to the blob it chose', async (R, digest, bytes) => chunk(R, '20261028T120000Z-live', 3, [entry(3, digest, bytes.length)])],
  ['another blob is uploaded', async (R) => ({ status: 200, body: { digest: await upload(R, content(`new in ${R}`)) } })],
  ['the blob it chose is uploaded again', async (R, digest, bytes) => ({ status: 200, body: { digest: await upload(R, bytes) } })],
  ['have asks for the blob it chose', async (R, digest) => ({ status: 200, body: { missing: await have(R, [digest]) } })],
].entries()) {
  const { res, wrote, present } = await raced(`w${i}`, WALKING, write);
  check(`a sweep during whose walk ${what} removes nothing, and answers 409 with when to retry`, () => {
    assert.equal(wrote?.status, 200, JSON.stringify(wrote?.body));
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.ok(present);
  });
}
for (const [i, [what, write]] of [
  ['a capture starts', async (R) => start(R, '20261028T140000Z-started')],
  ['a capture finishes', async (R) => finish(R, '20261028T120000Z-live')],
  ['a chunk with no references is stored', async (R) => chunk(R, '20261028T120000Z-live', 3, [entry(3)])],
].entries()) {
  // None of them can add a reference, so none stops a sweep.
  const { res, wrote, present } = await raced(`n${i}`, WALKING, write);
  check(`a sweep during whose walk ${what} goes on, and removes what it chose`, () => {
    assert.equal(wrote?.status, 200, JSON.stringify(wrote?.body));
    assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
    assert.ok(!present);
  });
}
{
  const { res, present } = await raced('deleted', WALKING, async (R) => captures('DELETE', `id=20261028T120000Z-live&project=${R}`));
  check('a sweep during which a capture is deleted goes on, and removes what it chose', () => {
    assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
    assert.ok(!present);
  });
}

// --- writes under way when a sweep begins or checks ----------------------------------
/** Holds the first storage call that `wanted` matches until release(); `reached` resolves once it is held. */
function holding(wanted) {
  let release;
  let reach;
  const gate = new Promise((done) => (release = done));
  const reached = new Promise((done) => (reach = done));
  let held = false;
  fakeBlob.hooks.before = async (call) => {
    if (held || !wanted(call)) return;
    held = true;
    reach();
    await gate;
  };
  return { release, reached };
}

{
  // A write in progress when the sweep checks: it began after the walk and
  // has not landed yet. It removed the mark when it began.
  const { project, digest, bytes } = await raceProject('in-progress');
  const begun = await begin(project);
  const found = await report(project, DAY, `&sweep=${begun.body.sweep}`);
  const { release, reached } = holding((call) => call.fn === 'put' && call.key.includes(`/${NEW}/refs/`));
  await start(project, NEW);
  const stored = chunk(project, NEW, 1, [entry(0, digest, bytes.length)]);
  await reached;
  const res = await removal(project, begun.body.sweep, found.chosen.map((blob) => blob.digest), true);
  release();
  const reply = await stored;
  fakeBlob.hooks.before = null;
  const present = (await have(project, [digest])).length === 0;
  check('a chunk being stored when a sweep checks has removed its mark already: 409, and the blob stays', () => {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(reply.status, 200);
    assert.ok(present);
  });
}
{
  // A write that began before the sweep, so that the mark came after its
  // first removal of it, and whose refs land after the walk has gone by.
  // Only its second removal, once the refs are stored, can stop the sweep.
  const { project, digest, bytes } = await raceProject('straddling');
  const { release, reached } = holding((call) => call.fn === 'put' && call.key.includes(`/${NEW}/refs/`));
  await start(project, NEW);
  const stored = chunk(project, NEW, 1, [entry(0, digest, bytes.length)]);
  await reached;
  const begun = await begin(project);
  const found = await report(project, DAY, `&sweep=${begun.body.sweep}`);
  release();
  const reply = await stored;
  fakeBlob.hooks.before = null;
  const res = await removal(project, begun.body.sweep, found.chosen.map((blob) => blob.digest), true);
  const present = (await have(project, [digest])).length === 0;
  check('a chunk that began before a sweep, whose refs land after the walk, removes the mark once they are stored: 409, and the blob stays', () => {
    assert.ok(found.chosen.some((blob) => blob.digest === digest), JSON.stringify(found.chosen));
    assert.equal(reply.status, 200);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.ok(present);
  });
}
{
  // The same for an upload of the blob itself, as a client does that does
  // not ask `have` first.
  const { project, digest, bytes } = await raceProject('upload-straddling');
  const { release, reached } = holding((call) => call.fn === 'put' && call.key === blobKeyOf(project, digest));
  const uploaded = upload(project, bytes);
  await reached;
  const begun = await begin(project);
  const found = await report(project, DAY, `&sweep=${begun.body.sweep}`);
  release();
  await uploaded;
  fakeBlob.hooks.before = null;
  const res = await removal(project, begun.body.sweep, found.chosen.map((blob) => blob.digest), true);
  const present = (await have(project, [digest])).length === 0;
  check('an upload of a blob that began before a sweep and lands after the walk removes the mark once it is stored: 409, and the blob stays', () => {
    assert.ok(found.chosen.some((blob) => blob.digest === digest), JSON.stringify(found.chosen));
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.ok(present);
  });
}

{
  // Whose refs put has not landed when a sweep has walked and asks to remove.
  // Functions run on other instances, so nothing here can count it. It ends
  // within the time a function may run, so a removal waits out that time
  // from the mark, and by then its second removal of the mark has been made.
  const { project, digest, bytes } = await raceProject('settling');
  const { release, reached } = holding((call) => call.fn === 'put' && call.key.includes(`/${NEW}/refs/`));
  await start(project, NEW);
  const stored = chunk(project, NEW, 1, [entry(0, digest, bytes.length)]);
  await reached;
  const begun = await begin(project, { fresh: true });
  const found = await report(project, DAY, `&sweep=${begun.body.sweep}`);
  const chosen = found.chosen.map((blob) => blob.digest);
  const fromRemoval = fakeBlob.calls.length;
  const early = await removal(project, begun.body.sweep, chosen, true);
  const removedEarly = callsSince(fromRemoval).filter((call) => call.startsWith('del '));
  release();
  const reply = await stored;
  fakeBlob.hooks.before = null;
  const late = await removal(project, begun.body.sweep, chosen, true);
  const present = (await have(project, [digest])).length === 0;
  check('a chunk under way since before a sweep, whose refs land after its removal is asked for, loses nothing: the removal waits', () => {
    assert.ok(chosen.includes(digest), JSON.stringify(found.chosen));
    assert.equal(early.status, 503, JSON.stringify(early.body));
    assert.ok(early.body.retryAfter > 0 && early.body.retryAfter <= 70, JSON.stringify(early.body));
    assert.equal(early.headers.get('retry-after'), String(early.body.retryAfter));
    assert.deepEqual(removedEarly, []);
  });
  check('... and sent again, it finds what that chunk did to the mark: 409, and the blob stays', () => {
    assert.deepEqual([reply.status, reply.body?.refs], [200, 1], JSON.stringify(reply.body));
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.ok(present);
  });
}
{
  // The wait is for the longest an ingest function runs, from the mark.
  const { project, digest } = await raceProject('settled');
  const begun = await begin(project, { fresh: true });
  const found = await report(project, DAY, `&sweep=${begun.body.sweep}`);
  const chosen = found.chosen.map((blob) => blob.digest);
  markAged(project, ingestRoute.maxDuration);
  const atLimit = await removal(project, begun.body.sweep, chosen, true);
  markAged(project, 15);
  const past = await removal(project, begun.body.sweep, chosen, true);
  check('a removal waits for as long as an ingest function may run, and goes on once that has passed', () => {
    assert.equal(atLimit.status, 503, JSON.stringify(atLimit.body));
    assert.deepEqual(past.body, { ok: true, removed: [digest] });
  });

  // The wait comes with a Retry-After that gc keeps to, here its last second.
  const { project: R } = await raceProject('gc-waits');
  let removals = 0;
  const server = await served((method, url) => {
    if (method !== 'DELETE' || !url.searchParams.has('sweep') || removals++) return;
    markAged(R, 69);
  });
  const swept = await cli(server.base, 'gc', '--project', R);
  await server.close();
  check('gc waits as a removal asks, and sends it again', () => {
    assert.equal(swept.code, 0, swept.stderr);
    assert.match(swept.stdout, /removed 1 /);
    assert.equal(removals, 2);
  });

  // A slow put of the mark would leave its time behind the moment it landed,
  // and a write that began in between would not be waited out.
  const slow = await raceProject('slow-mark');
  const realNow = Date.now;
  fakeBlob.hooks.afterPut = async (key) => {
    if (key.endsWith('/sweep.json')) Date.now = () => realNow() + 6000;
  };
  const late = await captures('DELETE', `view=blobs&project=${slow.project}`);
  fakeBlob.hooks.afterPut = null;
  Date.now = realNow;
  check('a mark that took more than a few seconds to store is not used: 503, and the client begins again', () => assert.equal(late.status, 503, JSON.stringify(late.body)));
}

// --- a store that limits how fast it is read ----------------------------------------
{
  // The first walk of a project reads every refs object past the CDN, and a
  // store allows so many of those a second: here 45, of which a page of 200
  // needs more than gc's four tries of one request can bring. A read the CDN
  // has is free, as a read it was given before is. What a page read before it
  // was refused is not lost: it answers that much, and the walk goes on from
  // there. The one blob a capture refers to is in the last refs object.
  const R = 'rate-limited';
  const pad = (n) => String(n).padStart(6, '0');
  const bytes = content('rate limited');
  const digest = await upload(R, bytes);
  const old = await upload(R, content('rate limited, old'));
  age(R, digest, 2 * DAY);
  age(R, old, 2 * DAY);
  const id = '20261028T123000Z-limited';
  for (let n = 0; n < 200; n++) {
    fakeBlob.objects.set(`captures/${R}/${id}/refs/${pad(n + 1)}/${sha(`limited ${n}`).slice(7)}.json`, JSON.stringify(n === 199 ? [digest] : [sha(`refers ${n}`)]));
  }
  const cdn = new Set();
  let second = 0;
  let spent = 0;
  fakeBlob.hooks.before = async ({ fn, key }) => {
    if (fn !== 'get' || !key.includes('/refs/') || cdn.has(key)) return;
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) [second, spent] = [now, 0];
    spent += 1;
    if (spent > 45) throw new fakeBlob.BlobError('Failed to fetch blob: 429 Too Many Requests');
    cdn.add(key);
  };
  const statuses = [];
  const server = await served((method, url) => {
    if (method === 'DELETE' && url.searchParams.has('sweep')) markAged(R);
    if (method === 'GET' && url.searchParams.get('view') === 'blobs') statuses.push(method);
  });
  const swept = await cli(server.base, 'gc', '--project', R);
  await server.close();
  fakeBlob.hooks.before = null;
  const left = await have(R, [digest, old]);
  check('a cold walk of a store that limits its reads goes forward with every page, and gc gets to the end of it in one run', () => {
    assert.equal(swept.code, 0, swept.stderr);
    assert.match(swept.stdout, /removed 1 /);
    assert.ok(cdn.size === 200, `${cdn.size} refs read`);
  });
  check('... and the references it read a piece at a time keep what they refer to', () => assert.deepEqual(left, [old]));

  // Nothing read at all is still a refused page, and any other failure of a
  // read fails its page, whatever was read before it.
  const pages = async (failure, after) => {
    let reads = 0;
    fakeBlob.hooks.before = async ({ fn, key }) => {
      if (fn === 'get' && key.includes('/refs/') && ++reads > after) throw failure;
    };
    const res = await walk(`&project=${R}`);
    fakeBlob.hooks.before = null;
    return res;
  };
  const none = await pages(new fakeBlob.BlobError('Failed to fetch blob: 429 Too Many Requests'), 0);
  const broken = await pages(fakeBlob.unavailable(), 20);
  check('a page that read nothing before the limit is 503, with when to retry', () => {
    assert.equal(none.status, 503, JSON.stringify(none.body));
    assert.equal(none.headers.get('retry-after'), '1');
  });
  check('a read that fails in any other way fails its page, with nothing from it: a page never ends early on a failure that says nothing of what is stored', () => assert.equal(broken.status, 502, JSON.stringify(broken.body)));
  await captures('DELETE', `id=${id}&project=${R}`);
}

// --- a removal needs a whole walk --------------------------------------------------
{
  // Which blobs nothing refers to is the client's to find out, by a walk, and
  // a blob a capture refers to goes if it names one: the one thing a server
  // can hold it to, in one read of nothing at all, is that the walk was made.
  const R = 'walked';
  const bytes = content('walked');
  const digest = await upload(R, bytes);
  age(R, digest, 2 * DAY);
  await start(R, '20261028T122000Z-walked');
  await chunk(R, '20261028T122000Z-walked', 1, [entry(0, digest, bytes.length)]);
  const stays = async () => (await have(R, [digest])).length === 0;

  const begun = await begin(R);
  const from = fakeBlob.calls.length;
  const unwalked = await removal(R, begun.body.sweep, [digest], true, null);
  const calls = callsSince(from);
  check('a removal with no walk behind it is 400, before any storage call', () => {
    assert.equal(unwalked.status, 400, JSON.stringify(unwalked.body));
    assert.deepEqual(calls, []);
  });
  const first = await begin(R);
  const firstPage = await captures('GET', `view=blobs&project=${R}&sweep=${first.body.sweep}&limit=1`);
  const stopped = await removal(R, first.body.sweep, [digest], true, firstPage.body.walked ?? null);
  check('... and so is one whose walk stopped part-way', () => {
    assert.ok(firstPage.body.cursor && !firstPage.body.walked, JSON.stringify(firstPage.body));
    assert.equal(stopped.status, 400, JSON.stringify(stopped.body));
  });
  const other = await begin(R);
  await report(R, 0, `&sweep=${other.body.sweep}`);
  const next = await begin(R);
  const borrowed = await removal(R, next.body.sweep, [digest], true, proofs.get(other.body.sweep));
  check("... and one that brings another sweep's walk", () => assert.equal(borrowed.status, 400, JSON.stringify(borrowed.body)));
  const stillThere = await stays();
  check('... and none of those removed anything', () => assert.ok(stillThere));

  // A walk has to run from the first page of the sweep: the last cursor of a
  // walk with no sweep, or of another, is not the way in.
  const plain = await walk(`&project=${R}`);
  const plainCursor = plain.pages.at(-2).cursor;
  const third = await begin(R);
  const cut = await captures('GET', `view=blobs&project=${R}&sweep=${third.body.sweep}&cursor=${encodeURIComponent(plainCursor)}`);
  await report(R, 0, `&sweep=${third.body.sweep}`);
  const fourth = await begin(R);
  const walkedOther = await captures('GET', `view=blobs&project=${R}&sweep=${third.body.sweep}&limit=1`);
  const fourthFrom = await captures('GET', `view=blobs&project=${R}&sweep=${fourth.body.sweep}&cursor=${encodeURIComponent(walkedOther.body.cursor ?? plainCursor)}`);
  check("a page of a sweep's walk from the cursor of any other walk is 400", () => assert.deepEqual([cut.status, fourthFrom.status], [400, 400]));
  check('a walk with no sweep gives nothing a removal can use', () => assert.equal(plain.body.walked, undefined));

  const whole = await begin(R);
  const found = await report(R, 0, `&sweep=${whole.body.sweep}`);
  check("the last page of a sweep's walk says so, and that alone", () => {
    assert.equal(typeof found.body.walked, 'undefined');
    assert.equal(typeof found.pages.at(-1).walked, 'string');
    assert.ok(found.pages.slice(0, -1).every((page) => page.walked === undefined), JSON.stringify(found.pages.map((page) => page.walked)));
  });
  await captures('DELETE', `id=20261028T122000Z-walked&project=${R}`);
  await sweep(R, 0);
}

// --- large sweeps: at most SWEEP_BATCH blobs a removal --------------------------------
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
  // More than one removal takes. A chunk stored between two removals, which
  // refers to a blob the next would take, stops the next.
  const project = 'large-sweep';
  const blobs = oldBlobs(project, 1200);
  const last = blobs.at(-1);
  const res = await sweep(project, DAY, {
    between: async () => {
      await start(project, '20261028T190000Z-during');
      await chunk(project, '20261028T190000Z-during', 1, [entry(0, last.digest, Buffer.byteLength(last.text))]);
    },
  });
  const left = [...fakeBlob.objects.keys()].filter((key) => key.startsWith(`blobs/${project}/`));
  const next = await sweep(project, DAY);
  const after = [...fakeBlob.objects.keys()].filter((key) => key.startsWith(`blobs/${project}/`));
  check('a sweep of more blobs than one removal takes removes the oldest first, and a chunk stored between two removals stops the next', () => {
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.removed?.length, 1000);
    assert.equal(left.length, 200);
    assert.ok(left.includes(blobKeyOf(project, last.digest)));
  });
  check('... the next sweep keeps what that chunk refers to, and removes the rest', () => {
    assert.deepEqual([next.status, next.body?.removed, next.body?.kept], [200, 199, 1], JSON.stringify(next.body));
    assert.deepEqual(after, [blobKeyOf(project, last.digest)]);
  });
}

await rm(cacheDir, { recursive: true, force: true });

console.log('blob sweep (application, Vercel Blob)');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
