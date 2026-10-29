// The reports, run as the CLI runs them: `endpoints`, `endpoint`,
// `channels`, `screens`, `screen`, `coverage`, `export --format openapi`
// and `cache`, on the shop walks the browser tests record
// (cli/tests/fixtures/), uploaded to a reference server in several seqs
// with their events. They read the same through the chunk views, through
// the HAR download of a server without them, and from a local --file
// without any server, whose _capture is taken only for what is valid;
// through a server that gives bodies as blob references in its chunk views,
// as one with the blobs feature does, they read each body the digests read
// from its blob with view=blob, and no other, a few seqs ahead at most,
// check it against its digest, and take a blob the server lacks, or one
// longer than its reference says, for a body not seen, as they take every
// reference of a server that lists no view=blob; the cache keeps what was
// read, a run again reads only the listing, a seq added to a capture still
// recording is read with the seqs its flows need, a seq of events only
// included, a finished capture is collapsed, a capture may be called
// project.json, and `rm` and `cache --clear` remove what is cached.
// --capture, --origin, --types, --rules, --refresh, --format json,
// OpenAPI's rules, a server without view=projects, a HAR that is not one,
// a screen named by its template or a URL, and clear refusals; a
// single-page app's route read from its snapshot's document, a blob, and
// `coverage --resources`. And that the fixtures are in git.
//
//   node cli/tests/reports-command.test.mjs
//
// The CLI runs with the server, the secret and XDG_CACHE_HOME in an
// otherwise empty environment, so it reads no .env file and writes no
// cache of the user's.

import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { openCache, serverKey } from '../inventory/cache.mjs';
import { openApiProblems } from './openapi-problems.mjs';
import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the CLI before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'test-secret';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('fixtures/', import.meta.url));

// A fixture only on this disk passes every test here and fails them all in
// a fresh clone, as in CI, so each one must be in git. Not checked outside a
// git checkout.
check('every fixture of cli/tests/fixtures/ is committed, not only on this disk', () => {
  const git = spawnSync('git', ['ls-files', '--', '.'], { cwd: FIXTURES, encoding: 'utf8' });
  if (git.status !== 0) return;
  const tracked = git.stdout.split('\n');
  assert.deepEqual(readdirSync(FIXTURES).filter((name) => !tracked.includes(name)), [], 'git add them');
});
const PROJECT = 'acme-shop';
const BLOG = 'http://blog.example.test:8790';
const har = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const NETWORK = har('acme-shop-network.har');
const LIGHT = har('acme-shop-light.har');
const NET_ID = '20261027-141752-shop-network';
const LIGHT_ID = '20261027-141755-shop-light';

const dir = await mkdtemp(join(tmpdir(), 'netcapture-reports-'));
let cacheSeq = 0;
/** A fresh cache directory. */
const freshCache = () => join(dir, `cache-${++cacheSeq}`);

/** The CLI's exit code, stdout and stderr. */
async function run(args, { base, cache, secret = SECRET, cwd = dir } = {}) {
  const env = { PATH: process.env.PATH, XDG_CACHE_HOME: cache, ...(base ? { NETCAPTURE_URL: base } : {}), ...(secret ? { NETCAPTURE_SECRET: secret } : {}) };
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], { env, cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
}
const lines = (out) => out.stdout.trimEnd().split('\n');

/**
 * Upload a HAR's log as capture `id` in seqs of `size` entries, each with the
 * pages first seen in it and the events up to its last entry, as the
 * extension sends them. `finish` false leaves it recording; `seqs` limits
 * the seqs sent. With `asBlobs`, to a server with the blobs feature, every
 * body is uploaded as a blob first, and sent as a reference to it.
 */
async function upload(base, id, { log }, { size = 9, finish = true, seqs = Infinity, from = 1, asBlobs = false } = {}) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' }, body: JSON.stringify({ project: PROJECT, captureId: id, ...body }) });
    assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
  };
  /** `slice` with its bodies uploaded as blobs and referred to, when `asBlobs` says so. */
  const referring = async (slice) => {
    if (!asBlobs) return slice;
    const out = JSON.parse(JSON.stringify(slice));
    for (const entry of out) {
      for (const holder of [entry.request?.postData, entry.response?.content]) {
        if (!holder || typeof holder.text !== 'string' || !holder.text || !holder.text.isWellFormed()) continue;
        const base64 = holder.encoding === 'base64' || holder._encoding === 'base64';
        const bytes = Buffer.from(holder.text, base64 ? 'base64' : 'utf8');
        const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        await post({ op: 'blob', digest, bytes: bytes.length, ...(base64 ? { data: bytes.toString('base64') } : { text: holder.text }) });
        holder._blob = { digest, bytes: bytes.length };
        delete holder.text;
      }
    }
    return out;
  };
  const c = log._capture;
  if (from === 1) await post({ op: 'start', label: c.label, startedAt: c.startedAt, scope: 'all-tabs', bodies: 'text', redacted: false, policy: c.policy });
  const entries = log.entries;
  const events = log._events ?? [];
  const placed = new Set();
  let seq = 0;
  for (let i = 0; i < entries.length; i += size) {
    seq += 1;
    const slice = entries.slice(i, i + size);
    const last = Math.max(...slice.map((e) => Date.parse(e.startedDateTime)));
    const final = i + size >= entries.length;
    const own = events.filter((e) => !placed.has(e) && (final || e.t <= last));
    for (const e of own) placed.add(e);
    const pages = log.pages.filter((p) => slice.some((e) => e.pageref === p.id) && !entries.slice(0, i).some((e) => e.pageref === p.id));
    if (seq < from) continue;
    if (seq >= from + seqs) break;
    await post({ op: 'chunk', seq, pages, entries: await referring(slice), ...(own.length ? { events: own } : {}) });
  }
  if (finish) await post({ op: 'finish', endedAt: c.endedAt ?? new Date().toISOString(), entries: entries.length, chunks: seq, events: events.length });
  return seq;
}

/**
 * A proxy in front of `target` that can say the server has no chunk views,
 * or no view of the projects, and answer that view with the listing, as a
 * server that does not have it does; give the bodies of its chunk views as
 * blob references, as a server with the blobs feature does, and serve their
 * blobs with view=blob, which it lists, but with `blobView: false`; give
 * `har` as every HAR download; and with `blobAnswer(digest, bytes)`, serve
 * what it gives for a blob instead: { status } or { bytes }. `log` is every
 * request it was sent, and `blobSeqs` the seqs of the chunks it gave each
 * blob reference in, by digest.
 */
async function startProxy(target, { noChunkViews = false, noProjectsView = false, blobs = false, blobView = blobs, har = null, blobAnswer = null } = {}) {
  const log = [];
  const stored = new Map();
  const blobSeqs = new Map();
  const server = createServer(async (req, res) => {
    log.push(req.url);
    const url = new URL(req.url, 'http://x');
    if (noProjectsView && url.searchParams.get('view') === 'projects') url.searchParams.delete('view');
    if (blobs && url.searchParams.get('view') === 'blob') {
      const digest = url.searchParams.get('digest');
      const bytes = stored.get(digest);
      const answer = blobAnswer?.(digest, bytes) ?? (bytes ? { bytes } : { status: 404 });
      if (answer.status) {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no such blob' }));
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      return res.end(answer.bytes);
    }
    const upstream = await fetch(`${target}${url.pathname}${url.search}`, { method: req.method, headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' } });
    let body = Buffer.from(await upstream.arrayBuffer());
    if (har !== null && /^\/api\/captures\/[^/]+$/.test(url.pathname) && !url.searchParams.has('view') && upstream.ok) body = Buffer.from(har);
    if (url.pathname === '/api/ingest' && (noChunkViews || noProjectsView || blobView)) {
      const caps = JSON.parse(body);
      caps.views = caps.views.filter((v) => !(noChunkViews && (v === 'chunks' || v === 'chunk')) && !(noProjectsView && v === 'projects'));
      if (blobView) caps.views.push('blob');
      body = Buffer.from(JSON.stringify(caps));
    }
    if (blobs && url.searchParams.get('view') === 'chunk' && upstream.ok) {
      const chunk = JSON.parse(body);
      for (const entry of chunk.entries) {
        for (const holder of [entry.response?.content, entry.request?.postData]) {
          if (!holder || typeof holder.text !== 'string' || !holder.text) continue;
          const bytes = Buffer.from(holder.text, holder.encoding === 'base64' || holder._encoding === 'base64' ? 'base64' : 'utf8');
          const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
          stored.set(digest, bytes);
          if (!blobSeqs.has(digest)) blobSeqs.set(digest, []);
          blobSeqs.get(digest).push(Number(url.searchParams.get('seq')));
          holder._blob = { digest, bytes: bytes.length };
          delete holder.text;
        }
      }
      body = Buffer.from(JSON.stringify(chunk));
    }
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, log, blobSeqs, stop: () => new Promise((resolve) => server.close(resolve)) };
}

const reference = await startReferenceServer({ secret: SECRET, name: 'netcapture-reports-' });
// A server that offers blobs, as its operator lists them, to which the walks are uploaded with every body in a blob.
const withBlobs = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-reports-blobs-' });
const other = await startReferenceServer({ secret: SECRET, name: 'netcapture-reports-other-' });
// Captures written to make a point about how they are read, on a server of their own.
const extra = await startReferenceServer({ secret: SECRET, name: 'netcapture-reports-extra-' });
const T0 = Date.UTC(2026, 9, 27, 9);
/** An entry `ms` after T0. */
const entryAt = (ms, method, url, { type = 'XHR', status = 200, mime = 'application/json', text, encoding } = {}) => ({
  startedDateTime: new Date(T0 + ms).toISOString(),
  time: 10,
  _resourceType: type,
  request: { method, url, headers: [] },
  response: { status, headers: [], content: { mimeType: mime, ...(text === undefined ? {} : { text }), ...(encoding ? { encoding } : {}) } },
});
/** Send one operation of capture `id` to the server at `base`. */
async function ingest(base, id, body) {
  const res = await fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' }, body: JSON.stringify({ project: PROJECT, captureId: id, ...body }) });
  assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
}
/** Entries as a HAR, as upload() takes one. */
const harOf = (entries, events = []) => ({ log: { _capture: { label: 'made', startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 1000).toISOString(), policy: null }, entries, pages: [], _events: events } });
const proxies = [];
try {
  await upload(reference.base, NET_ID, NETWORK);
  await upload(reference.base, LIGHT_ID, LIGHT, { size: 7 });
  const base = reference.base;
  const cache = freshCache();
  const at = (args, options = {}) => run(args, { base, cache, ...options });

  // --- endpoints ----------------------------------------------------------------
  const first = await at(['endpoints']);
  const again = await at(['endpoints']);
  const json = await at(['endpoints', '--format', 'json']);
  const refreshed = await at(['endpoints', '--refresh', NET_ID]);
  check('endpoints lists the project\'s API endpoints by origin, read through the chunk views', () => {
    assert.equal(first.code, 0, first.stderr);
    const out = lines(first);
    assert.equal(out[0], 'acme-shop · 2 captures (Oct 27) · 104 requests · 10 API endpoints on 2 origins');
    assert.match(out[1], /^cache: 0 captures cached, 2 read \(14 chunks, [\d.]+K\) · templates: 1 from values$/);
    assert.equal(out[2], BLOG);
    assert.ok(out.includes('  GET    /shop/api/orders/{orderId}       14×  200·12 404·2     json  2 captures  2 screens'), first.stdout);
    assert.ok(out.includes('  PATCH  /shop/api/cart/customer           4×  200·2 422·2      json  2 captures  /shop'), first.stdout);
    assert.ok(out.includes('http://cdn.example.test:8792  (serves no pages)'), first.stdout);
    assert.ok(out.at(-1).startsWith('  POST   /v2/collect ?token'), first.stdout);
  });
  check('run again, it reads nothing but the listing, and prints the same', () => {
    assert.equal(again.code, 0, again.stderr);
    assert.equal(lines(again)[1], 'cache: 2 captures cached, 0 read · templates: 1 from values');
    assert.deepEqual(lines(again).slice(2), lines(first).slice(2));
  });
  const inventory = JSON.parse(json.stdout);
  check('--format json is netcapture-inventory/1, its keys sorted', () => {
    assert.equal(json.code, 0, json.stderr);
    assert.equal(inventory.format, 'netcapture-inventory/1');
    assert.equal(inventory.project, PROJECT);
    assert.deepEqual(inventory.captures.map((c) => [c.id, c.entries, c.status]), [[NET_ID, 52, 'finished'], [LIGHT_ID, 52, 'finished']]);
    assert.deepEqual(Object.keys(inventory), [...Object.keys(inventory)].sort());
    assert.equal(inventory.endpoints.length, 10);
  });

  // --- the same, read otherwise -------------------------------------------------
  const noViews = await startProxy(base, { noChunkViews: true });
  proxies.push(noViews);
  const viaHar = await run(['endpoints', '--format', 'json'], { base: noViews.base, cache: freshCache() });
  check('a server without the chunk views is read through its HAR download, the same', () => {
    assert.equal(viaHar.code, 0, viaHar.stderr);
    assert.deepEqual(JSON.parse(viaHar.stdout), inventory);
    assert.ok(noViews.log.some((u) => /^\/api\/captures\/20261027-141752-shop-network\?project=acme-shop$/.test(u)), 'the download');
    assert.ok(!noViews.log.some((u) => /view=chunks?\b/.test(u)), 'no chunk view');
  });
  await writeFile(join(dir, 'network.har'), JSON.stringify(NETWORK));
  const fromFile = await run(['endpoints', '--file', join(dir, 'network.har'), '--format', 'json'], { cache: freshCache(), secret: null });
  const fromServer = await at(['endpoints', '--capture', NET_ID, '--format', 'json']);
  check('a local --file is read with no server and no secret, as the same capture on a server', () => {
    assert.equal(fromFile.code, 0, fromFile.stderr);
    const a = JSON.parse(fromFile.stdout);
    const b = JSON.parse(fromServer.stdout);
    assert.equal(a.project, PROJECT, 'the project its _capture names');
    assert.deepEqual(a.endpoints, b.endpoints);
    assert.deepEqual(a.channels, b.channels);
  });
  // A HAR is anyone's: its _capture's times may be anything.
  await writeFile(join(dir, 'odd-times.har'), JSON.stringify({ log: { ...NETWORK.log, _capture: { ...NETWORK.log._capture, startedAt: 1789208120412, endedAt: { at: 'noon' } } } }));
  const oddTimes = await run(['export', '--format', 'openapi', '--origin', 'blog.example.test', '--file', join(dir, 'odd-times.har'), '--out', '-'], { cache: freshCache(), secret: null });
  const oddJson = await run(['endpoints', '--file', join(dir, 'odd-times.har'), '--format', 'json'], { cache: freshCache(), secret: null });
  // A HAR whose _capture names a project and an id that are no names: a path out, and a terminal's escapes.
  const work = join(dir, 'work');
  await mkdir(work);
  await writeFile(join(dir, 'evil.har'), JSON.stringify({ log: { ...NETWORK.log, _capture: { ...NETWORK.log._capture, project: '../escaped/\u001b]0;pwned\u0007proj', id: '/tmp/\u202eid' } } }));
  const evil = await run(['export', '--format', 'openapi', '--origin', 'blog.example.test', '--file', '../evil.har'], { cache: freshCache(), secret: null, cwd: work });
  check('a --file\'s project and id are taken only when they are names, and the default --out is a file of the directory it runs in', () => {
    assert.equal(evil.code, 0, evil.stderr);
    assert.deepEqual(readdirSync(work), ['evil-blog.example.test_8790.openapi.json']);
    assert.ok(!existsSync(join(dir, 'escaped')), 'nothing written outside');
    assert.equal(evil.stdout, 'wrote evil-blog.example.test_8790.openapi.json (OpenAPI 3.1.0 · 8 paths · 9 operations · examples: none)\n');
    const doc = JSON.parse(readFileSync(join(work, 'evil-blog.example.test_8790.openapi.json'), 'utf8'));
    assert.equal(doc['x-netcapture'].project, 'evil');
    assert.deepEqual(doc['x-netcapture'].captures, ['evil']);
  });
  check('a --file whose times are not times is read without them', () => {
    assert.equal(oddTimes.code, 0, oddTimes.stderr);
    assert.equal(JSON.parse(oddTimes.stdout).info.version, '0');
    assert.deepEqual(JSON.parse(oddJson.stdout).captures.map((c) => [c.startedAt, c.endedAt]), [[null, null]]);
  });

  const blobby = await startProxy(base, { blobs: true });
  proxies.push(blobby);
  const viaBlobs = await run(['endpoints', '--format', 'json'], { base: blobby.base, cache: freshCache() });
  /** The digests of the blobs the proxy was asked for through capture `id`, sorted, each as often as it was asked. */
  const askedBlobs = (proxy, id) =>
    proxy.log.filter((u) => u.startsWith(`/api/captures/${id}?`) && u.includes('view=blob')).map((u) => new URL(u, 'http://x').searchParams.get('digest')).sort();
  /**
   * The digests of the bodies of the HARs the reports read, as the proxy
   * gives them: bodies of JSON, HTML, XML, forms and text, and the ends of
   * scripts and stylesheets, each once, as a body the same as another,
   * polled or in another capture of the project, is read once in a run.
   */
  const wantedOf = (...hars) =>
    [
      ...new Set(
        hars
          .flatMap(({ log }) => log.entries)
          .flatMap((e) => [e.request?.postData, e.response?.content])
          .filter((h) => h?.text && /json|html|xml|x-www-form-urlencoded|^text\/plain|javascript|^text\/css/.test(h.mimeType ?? ''))
          .map((h) => `sha256:${createHash('sha256').update(Buffer.from(h.text, h.encoding === 'base64' || h._encoding === 'base64' ? 'base64' : 'utf8')).digest('hex')}`),
      ),
    ].sort();
  check('bodies a chunk view gives as blob references are read from their blobs with view=blob, and the report is the same', () => {
    assert.equal(viaBlobs.code, 0, viaBlobs.stderr);
    assert.deepEqual(JSON.parse(viaBlobs.stdout), inventory);
    assert.deepEqual([...askedBlobs(blobby, NET_ID), ...askedBlobs(blobby, LIGHT_ID)].sort(), wantedOf(NETWORK, LIGHT));
    const css = NETWORK.log.entries.find((e) => /shop\.css/.test(e.request.url))?.response.content;
    assert.ok(css?.text, 'the walk has a stylesheet with a body');
    assert.ok([...askedBlobs(blobby, NET_ID), ...askedBlobs(blobby, LIGHT_ID)].includes(`sha256:${createHash('sha256').update(css.text).digest('hex')}`), 'a stylesheet is read, for its end');
    assert.ok(!blobby.log.some((u) => u.includes('view=entry')), 'no entry is read again');
  });
  await upload(withBlobs.base, NET_ID, NETWORK);
  await upload(withBlobs.base, LIGHT_ID, LIGHT, { size: 7, asBlobs: true });
  const blobsListed = await startProxy(withBlobs.base);
  const blobsByHar = await startProxy(withBlobs.base, { noChunkViews: true });
  proxies.push(blobsListed, blobsByHar);
  const onBlobServer = await run(['endpoints', '--format', 'json'], { base: blobsListed.base, cache: freshCache() });
  const onBlobServerByHar = await run(['endpoints', '--format', 'json'], { base: blobsByHar.base, cache: freshCache() });
  check('on a server with the blobs feature, a capture uploaded with its bodies in blobs reports as one uploaded inline, through the chunk views and through the HAR download', () => {
    assert.equal(onBlobServer.code, 0, onBlobServer.stderr);
    assert.deepEqual(JSON.parse(onBlobServer.stdout), inventory);
    assert.deepEqual(JSON.parse(onBlobServerByHar.stdout), inventory);
    assert.deepEqual(askedBlobs(blobsListed, LIGHT_ID), wantedOf(LIGHT));
    assert.deepEqual(askedBlobs(blobsListed, NET_ID), []);
    assert.ok(!blobsByHar.log.some((u) => /view=(blob|chunk)/.test(u)), 'the download puts the bodies back');
  });
  // A single-page app on the server with blobs: its route drawn by script, read from its snapshot's document, a blob.
  {
    const SPA = 'spa';
    const SPA_ID = '20261027-130000-spa';
    const APP = 'https://app.example.com';
    const post = async (body) => {
      const res = await fetch(`${withBlobs.base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' }, body: JSON.stringify({ project: SPA, captureId: SPA_ID, ...body }) });
      assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
    };
    const doc = `<!DOCTYPE html><meta charset="utf-8"><meta name="nc-snapshot" content="1"><html><body><h1>Orders</h1><form method="post" data-nc-action="${APP}/api/orders" aria-label="New order"><input name="note"><button>Place</button></form><img loading="lazy" src="../w/https/app.example.com/lazy.png"></body></html>`;
    const digest = `sha256:${createHash('sha256').update(doc).digest('hex')}`;
    const t0 = Date.parse('2026-10-27T13:00:00.000Z');
    const at = (ms) => new Date(t0 + ms).toISOString();
    await post({ op: 'start', label: 'spa', startedAt: at(0), scope: 'all-tabs', bodies: 'all', redacted: false, policy: { v: 1, preset: 'full', maskCredentials: true } });
    await post({ op: 'blob', digest, bytes: Buffer.byteLength(doc), text: doc });
    const entry = {
      pageref: 'page_1', startedDateTime: at(0), time: 5, _resourceType: 'Document', _tabId: 3, _frameId: 'TOP', _requestId: 'R1', _loaderId: 'L1',
      request: { method: 'GET', url: `${APP}/app`, headers: [], queryString: [], cookies: [], httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: 0 },
      response: { status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'text/html' }], cookies: [], content: { size: 30, mimeType: 'text/html', text: '<title>App</title><div id="root"></div>' }, redirectURL: '', httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: -1 },
      cache: {}, timings: { send: 0, wait: 5, receive: 0 },
    };
    const events = [
      { id: 's.1', kind: 'navigate', t: t0 + 10, tab: 3, frame: 'TOP', top: true, url: `${APP}/app`, page: 'page_1', how: 'load', title: 'App' },
      { id: 's.2', kind: 'navigate', t: t0 + 20, tab: 3, frame: 'TOP', top: true, url: `${APP}/app#/orders`, page: 'page_1', how: 'same-document', title: 'Orders' },
      { id: 's.3', kind: 'snapshot', t: t0 + 30, tab: 3, frame: 'TOP', top: true, url: `${APP}/app#/orders`, page: 'page_1', reason: 'route', detail: { format: 'snapshot/1', doc: { mimeType: 'text/html', _blob: { digest, bytes: Buffer.byteLength(doc) } }, resources: [] } },
    ];
    await post({ op: 'chunk', seq: 1, pages: [{ id: 'page_1', startedDateTime: at(0), title: 'App' }], entries: [entry], events });
    await post({ op: 'finish', endedAt: at(100), entries: 1, chunks: 1, events: events.length });
    const viaChunks = await run(['screens', '--project', SPA], { base: blobsListed.base, cache: freshCache() });
    const viaHar = await run(['screens', '--project', SPA, '--format', 'json'], { base: blobsByHar.base, cache: freshCache() });
    const resources = await run(['coverage', '--resources', '--project', SPA], { base: blobsListed.base, cache: freshCache() });
    const fromFile = await run(['coverage', '--resources', '--file', join(FIXTURES, 'acme-shop-light.har')], { secret: null, cache: freshCache() });
    check("screens reads a route a script drew from its snapshot's document, a blob read with view=blob, through the chunk views and the HAR download", () => {
      assert.equal(viaChunks.code, 0, viaChunks.stderr);
      assert.match(lines(viaChunks)[0], /2 screens \(1 from page HTML, 1 from snapshots\)/, viaChunks.stdout);
      assert.ok(lines(viaChunks).some((l) => /\/app#\/orders\s.*form "New order" → POST \/api\/orders \(note\)/.test(l)), viaChunks.stdout);
      assert.ok(blobsListed.log.some((u) => u.startsWith(`/api/captures/${SPA_ID}?`) && u.includes(`view=blob&digest=${digest}`)), 'the snapshot read from its blob');
      assert.equal(viaHar.code, 0, viaHar.stderr);
      const orders = JSON.parse(viaHar.stdout).screens.find((x) => x.path.includes('#/orders'));
      assert.deepEqual([orders?.from?.snapshots, orders?.forms?.length], [1, 1], viaHar.stdout.slice(0, 400));
    });
    check('coverage --resources lists what the snapshots named that no capture stored, and says it is not known of captures without snapshots', () => {
      assert.equal(resources.code, 0, resources.stderr);
      assert.ok(lines(resources).some((l) => /^ {2}https:\/\/app\.example\.com\/lazy\.png\s+a lazy image that never loaded$/.test(l)), resources.stdout);
      assert.equal(fromFile.code, 0, fromFile.stderr);
      assert.equal(lines(fromFile)[1], 'not known: no capture recorded a DOM snapshot of a screen (Full site records them)');
    });
  }
  const resourcesElsewhere = await run(['screens', '--resources'], { base: blobsListed.base, cache: freshCache() });
  check('--resources is coverage\'s alone: another command refuses it before it sends anything', () => {
    assert.equal(resourcesElsewhere.code, 1);
    assert.equal(resourcesElsewhere.stderr.trim(), 'screens does not take --resources');
  });

  const smallBodies = await run(['endpoints', '--format', 'json', '--max-body', '20'], { base: blobby.base, cache: freshCache() });
  check('--max-body bounds the bodies read from blobs', () => {
    assert.equal(smallBodies.code, 0, smallBodies.stderr);
    const order = JSON.parse(smallBodies.stdout).endpoints.find((e) => e.path === '/shop/api/orders/{orderId}');
    assert.ok(order.responses.every((r) => r.schema === null && r.bodiesNotSeen === r.count), JSON.stringify(order.responses.map((r) => [r.status, r.bodiesNotSeen])));
  });

  // Bodies the digests read whatever their type says, and bodies they never read.
  const SHOP = 'https://shop.example.test';
  const TYPED = '20261027-090000-typed';
  const typed = [
    entryAt(0, 'GET', `${SHOP}/api/octet`, { mime: 'application/octet-stream', text: '{"id":1,"kind":"octet"}' }),
    entryAt(10, 'GET', `${SHOP}/api/untyped`, { mime: 'x-unknown', text: '{"id":2}' }),
    entryAt(20, 'GET', `${SHOP}/api/jsonp?callback=cb`, { mime: 'text/javascript', text: 'cb({"id":3})' }),
    entryAt(30, 'GET', `${SHOP}/icons/cart.svg`, { type: 'Image', mime: 'image/svg+xml', text: '<svg xmlns="http://www.w3.org/2000/svg"/>' }),
    entryAt(40, 'GET', `${SHOP}/manifest.json`, { type: 'Manifest', mime: 'application/manifest+json', text: '{"name":"Shop"}' }),
    entryAt(50, 'GET', `${SHOP}/shop`, { type: 'Document', mime: 'text/html', text: '<title>Shop</title><meta name="csrf-token" content="t">' }),
    entryAt(60, 'GET', `${SHOP}/api/avatar`, { mime: 'image/png', text: 'iVBORw0KGgo=', encoding: 'base64' }),
  ];
  await upload(extra.base, TYPED, harOf(typed), { size: 3 });
  const extraBlobs = await startProxy(extra.base, { blobs: true });
  proxies.push(extraBlobs);
  const typedDirect = await run(['endpoints', '--types', 'all', '--format', 'json', '--capture', TYPED], { base: extra.base, cache: freshCache() });
  const typedBlobs = await run(['endpoints', '--types', 'all', '--format', 'json', '--capture', TYPED], { base: extraBlobs.base, cache: freshCache() });
  check("a blob body is read when the digests read it: an API call's whatever its type, a document's HTML, never a static file's", () => {
    assert.equal(typedBlobs.code, 0, typedBlobs.stderr);
    const digestOf = (e) => `sha256:${createHash('sha256').update(Buffer.from(e.response.content.text, e.response.content.encoding === 'base64' ? 'base64' : 'utf8')).digest('hex')}`;
    assert.deepEqual(askedBlobs(extraBlobs, TYPED), [0, 1, 2, 5].map((n) => digestOf(typed[n])).sort());
    // An API call's image is not read, and is a body not seen.
    const without = (out) => JSON.parse(out.stdout).endpoints.filter((e) => e.path !== '/api/avatar');
    assert.deepEqual(without(typedBlobs), without(typedDirect));
    assert.ok(without(typedDirect).find((e) => e.path === '/api/octet').responses[0].schema.properties.kind, 'the JSON was read');
  });

  // A script and a stylesheet that name their source maps in their last
  // lines, as a bundler writes them: the reports read the end of each from
  // its blob, as they read it from an inline body, and no more of it.
  const MAPPED = '20261027-094000-source-maps';
  const mappedScript = `${'var a = 1;\n'.repeat(3000)}//# sourceMappingURL=app.bundle.js.map\n`;
  const mappedSheet = `${'.cart { color: red }\n'.repeat(500)}/*# sourceMappingURL=shop.css.map */`;
  const bigScript = `${'var b = 2;\n'.repeat(4000)}//# sourceMappingURL=big.js.map`;
  await upload(
    extra.base,
    MAPPED,
    harOf([
      entryAt(0, 'GET', `${SHOP}/assets/app.bundle.js`, { type: 'Script', mime: 'application/javascript', text: mappedScript }),
      entryAt(10, 'GET', `${SHOP}/assets/shop.css`, { type: 'Stylesheet', mime: 'text/css', text: mappedSheet }),
      entryAt(20, 'GET', `${SHOP}/assets/big.js`, { type: 'Script', mime: 'text/javascript', text: bigScript }),
    ]),
    { size: 3 },
  );
  const mapping = await startProxy(extra.base, { blobs: true });
  proxies.push(mapping);
  const mapsOf = (out) => Object.fromEntries(JSON.parse(out.stdout).endpoints.map((e) => [e.path, e.sourceMaps ?? null]));
  const mappedDirect = await run(['endpoints', '--types', 'all', '--format', 'json', '--capture', MAPPED, '--max-body', '40000'], { base: extra.base, cache: freshCache() });
  const mappedBlobs = await run(['endpoints', '--types', 'all', '--format', 'json', '--capture', MAPPED, '--max-body', '40000'], { base: mapping.base, cache: freshCache() });
  check("a script's and a stylesheet's source maps are found at the end of their blobs, as in their inline text", () => {
    assert.equal(mappedBlobs.code, 0, mappedBlobs.stderr);
    assert.deepEqual(mapsOf(mappedDirect), { '/assets/app.bundle.js': ['https://shop.example.test/assets/app.bundle.js.map'], '/assets/shop.css': ['https://shop.example.test/assets/shop.css.map'], '/assets/big.js': ['https://shop.example.test/assets/big.js.map'] });
    assert.deepEqual(JSON.parse(mappedBlobs.stdout).endpoints, JSON.parse(mappedDirect.stdout).endpoints.map((e) => (e.path === '/assets/big.js' ? { ...e, sourceMaps: undefined } : e)).map((e) => JSON.parse(JSON.stringify(e))));
  });
  check('within --max-body only, as a body is read: a script larger than it is not read, its source map not found', () => {
    assert.equal(mapsOf(mappedBlobs)['/assets/big.js'], null);
    assert.equal(askedBlobs(mapping, MAPPED).length, 2);
  });

  // A body polled every two seconds, the same each time, which a blob stores
  // once: one chunk of 200 entries that refer to it, read from it once and
  // held once, every entry given the same text.
  const POLL = '20261027-095000-poll';
  const polled = JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ id: i, state: 'queued' })) });
  await upload(extra.base, POLL, harOf(Array.from({ length: 200 }, (_, i) => entryAt(i * 2000, 'GET', `${SHOP}/api/queue`, { text: polled }))), { size: 200 });
  const polling = await startProxy(extra.base, { blobs: true });
  proxies.push(polling);
  const pollDirect = await run(['endpoints', '--format', 'json', '--capture', POLL], { base: extra.base, cache: freshCache() });
  const pollBlobs = await run(['endpoints', '--format', 'json', '--capture', POLL], { base: polling.base, cache: freshCache() });
  check('a body polled again and again, a blob referred to by every entry of a chunk, is read from its blob once', () => {
    assert.equal(pollBlobs.code, 0, pollBlobs.stderr);
    assert.deepEqual(JSON.parse(pollBlobs.stdout).endpoints, JSON.parse(pollDirect.stdout).endpoints);
    assert.equal(JSON.parse(pollBlobs.stdout).endpoints[0].calls, 200);
    assert.equal(askedBlobs(polling, POLL).length, 1, `${askedBlobs(polling, POLL).length} reads of one blob`);
  });

  // Blobs a server lacks, gives other bytes for, or gives more of than their references say; and a server that serves none.
  const BLOB_REC = '20261027-100000-blobs-recording';
  const BLOB_FIN = '20261027-100001-blobs';
  await upload(extra.base, BLOB_REC, NETWORK, { size: 13, finish: false });
  await upload(extra.base, BLOB_FIN, NETWORK, { size: 13 });
  const both = `${BLOB_REC},${BLOB_FIN}`;
  const endpointsOf = (out) => JSON.parse(out.stdout).endpoints;
  const truth = await run(['endpoints', '--format', 'json', '--capture', both], { base: extra.base, cache: freshCache() });
  const unread = await run(['endpoints', '--format', 'json', '--capture', both, '--max-body', '0'], { base: extraBlobs.base, cache: freshCache() });
  const lacking = await startProxy(extra.base, { blobs: true, blobAnswer: () => ({ status: 404 }) });
  const longer = await startProxy(extra.base, { blobs: true, blobAnswer: (_, bytes) => ({ bytes: Buffer.concat([bytes ?? Buffer.alloc(0), Buffer.from(' ')]) }) });
  const serving = await startProxy(extra.base, { blobs: true, blobView: false });
  const corrupt = await startProxy(extra.base, { blobs: true, blobAnswer: (_, bytes) => ({ bytes: Buffer.from(String(bytes).replace(/\d/, 'x')) }) });
  proxies.push(lacking, longer, serving, corrupt);
  const lackingCache = freshCache();
  const viaLacking = await run(['endpoints', '--format', 'json', '--capture', both], { base: lacking.base, cache: lackingCache });
  const lackingAgain = await run(['endpoints', '--capture', both], { base: lacking.base, cache: lackingCache });
  const viaLonger = await run(['endpoints', '--format', 'json', '--capture', both], { base: longer.base, cache: freshCache() });
  const viaServing = await run(['endpoints', '--format', 'json', '--capture', both], { base: serving.base, cache: freshCache() });
  const viaCorrupt = await run(['endpoints', '--format', 'json', '--capture', BLOB_FIN], { base: corrupt.base, cache: freshCache() });
  check('a blob the server lacks is a body not seen, and the seqs that refer to it are cached as read', () => {
    assert.equal(viaLacking.code, 0, viaLacking.stderr);
    assert.deepEqual(endpointsOf(viaLacking), endpointsOf(unread));
    assert.notDeepEqual(endpointsOf(truth), endpointsOf(unread));
    assert.match(lines(lackingAgain)[1], /^cache: 1 capture cached, 1 read /);
  });
  check('so is one longer than its reference says, of which no more is read', () => {
    assert.equal(viaLonger.code, 0, viaLonger.stderr);
    assert.deepEqual(endpointsOf(viaLonger), endpointsOf(unread));
  });
  check('a server that lists no view=blob is asked for none, and its references are bodies not seen', () => {
    assert.equal(viaServing.code, 0, viaServing.stderr);
    assert.deepEqual(endpointsOf(viaServing), endpointsOf(unread));
    assert.ok(!serving.log.some((u) => u.includes('view=blob') || u.includes('view=entry')), serving.log.filter((u) => /view=(blob|entry)/.test(u)).join(' '));
  });
  check('a blob whose bytes do not hash to its digest is an error, said without the bytes', () => {
    assert.equal(viaCorrupt.code, 1, viaCorrupt.stdout);
    assert.match(viaCorrupt.stderr, /^the server's blob sha256:[0-9a-f]{64} of 20261027-100001-blobs does not hash to its digest/);
  });

  // A capture of many seqs is read a few seqs ahead, its bodies read from their blobs before the seqs after them.
  const MANY = '20261027-110000-many-seqs';
  await upload(extra.base, MANY, NETWORK, { size: 1 });
  const ahead = await startProxy(extra.base, { blobs: true });
  proxies.push(ahead);
  const manyBlobs = await run(['endpoints', '--format', 'json', '--capture', MANY], { base: ahead.base, cache: freshCache() });
  const manyDirect = await run(['endpoints', '--format', 'json', '--capture', MANY], { base: extra.base, cache: freshCache() });
  check('chunks are read a few seqs ahead of the one digested, and its bodies before the chunks after it', () => {
    assert.equal(manyBlobs.code, 0, manyBlobs.stderr);
    assert.deepEqual(JSON.parse(manyBlobs.stdout).endpoints, JSON.parse(manyDirect.stdout).endpoints);
    // One entry a seq. How many chunks were asked for before each body, past
    // the seq whose body it is: the seqs a digest is in, in their order, as
    // the seqs are digested, a body the same as another's included.
    const seqsOf = new Map([...ahead.blobSeqs].map(([digest, seqs]) => [digest, [...seqs].sort((a, b) => a - b)]));
    let chunks = 0;
    const leads = [];
    for (const u of ahead.log) {
      const q = new URL(u, 'http://x').searchParams;
      if (q.get('view') === 'chunk') chunks += 1;
      if (q.get('view') === 'blob') leads.push(chunks - seqsOf.get(q.get('digest')).shift());
    }
    assert.ok(leads.length > 20, `${leads.length} bodies`);
    assert.ok(Math.max(...leads) <= 8, `chunks read ahead of a body: ${leads.join(' ')}`);
    assert.equal(chunks, 52);
  });

  // A capture still recording whose last seq holds events only, as one does while a page is used without traffic.
  const QUIET = '20261027-120000-quiet';
  const HOUR = 3_600_000;
  await ingest(extra.base, QUIET, { op: 'start', label: 'quiet', startedAt: new Date(T0).toISOString(), scope: 'all-tabs', bodies: 'text', redacted: false });
  await ingest(extra.base, QUIET, { op: 'chunk', seq: 1, pages: [], entries: [entryAt(0, 'GET', `${SHOP}/api/orders`, { text: '{"items":[{"id":1001}]}' })] });
  await ingest(extra.base, QUIET, { op: 'chunk', seq: 2, pages: [], entries: [entryAt(2 * HOUR, 'GET', `${SHOP}/api/cart`, { text: '{"id":5001}' })] });
  await ingest(extra.base, QUIET, { op: 'chunk', seq: 3, pages: [], entries: [], events: [{ kind: 'click', t: T0 + 2 * HOUR + 1000, tab: 1, page: 'p1' }] });
  const quiet = await startProxy(extra.base);
  proxies.push(quiet);
  const quietCache = freshCache();
  const quietOne = await run(['endpoints', '--capture', QUIET], { base: quiet.base, cache: quietCache });
  await ingest(extra.base, QUIET, { op: 'chunk', seq: 4, pages: [], entries: [entryAt(2 * HOUR + 60_000, 'GET', `${SHOP}/api/orders/5001`, { text: '{"id":5001}' })] });
  quiet.log.length = 0;
  const quietTwo = await run(['endpoints', '--capture', QUIET, '--format', 'json'], { base: quiet.base, cache: quietCache });
  const quietReads = quiet.log.filter((u) => u.includes('view=chunk&')).map((u) => Number(new URL(u, 'http://x').searchParams.get('seq')));
  check('a seq of events only does not make every seq before it read again: the window runs from the last response', () => {
    assert.equal(quietOne.code, 0, quietOne.stderr);
    assert.equal(quietTwo.code, 0, quietTwo.stderr);
    assert.deepEqual(quietReads, [2, 4]);
    const order = JSON.parse(quietTwo.stdout).endpoints.find((e) => e.path === '/api/orders/{orderId}');
    assert.equal(order.parameters[0].flows[0].from.path, '/api/cart', 'the flow from the seq read again');
  });

  // --- endpoint ---------------------------------------------------------------
  const byTemplate = await at(['endpoint', 'GET /shop/api/orders/{orderId}']);
  const byPath = await at(['endpoint', 'GET', `${BLOG}/shop/api/orders/2001?x=1`]);
  const byOp = await at(['endpoint', 'POST /graphql SearchProducts', '--format', 'json']);
  const none = await at(['endpoint', 'GET /nowhere']);
  const elsewhere = await at(['endpoint', 'GET /shop/api/orders/{orderId}', '--origin', 'cdn.example.test']);
  check('endpoint prints one endpoint, named by its template, a concrete path or URL, or its operation', () => {
    assert.equal(byTemplate.code, 0, byTemplate.stderr);
    const out = lines(byTemplate);
    assert.equal(out[0], `GET ${BLOG}/shop/api/orders/{orderId} · 14 calls in 2 captures · from /shop (12), /shop/orders/{orderId} (2)`);
    assert.equal(out[2], '  {orderId}  integer  14/14  e.g. 1001, 2001, 2002  ← GET /shop/api/orders 200 $.items[].id (8/14) · ← POST /shop/api/orders 201 $.order.id (4/14)');
    assert.equal(out.at(-1), `evidence ${NET_ID} r6 r18 r20 · ${LIGHT_ID} r46`);
    assert.equal(byPath.stdout, byTemplate.stdout);
    const op = JSON.parse(byOp.stdout);
    assert.equal(op.endpoint.operation, 'graphql:SearchProducts');
    assert.deepEqual(op.endpoint.requestBody.leaves, ['$.operationName string 6/6', '$.query string 6/6', '$.variables.q string 6/6']);
  });
  check('endpoint refuses what it does not find', () => {
    assert.equal(none.code, 1);
    assert.match(none.stderr, /^no endpoint GET \/nowhere in acme-shop\. `netcapture endpoints` lists them\.\n$/);
    assert.equal(elsewhere.code, 1);
    assert.match(elsewhere.stderr, /^no endpoint GET \/shop\/api\/orders\/\{orderId\} in acme-shop/);
  });

  // --- channels ---------------------------------------------------------------
  const channels = await at(['channels']);
  check('channels lists the WebSocket and the event stream, by message', () => {
    assert.equal(channels.code, 0, channels.stderr);
    assert.deepEqual(lines(channels), [
      'acme-shop · 2 channels in 2 captures',
      `${BLOG}/sse (SSE)  6 opened in 2 captures  opened by /shop`,
      '  recv  event=tick                  18×  $.i integer · $.token string',
      'ws://blog.example.test:8790/ws  6 opened in 2 captures  opened by /shop',
      '  recv  event=cart.updated           6×  $.cart.id integer · $.cart.total number · $.event string',
      '  recv  event=order.status           6×  $.event string · $.order.id integer · $.status string',
      '  send  type=subscribe               6×  $.channel string · $.type string',
    ]);
  });

  // --- screens, screen and coverage --------------------------------------------
  const screens = await at(['screens']);
  const screensJson = await at(['screens', '--format', 'json']);
  const screensHar = await run(['screens', '--format', 'json'], { base: noViews.base, cache: freshCache() });
  await writeFile(join(dir, 'light.har'), JSON.stringify(LIGHT));
  const screensFile = await run(['screens', '--file', join(dir, 'light.har'), '--format', 'json'], { cache: freshCache(), secret: null });
  const screensLight = await at(['screens', '--capture', LIGHT_ID, '--format', 'json']);
  const screensElsewhere = await at(['screens', '--origin', 'cdn.example.test']);
  check('screens lists the shop\'s screens under their origin, each with its title, visits, first form, links and buttons', () => {
    assert.equal(screens.code, 0, screens.stderr);
    assert.deepEqual(lines(screens), [
      'acme-shop · 2 captures (Oct 27) · 4 screens (3 from page HTML, 1 from page activity) · 0 more linked but never visited',
      BLOG,
      '  GET  /blank                         "blank"                    1 visit',
      '  GET  /shop                          "Shop walk"                6 visits  2 links  4 buttons',
      '  GET  /shop/orders/{orderId}         "Order 1001 – Shop"        2 visits  1 link',
      '  GET  /shop/sign-in                  "Sign in – Shop"           2 visits  form "Sign in" → POST /shop/sign-in (email, password)',
    ]);
    assert.match(screensElsewhere.stdout, /^acme-shop · no screens: no capture holds a top-level document or a navigation on cdn\.example\.test\n$/);
  });
  check('screens --format json is netcapture-inventory/1, the same through the HAR download, and from a --file as from its capture on the server', () => {
    const doc = JSON.parse(screensJson.stdout);
    assert.equal(doc.format, 'netcapture-inventory/1');
    assert.deepEqual(Object.keys(doc), ['captures', 'format', 'project', 'screens']);
    assert.deepEqual(Object.keys(doc.screens[1]), [...Object.keys(doc.screens[1])].sort());
    assert.deepEqual(doc.screens.map((s) => [s.method, s.path, s.visits, s.loads, s.navigations, s.captures, s.visitsWithActions]), [
      ['GET', '/blank', 1, 0, 1, 1, 1],
      ['GET', '/shop', 6, 6, 3, 2, 3],
      ['GET', '/shop/orders/{orderId}', 2, 2, 1, 2, 1],
      ['GET', '/shop/sign-in', 2, 2, 1, 2, 1],
    ]);
    assert.equal(screensHar.code, 0, screensHar.stderr);
    assert.deepEqual(JSON.parse(screensHar.stdout).screens, doc.screens);
    // The events a server numbers by seq, as upload() spread them, and a HAR by its log._events.
    const unnumbered = (out) => JSON.parse(out.stdout).screens.map(({ evidence, latest, ...s }) => s);
    assert.equal(screensFile.code, 0, screensFile.stderr);
    assert.deepEqual(unnumbered(screensFile), unnumbered(screensLight));
  });
  const oneScreen = await at(['screen', 'GET /shop/orders/{orderId}']);
  const concrete = await at(['screen', `${BLOG}/shop/orders/1001?token=x`]);
  const oneJson = await at(['screen', '/shop/sign-in', '--format', 'json']);
  const noScreen = await at(['screen', 'GET /nowhere']);
  const noName = await at(['screen']);
  check('screen prints one screen whole, named by its template, a concrete path or a URL', () => {
    assert.equal(oneScreen.code, 0, oneScreen.stderr);
    assert.deepEqual(lines(oneScreen), [
      `GET ${BLOG}/shop/orders/{orderId} · "Order 1001 – Shop" · 2 visits in 2 captures (1 with page activity)`,
      'read from the HTML of 2 documents, 1 navigation',
      'heading   "Order 1001"',
      'links  1 link to 1 target',
      '  GET /shop ?token                       1 link  "Shop"',
      'calls',
      '  GET    /shop/api/orders/{orderId}             2 calls',
      `evidence ${NET_ID} r22 · ${LIGHT_ID} r22 e19`,
    ]);
    assert.equal(concrete.stdout, oneScreen.stdout);
    const one = JSON.parse(oneJson.stdout);
    assert.deepEqual(Object.keys(one), ['format', 'project', 'screen']);
    assert.deepEqual(one.screen.forms.map((f) => [f.name, f.method, f.action.path, f.fields.map((x) => `${x.name}:${x.type}`), f.tokens]), [['Sign in', 'POST', '/shop/sign-in', ['email:text', 'password:password'], ['_csrf']]]);
    assert.ok(!oneJson.stdout.includes('walk-password-1') && !oneJson.stdout.includes(LIGHT.log.entries.find((e) => e.request.method === 'POST' && /sign-in/.test(e.request.url)).request.postData.text.match(/_csrf=([^&]+)/)[1]), 'no value a person typed, and no token');
  });
  check('screen refuses what it does not find, and what it is not given', () => {
    assert.equal(noScreen.code, 1);
    assert.equal(noScreen.stderr, 'no screen GET /nowhere in acme-shop. `netcapture screens` lists them.\n');
    assert.equal(noName.code, 1);
    assert.match(noName.stderr, /^screen takes a screen/);
  });
  const coverage = await at(['coverage']);
  const coverageNetwork = await at(['coverage', '--capture', NET_ID]);
  const coverageJson = await at(['coverage', '--format', 'json']);
  check('coverage: everything the shop offered was used in the Light walk; the Network-only walk alone cannot say what was clicked', () => {
    assert.equal(coverage.code, 0, coverage.stderr);
    assert.deepEqual(lines(coverage), ['acme-shop · coverage of 4 screens in 2 captures · clicks recorded in 1 capture', 'every link was followed, every form submitted and every button clicked']);
    assert.deepEqual(lines(coverageNetwork), [
      'acme-shop · coverage of 3 screens in 1 capture · clicks recorded in 0 captures',
      'never clicked    not known: no capture recorded page activity (Light and Standard record clicks)',
    ]);
    const doc = JSON.parse(coverageJson.stdout);
    assert.deepEqual(Object.keys(doc), ['coverage', 'format', 'project']);
    assert.deepEqual(Object.keys(doc.coverage), ['captures', 'clicksRecorded', 'controlsNotKnown', 'downloads', 'neverClicked', 'neverSubmitted', 'neverVisited', 'partly', 'routesNotKnown', 'screens', 'skipped']);
  });

  // --- export --format openapi -------------------------------------------------
  const out = join(dir, 'shop.openapi.json');
  const exported = await at(['export', '--format', 'openapi', '--origin', 'blog.example.test', '--out', out]);
  const doc = JSON.parse(await readFile(out, 'utf8'));
  const withExamples = JSON.parse((await at(['export', '--format', 'openapi', '--origin', 'blog.example.test', '--out', '-', '--examples', 'masked'])).stdout);
  const twoOrigins = await at(['export', '--format', 'openapi']);
  const bundle = await at(['export', '--format', 'bundle']);
  check('export --format openapi writes one origin\'s API as OpenAPI 3.1.0', () => {
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(exported.stdout, `wrote ${out} (OpenAPI 3.1.0 · 8 paths · 9 operations · examples: none)\n`);
    assert.deepEqual(openApiProblems(doc), []);
    assert.deepEqual(doc.servers, [{ url: BLOG }]);
    assert.deepEqual(Object.keys(doc.paths), ['/api/lookup', '/graphql', '/shop/api/cart', '/shop/api/cart/customer', '/shop/api/customers/lookup', '/shop/api/orders', '/shop/api/orders/{orderId}', '/shop/sign-in']);
    const get = doc.paths['/shop/api/orders/{orderId}'].get;
    assert.deepEqual(get.parameters.find((p) => p.in === 'path'), { name: 'orderId', in: 'path', required: true, schema: { type: 'integer' } });
    assert.deepEqual(Object.keys(get.responses), ['200', '404']);
    assert.deepEqual(get.responses['200'].content['application/json'].schema.properties.order.required, ['coupon', 'id', 'lines', 'status']);
    assert.ok(get['x-netcapture'].flows.some((f) => f.parameter === 'path:orderId' && f.from === `POST ${BLOG}/shop/api/orders` && f.status === 201 && f.at === '$.order.id' && f.count === 4 && f.of === 14), JSON.stringify(get['x-netcapture'].flows));
    assert.equal(get['x-netcapture'].calls, 14);
    const signIn = doc.paths['/shop/sign-in'].post;
    assert.deepEqual(Object.keys(signIn.requestBody.content), ['application/x-www-form-urlencoded']);
    assert.deepEqual(signIn.requestBody.content['application/x-www-form-urlencoded'].schema.required, ['_csrf', 'email', 'password']);
    assert.deepEqual(signIn.responses['302'].headers.Location.schema, { type: 'string' });
    const graphql = doc.paths['/graphql'].post;
    assert.deepEqual(graphql['x-netcapture-operations'].map((o) => [o.name, o.calls]), [['graphql:SearchProducts', 6]]);
    assert.ok(!JSON.stringify(doc).includes('"examples"'), 'no examples by default');
  });
  check('with --examples masked, the masked examples, and never a credential', () => {
    assert.deepEqual(openApiProblems(withExamples), []);
    const fields = withExamples.paths['/shop/sign-in'].post.requestBody.content['application/x-www-form-urlencoded'].schema.properties;
    assert.deepEqual(fields.password.examples, ['[masked:password]']);
    assert.deepEqual(fields._csrf.examples, ['[masked:token]']);
    const text = JSON.stringify(withExamples);
    assert.ok(!text.includes('walk-password-1') && !text.includes('csrf-walk-7f3a9c2e'));
  });
  check('export names the origins to choose from, and what it does not write', () => {
    assert.equal(twoOrigins.code, 1);
    assert.equal(twoOrigins.stderr, `an OpenAPI document describes one origin; pass --origin with one of: ${BLOG}, http://cdn.example.test:8792\n`);
    assert.equal(bundle.code, 1);
    assert.equal(bundle.stderr, 'export --format bundle is not in this version of netcapture; --format openapi and --format wacz are\n');
  });

  // --- options -----------------------------------------------------------------
  const typesAll = await at(['endpoints', '--types', 'all']);
  const onlyCdn = await at(['endpoints', '--origin', 'cdn.example.test']);
  await writeFile(join(dir, 'rules.txt'), '# the shop\nignore origin cdn.example.test\npath /shop/api/orders/{order}\nsplit POST /graphql by body:$.variables.q\n');
  const ruled = await at(['endpoints', '--rules', join(dir, 'rules.txt')]);
  await writeFile(join(dir, 'bad-rules.txt'), 'path /a/{b}\nnonsense here\n');
  const badRules = await at(['endpoints', '--rules', join(dir, 'bad-rules.txt')]);
  const badTypes = await at(['endpoints', '--types', 'some']);
  check('--types all lists documents and static files too; --origin one origin', () => {
    assert.ok(lines(typesAll).includes('  GET    /shop/orders/{orderId}            2×  200              html  2 captures  /shop/orders/{orderId}'), typesAll.stdout);
    assert.ok(lines(typesAll).includes('  GET    /shop/logo.png                    6×  200              image 2 captures  http://blog.example.test:8790/shop'), typesAll.stdout);
    assert.deepEqual(lines(onlyCdn).slice(2), ['http://cdn.example.test:8792  (serves no pages)', lines(first).at(-1)]);
  });
  check('--rules: an origin ignored, a path named, a split by the body, and the digests read again for a split', () => {
    assert.equal(ruled.code, 0, ruled.stderr);
    const out = lines(ruled);
    assert.match(out[1], /^cache: 0 captures cached, 2 read .* · templates: 1 from rules$/);
    assert.ok(out.some((l) => l.startsWith('  GET    /shop/api/orders/{order} ')), ruled.stdout);
    assert.ok(out.some((l) => /POST {3}\/graphql \?token {2}\$\.variables\.q=tea /.test(l)), ruled.stdout);
    assert.ok(!out.some((l) => l.includes('cdn.example.test')));
    assert.equal(badRules.code, 1);
    assert.equal(badRules.stderr, `--rules ${join(dir, 'bad-rules.txt')}: rules, line 2: unknown rule "nonsense"\n`);
    assert.equal(badTypes.stderr, '--types takes api or all\n');
  });
  check('--refresh reads a capture again whatever the cache holds', () => {
    assert.match(lines(refreshed)[1], /^cache: 1 capture cached, 1 read \(6 chunks, /);
  });

  // --- the cache: recording, collapse, rm, clear --------------------------------
  const cacheDir = join(cache, 'netcapture', serverKey(base), PROJECT);
  check('a finished capture is collapsed into capture.json, private to its user', () => {
    const file = join(cacheDir, 'captures', NET_ID, 'capture.json');
    assert.ok(existsSync(file));
    assert.ok(!existsSync(join(cacheDir, 'captures', NET_ID, 'chunks')));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(cacheDir, 'captures', NET_ID)).mode & 0o777, 0o700);
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes('walk-password-1') && !text.includes('csrf-walk-7f3a9c2e'), 'nothing of a credential is cached');
  });

  const REC = '20261027-150000-recording';
  await upload(reference.base, REC, NETWORK, { size: 13, finish: false, seqs: 2 });
  const recCache = freshCache();
  const recordingOne = await run(['endpoints', '--capture', REC, '--format', 'json'], { base: blobby.base, cache: recCache });
  await upload(reference.base, REC, NETWORK, { size: 13, finish: false, from: 3, seqs: 1 });
  blobby.log.length = 0;
  const recordingTwo = await run(['endpoints', '--capture', REC], { base: blobby.base, cache: recCache });
  const chunkReads = blobby.log.filter((u) => u.includes('view=chunk&')).map((u) => Number(new URL(u, 'http://x').searchParams.get('seq')));
  await upload(reference.base, REC, NETWORK, { size: 13, finish: true, from: 4, seqs: 1 });
  const recordingDone = await run(['endpoints', '--capture', REC, '--format', 'json'], { base: blobby.base, cache: recCache });
  const whole = await at(['endpoints', '--capture', NET_ID, '--format', 'json']);
  check('a capture still recording: a seq added is read, with the seqs of the 30 minutes before it again for their responses, which flows need', () => {
    assert.equal(recordingOne.code, 0, recordingOne.stderr);
    assert.match(lines(recordingTwo)[1], /^cache: 0 captures cached, 1 read \(3 chunks, /);
    assert.deepEqual(chunkReads.sort(), [1, 2, 3]);
  });
  check('once finished, the capture reads as one uploaded whole, and its chunk digests are collapsed', () => {
    const a = JSON.parse(recordingDone.stdout).endpoints;
    const b = JSON.parse(whole.stdout).endpoints.map((e) => ({ ...e, evidence: e.evidence.map((x) => ({ ...x, capture: REC })) }));
    assert.deepEqual(a, b);
    const at0 = join(recCache, 'netcapture', serverKey(blobby.base), PROJECT, 'captures', REC);
    assert.ok(existsSync(join(at0, 'capture.json')) && !existsSync(join(at0, 'chunks')));
  });

  // A capture may be called project.json, as the cache's own file of a project is.
  const collisions = [];
  for (const order of ['capture first', 'project first']) {
    const store = openCache({ root: join(dir, `collide-${collisions.length}`), base });
    try {
      if (order === 'project first') await store.writeProject(PROJECT, { templates: { a: '/a' } });
      await store.writeCapture(PROJECT, 'project.json', { key: { status: 'finished' }, chunks: [] });
      await store.writeChunk(PROJECT, 'chunks', { seq: 1, key: {}, digest: {} });
      if (order === 'capture first') await store.writeProject(PROJECT, { templates: { a: '/a' } });
      collisions.push({ order, project: await store.readProject(PROJECT), capture: await store.readCapture(PROJECT, 'project.json'), chunks: await store.readChunks(PROJECT, 'chunks'), stats: await store.stats() });
    } catch (err) {
      collisions.push({ order, error: err.message });
    }
  }
  check('a capture called project.json or chunks is a capture: the cache keeps captures apart from its own files', () => {
    for (const c of collisions) {
      assert.equal(c.error, undefined, `${c.order}: ${c.error}`);
      assert.deepEqual(c.project, { templates: { a: '/a' } }, c.order);
      assert.deepEqual(c.capture, { key: { status: 'finished' }, chunks: [] }, c.order);
      assert.deepEqual(c.chunks, [{ seq: 1, key: {}, digest: {} }], c.order);
      assert.deepEqual(c.stats.map((x) => [x.project, x.captures]), [[PROJECT, 2]], c.order);
    }
  });

  const removed = await at(['rm', NET_ID, '--project', PROJECT]);
  check('rm removes what the cache holds of the capture', () => {
    assert.equal(removed.code, 0, removed.stderr);
    assert.ok(!existsSync(join(cacheDir, 'captures', NET_ID)));
    assert.ok(existsSync(join(cacheDir, 'captures', LIGHT_ID)));
  });
  const shown = await at(['cache']);
  const status = await at(['status']);
  const cleared = await at(['cache', '--clear', PROJECT]);
  const after = await at(['cache']);
  check('cache says what it holds for the server, status names it, and --clear removes a project\'s', () => {
    assert.equal(shown.code, 0, shown.stderr);
    const [head, row] = lines(shown);
    assert.match(head, new RegExp(`^cache {5}${cache.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/netcapture/${serverKey(base)} · 1 capture · [\\d.]+K$`));
    assert.match(row, /^ {2}acme-shop {12} {3}1 capture {2} *[\d.]+K$/);
    assert.ok(lines(status).includes(head), status.stdout);
    assert.match(cleared.stdout, /^removed cached digests for acme-shop \(1 capture, [\d.]+K\)\n$/);
    assert.match(lines(after)[0], / · 0 captures · 0$/);
    assert.equal(readdirSync(join(cache, 'netcapture', serverKey(base))).length, 0);
  });

  // --- refusals ----------------------------------------------------------------
  await upload(other.base, NET_ID, NETWORK);
  const noProjects = await startProxy(other.base, { noProjectsView: true });
  proxies.push(noProjects);
  const onePrj = await run(['endpoints'], { base: other.base, cache: freshCache() });
  const onePrjListed = await run(['endpoints'], { base: noProjects.base, cache: freshCache() });
  const p2 = await fetch(`${other.base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET }, body: JSON.stringify({ op: 'start', project: 'blog', captureId: '20261027-160000-blog', startedAt: new Date().toISOString() }) });
  await p2.text();
  const twoPrj = await run(['endpoints'], { base: other.base, cache: freshCache() });
  const twoPrjListed = await run(['endpoints'], { base: noProjects.base, cache: freshCache() });
  const noCapture = await at(['endpoints', '--capture', 'nope']);
  const noSecret = await run(['endpoints'], { base, cache: freshCache(), secret: null });
  const badFormat = await at(['channels', '--format', 'yaml']);
  const missingFile = await run(['endpoints', '--file', join(dir, 'none.har')], { cache: freshCache(), secret: null });
  // A HAR whose second entry is not JSON, and holds a terminal's escapes.
  const brokenHar = '{"log":{"version":"1.2","entries":[{"a":1},{"x": \u001b]0;pwned\u0007\u202e}]}}';
  await writeFile(join(dir, 'broken.har'), brokenHar);
  const brokenFile = await run(['endpoints', '--file', join(dir, 'broken.har')], { cache: freshCache(), secret: null });
  const brokenProxy = await startProxy(base, { noChunkViews: true, har: brokenHar });
  proxies.push(brokenProxy);
  const brokenDownload = await run(['endpoints', '--capture', LIGHT_ID], { base: brokenProxy.base, cache: freshCache() });
  check('the project is the server\'s one, or --project names it; what is missing is said', () => {
    assert.equal(onePrj.code, 0, onePrj.stderr);
    assert.equal(lines(onePrj)[0], 'acme-shop · 1 capture (Oct 27) · 52 requests · 10 API endpoints on 2 origins');
    assert.equal(twoPrj.code, 1);
    assert.equal(twoPrj.stderr, 'pass --project <name>: the server has 2 projects (blog, acme-shop)\n');
    assert.equal(noCapture.stderr, 'no capture called nope in acme-shop. `netcapture list --project acme-shop` shows what there is.\n');
    assert.equal(noSecret.code, 1);
    assert.match(noSecret.stderr, /^NETCAPTURE_SECRET is not set/);
    assert.equal(badFormat.stderr, '--format takes text or json\n');
    assert.equal(missingFile.stderr, `${join(dir, 'none.har')}: no such file\n`);
  });
  check('a server without the view of its projects is asked for none: the listing says what they are', () => {
    assert.equal(onePrjListed.code, 0, onePrjListed.stderr);
    assert.deepEqual(lines(onePrjListed), lines(onePrj));
    assert.equal(twoPrjListed.code, 1);
    assert.equal(twoPrjListed.stderr, twoPrj.stderr);
    assert.ok(noProjects.log.every((u) => !u.includes('view=projects')), noProjects.log.join(' '));
  });
  check('a HAR that is not one, from a file or a server, is said to be by where, its text never written to the terminal', () => {
    assert.equal(brokenFile.code, 1);
    assert.equal(brokenFile.stderr, `${join(dir, 'broken.har')}: not a HAR: entry 1, at character 43, is not JSON\n`);
    assert.equal(brokenDownload.code, 1);
    assert.equal(brokenDownload.stderr, `the HAR download of ${LIGHT_ID}: not a HAR: entry 1, at character 43, is not JSON\n`);
  });
} finally {
  for (const proxy of proxies) await proxy.stop();
  await reference.stop();
  await withBlobs.stop();
  await other.stop();
  await extra.stop();
  await rm(dir, { recursive: true, force: true });
}

console.log('reports');
console.log(results.join('\n'));
