// `netcapture export <id> --format wacz`, run as the CLI runs it: the shop
// walks the browser tests record (cli/tests/fixtures/), uploaded to a
// reference server in several seqs with their events, exported through the
// chunk views, through the HAR download of a server without them, and from
// a local --file, the same archive, index, pages and lists each way, its
// _capture read after the entries as Save .har gives it too; through
// a server that gives bodies as blob references in its chunk views, each
// read from its blob with view=blob, and one the server lacks left out as
// not read;
// to standard output, with the summary on standard error; the same bytes
// with SOURCE_DATE_EPOCH; what it prints; --secrets keep and --events all
// said to make a credential; netcapture's secret nowhere; clear refusals,
// of a directory as --out before anything is read among them; a failure
// to write said as --out's, never as the HAR's; and a server's answer that
// is not JSON, or an error page, said without the escapes it holds; a
// request the server stalls given up, and sent again; the chunks read
// ahead given up once the export stops reading; and a few bodies read again
// at a time, and chunks read ahead held to 64 MB.
//
//   node cli/tests/wacz-command.test.mjs
//
// The CLI runs with the server and the secret in an otherwise empty
// environment, so it reads no .env file of the user's.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';
import { CliError, createClient } from '../lib/client.mjs';
import { CONCURRENCY, blobBodies, createReader } from '../inventory/reader.mjs';
import { parseRules } from '../inventory/rules.mjs';
import { parseCdx, plainOf, readWacz } from './wacz-read.mjs';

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

const SECRET = 'wacz-test-secret-9f3e';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('fixtures/', import.meta.url));
const PROJECT = 'acme-shop';
const NET_ID = '20261027-141752-shop-network';
const LIGHT_ID = '20261027-141755-shop-light';
const har = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const NETWORK = har('acme-shop-network.har');
const LIGHT = har('acme-shop-light.har');
const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const EPOCH = String(Date.UTC(2026, 9, 27, 16) / 1000);

const dir = await mkdtemp(join(tmpdir(), 'netcapture-wacz-command-'));

/**
 * The CLI's exit code, stdout (a Buffer) and stderr. With `fileBlocks`, it
 * runs with the files it writes limited to that many blocks of 512 bytes
 * (`ulimit -f`), past which a write fails with EFBIG, as on a full disk.
 */
async function run(args, { base, secret = SECRET, cwd = dir, env = {}, fileBlocks = null } = {}) {
  const environment = { PATH: process.env.PATH, XDG_CACHE_HOME: join(dir, 'cache'), SOURCE_DATE_EPOCH: EPOCH, ...(base ? { NETCAPTURE_URL: base } : {}), ...(secret ? { NETCAPTURE_SECRET: secret } : {}), ...env };
  const [command, argv] = fileBlocks === null ? [process.execPath, [CLI, ...args]] : ['/bin/sh', ['-c', `ulimit -f ${fileBlocks} && exec "$0" "$@"`, process.execPath, CLI, ...args]];
  try {
    const { stdout, stderr } = await promisify(execFile)(command, argv, { env: environment, cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer' });
    return { code: 0, stdout, stderr: stderr.toString() };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? Buffer.alloc(0), stderr: err.stderr?.toString() ?? String(err) };
  }
}

/** Upload a HAR's log as capture `id` in seqs of `size` entries, each with its pages and the events up to its last entry, as the extension sends them. */
async function upload(base, id, { log }, { size = 9 } = {}) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' }, body: JSON.stringify({ project: PROJECT, captureId: id, ...body }) });
    assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
  };
  const c = log._capture;
  await post({ op: 'start', label: c.label, startedAt: c.startedAt, scope: 'all-tabs', bodies: 'text', redacted: false, policy: c.policy });
  const events = log._events ?? [];
  const placed = new Set();
  let seq = 0;
  for (let i = 0; i < log.entries.length; i += size) {
    seq += 1;
    const slice = log.entries.slice(i, i + size);
    const last = Math.max(...slice.map((e) => Date.parse(e.startedDateTime)));
    const final = i + size >= log.entries.length;
    const own = events.filter((e) => !placed.has(e) && (final || e.t <= last));
    for (const e of own) placed.add(e);
    const pages = log.pages.filter((p) => slice.some((e) => e.pageref === p.id) && !log.entries.slice(0, i).some((e) => e.pageref === p.id));
    await post({ op: 'chunk', seq, pages, entries: slice, ...(own.length ? { events: own } : {}) });
  }
  await post({ op: 'finish', endedAt: c.endedAt, entries: log.entries.length, chunks: seq, events: events.length });
}

/**
 * A proxy in front of `target` that can say the server has no chunk views,
 * as a server of release 1.0 has none; give the bodies of its chunk views
 * as blob references, as one with the blobs feature does, and serve their
 * blobs with view=blob, which it lists, but those `lacks(digest)` is true
 * for; and with `answer`,
 * answer a request itself when answer(url) gives { status, body }, never
 * answer it for { stall: true }, and stop after the first `cutAt` bytes of
 * the upstream's answer for { cutAt }, the request then held open; with
 * `rewrite`, give rewrite(url, json) for the upstream's JSON. `log`
 * is every request it was sent; `held` counts those held open, and those of
 * them the client closed.
 */
async function startProxy(target, { noChunkViews = false, blobs = false, lacks = () => false, answer = null, rewrite = null } = {}) {
  const log = [];
  const stored = new Map();
  const held = { open: 0, closed: 0 };
  const hold = (req) => {
    held.open += 1;
    req.socket.on('close', () => (held.closed += 1));
  };
  const server = createServer(async (req, res) => {
    log.push(req.url);
    const url = new URL(req.url, 'http://x');
    const own = answer?.(url);
    if (own?.stall) return hold(req);
    if (own && own.cutAt === undefined) {
      res.writeHead(own.status, { 'content-type': 'text/html' });
      return res.end(own.body);
    }
    if (blobs && url.searchParams.get('view') === 'blob') {
      const digest = url.searchParams.get('digest');
      const bytes = lacks(digest) ? undefined : stored.get(digest);
      res.writeHead(bytes ? 200 : 404, { 'content-type': bytes ? 'application/octet-stream' : 'application/json' });
      return res.end(bytes ?? JSON.stringify({ error: 'no such blob' }));
    }
    const upstream = await fetch(`${target}${url.pathname}${url.search}`, { headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' } });
    let body = Buffer.from(await upstream.arrayBuffer());
    if (url.pathname === '/api/ingest' && (noChunkViews || blobs)) {
      const caps = JSON.parse(body);
      caps.views = caps.views.filter((v) => !(noChunkViews && (v === 'chunks' || v === 'chunk')));
      if (blobs) caps.views.push('blob');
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
          holder._blob = { digest, bytes: bytes.length };
          delete holder.text;
        }
      }
      body = Buffer.from(JSON.stringify(chunk));
    }
    if (rewrite && upstream.ok) body = Buffer.from(JSON.stringify(rewrite(url, JSON.parse(body))));
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    if (own?.cutAt !== undefined) {
      res.write(body.subarray(0, own.cutAt));
      return hold(req);
    }
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stop = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return { base: `http://127.0.0.1:${server.address().port}`, log, held, stop };
}

/** What `promise` gives, or an error once `ms` have gone by: a read that hangs fails its check, and does not hang the tests. */
const within = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms).unref())]);

/** The files of a WACZ that come from the capture's traffic, which every way of reading it gives the same. */
const TRAFFIC = ['archive/data.warc.gz', 'indexes/index.cdx', 'pages/pages.jsonl', 'netcapture/skipped.jsonl', 'netcapture/events.jsonl'];
const sameTraffic = (a, b) => {
  for (const name of TRAFFIC) {
    assert.equal(a.files.has(name), b.files.has(name), name);
    if (a.files.has(name)) assert.ok(a.files.get(name).equals(b.files.get(name)), `${name} differs`);
  }
};
const lines = (text) => text.trimEnd().split('\n');

const reference = await startReferenceServer({ secret: SECRET, name: 'netcapture-wacz-command-' });
const proxies = [];
try {
  await upload(reference.base, NET_ID, NETWORK);
  await upload(reference.base, LIGHT_ID, LIGHT, { size: 7 });
  const base = reference.base;

  // --- through the chunk views -----------------------------------------------------
  const net = await run(['export', NET_ID, '--format', 'wacz'], { base });
  const netBytes = await readFile(join(dir, `${NET_ID}.wacz`));
  const netWacz = readWacz(netBytes);
  check('export <id> --format wacz reads the capture through the chunk views and writes <id>.wacz where it runs', () => {
    assert.equal(net.code, 0, net.stderr);
    assert.deepEqual(lines(net.stdout.toString()), [
      'reading 52 requests in 6 chunks',
      `wrote ${NET_ID}.wacz (${(netBytes.length / 1024).toFixed(1)}K)`,
      '  pages      5 top-level documents with a stored body',
      '  responses  33 with bodies · 1 redirect · 3 WebSocket channels (provisional records)',
      '  skipped    9 (binary (Text only) 3 · beacon 3 · event stream 3) → netcapture/skipped.jsonl',
      '  events     none written',
      '  secrets    secret headers removed and requests masked again; storage and log events left out (--events all to include);',
      '             tokens a server issued may still be in requests, responses and URLs',
      'replayable offline in ReplayWeb.page, with the bodies the capture kept (Full site keeps every body)',
    ]);
    assert.equal(net.stderr, '');
  });
  check('the WACZ names the capture, its project and policy, the version that wrote it, and SOURCE_DATE_EPOCH as when', () => {
    const dp = netWacz.datapackage;
    assert.equal(dp.title, 'shop network');
    assert.equal(dp.software, `netcapture ${VERSION}`);
    assert.equal(dp.created, '2026-10-27T16:00:00Z');
    assert.equal(dp.netcapture.captureId, NET_ID);
    assert.equal(dp.netcapture.project, PROJECT);
    assert.equal(dp.netcapture.policy.preset, 'network');
    const capture = JSON.parse(netWacz.files.get('netcapture/capture.json'));
    assert.equal(capture.capture.id, NET_ID);
    assert.equal(capture.capture.status, 'finished');
    assert.equal(capture.export.secrets, 'strip');
  });
  const fromFile = await run(['export', '--format', 'wacz', '--file', join(FIXTURES, 'acme-shop-network.har'), '--out', join(dir, 'from-file.wacz')], { secret: null });
  const fileWacz = readWacz(await readFile(join(dir, 'from-file.wacz')));
  check('--file exports a local HAR with no server and no secret: the same archive, index, pages and lists', () => {
    assert.equal(fromFile.code, 0, fromFile.stderr);
    assert.equal(lines(fromFile.stdout.toString())[0], `reading ${join(FIXTURES, 'acme-shop-network.har')}`);
    sameTraffic(netWacz, fileWacz);
    assert.equal(fileWacz.datapackage.netcapture.captureId, NET_ID);
  });
  // The extension's Save .har gives its members in this order: _capture after the entries.
  const { pages: savedPages, entries: savedEntries, _capture: savedCapture, ...savedRest } = NETWORK.log;
  await writeFile(join(dir, 'saved.har'), JSON.stringify({ log: { ...savedRest, pages: savedPages, entries: savedEntries, _capture: savedCapture } }));
  const fromSaved = await run(['export', '--format', 'wacz', '--file', join(dir, 'saved.har'), '--out', join(dir, 'saved.wacz')], { secret: null });
  check('--file reads the _capture of a HAR wherever it is, after its entries as Save .har writes it', () => {
    assert.equal(fromSaved.code, 0, fromSaved.stderr);
    const w = readWacz(readFileSync(join(dir, 'saved.wacz')));
    assert.deepEqual([w.datapackage.title, w.datapackage.netcapture.captureId, w.datapackage.netcapture.project, w.datapackage.netcapture.policy?.preset], ['shop network', NET_ID, PROJECT, 'network']);
    sameTraffic(fileWacz, w);
  });
  const light = await run(['export', LIGHT_ID, '--format', 'wacz', '--out', join(dir, 'light.wacz')], { base });
  const lightWacz = readWacz(await readFile(join(dir, 'light.wacz')));
  const lightHar = await (await fetch(`${base}/api/captures/${LIGHT_ID}?project=${PROJECT}`, { headers: { 'x-netcapture-secret': SECRET } })).json();
  const lightFile = await run(['export', '--format', 'wacz', '--file', join(FIXTURES, 'acme-shop-light.har'), '--out', join(dir, 'light-file.wacz')], { secret: null });
  check('a capture with page activity: its events, from each seq, in netcapture/events.jsonl as recorded', () => {
    assert.equal(light.code, 0, light.stderr);
    assert.ok(lines(light.stdout.toString()).includes('  events     37 → netcapture/events.jsonl'), light.stdout.toString());
    const eventsOf = (w) => w.files.get('netcapture/events.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
    // In seq order, as the server gives them, which is that of the HAR download.
    assert.deepEqual(eventsOf(lightWacz), lightHar.log._events);
    assert.equal(lightFile.code, 0, lightFile.stderr);
    const fromFile = readWacz(readFileSync(join(dir, 'light-file.wacz')));
    for (const name of TRAFFIC.filter((n) => n !== 'netcapture/events.jsonl')) assert.ok(lightWacz.files.get(name).equals(fromFile.files.get(name)), name);
    const byId = (list) => [...list].sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(byId(eventsOf(fromFile)), byId(LIGHT.log._events));
  });

  // --- a server without chunk views -------------------------------------------------
  const old = await startProxy(base, { noChunkViews: true });
  proxies.push(old);
  const viaHar = await run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, 'via-har.wacz')], { base: old.base });
  check('a server without chunk views, as one of release 1.0: the HAR download, read a piece at a time, gives the same', () => {
    assert.equal(viaHar.code, 0, viaHar.stderr);
    assert.equal(lines(viaHar.stdout.toString())[0], 'reading 52 requests through the HAR download');
    sameTraffic(netWacz, readWacz(readFileSync(join(dir, 'via-har.wacz'))));
    assert.ok(!old.log.some((u) => /view=chunk/.test(u)));
  });

  // --- blob references -----------------------------------------------------------
  const blobs = await startProxy(base, { blobs: true });
  proxies.push(blobs);
  const viaBlobs = await run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, 'via-blobs.wacz')], { base: blobs.base });
  const digestOf = (holder) => `sha256:${createHash('sha256').update(Buffer.from(holder.text, holder.encoding === 'base64' || holder._encoding === 'base64' ? 'base64' : 'utf8')).digest('hex')}`;
  const withBodies = NETWORK.log.entries.flatMap((e) => [e.request.postData, e.response.content]).filter((h) => h?.text).map(digestOf);
  check('a body a chunk view gives as a blob reference is read from its blob with view=blob, whatever its type, and the WACZ is the same', () => {
    assert.equal(viaBlobs.code, 0, viaBlobs.stderr);
    sameTraffic(netWacz, readWacz(readFileSync(join(dir, 'via-blobs.wacz'))));
    const asked = blobs.log.filter((u) => /view=blob/.test(u)).map((u) => new URL(u, 'http://x').searchParams.get('digest'));
    // Each once: a body the same as another's is read once.
    assert.deepEqual(asked.sort(), [...new Set(withBodies)].sort());
    assert.ok(!blobs.log.some((u) => /view=entry/.test(u)), 'no entry is read again');
  });
  // The first JSON response's blob, which the server lacks.
  const lost = digestOf(NETWORK.log.entries.find((e) => /json/.test(e.response.content.mimeType ?? '') && e.response.content.text).response.content);
  const lacking = await startProxy(base, { blobs: true, lacks: (digest) => digest === lost });
  proxies.push(lacking);
  const viaLacking = await run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, 'via-lacking.wacz')], { base: lacking.base });
  check("a body whose blob the server lacks is left out as not read, and says so", () => {
    assert.equal(viaLacking.code, 0, viaLacking.stderr);
    const w = readWacz(readFileSync(join(dir, 'via-lacking.wacz')));
    const skipped = w.files.get('netcapture/skipped.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(skipped.some((s) => s.reason === 'body-unread' && s.detail === 'its blob is not on the server'), JSON.stringify(skipped.map((s) => [s.reason, s.detail])));
    assert.ok(w.index.length < netWacz.index.length);
  });

  // --- a server that stalls ---------------------------------------------------------
  // Read in this process, with a short idle limit: what the export reads through.
  const readerOf = (proxyBase, options = {}) => createReader({ client: createClient({ base: proxyBase, secret: SECRET, flag: () => null }), cache: null, rules: parseRules(''), ...options });
  const row = { id: NET_ID, entries: NETWORK.log.entries.length };
  const drain = async (reader) => {
    let entries = 0;
    for await (const item of reader.items(row, PROJECT, { bodies: () => [] })) if (item.kind === 'entry') entries += 1;
    return entries;
  };
  const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
  let firstOfSeq2 = true;
  const stallOnce = await startProxy(base, { answer: (url) => (url.searchParams.get('view') === 'chunk' && url.searchParams.get('seq') === '2' && firstOfSeq2 ? ((firstOfSeq2 = false), { stall: true }) : null) });
  proxies.push(stallOnce);
  const retried = await outcome(within(drain(readerOf(stallOnce.base, { idleMs: 1500 })), 20_000));
  const cut = await startProxy(base, { noChunkViews: true, answer: (url) => (url.pathname === `/api/captures/${NET_ID}` && !url.searchParams.has('view') ? { cutAt: 4000 } : null) });
  proxies.push(cut);
  const started = performance.now();
  const stalledDownload = await outcome(within(drain(readerOf(cut.base, { idleMs: 1500 })), 20_000));
  const stalledAfter = performance.now() - started;
  check('a request the server sends nothing for, its head or the next piece of its body, is given up: a chunk asked again, a HAR download said to stall', () => {
    assert.equal(retried.error, undefined, retried.error?.message);
    assert.equal(retried.value, NETWORK.log.entries.length);
    assert.equal(stallOnce.log.filter((u) => /view=chunk&seq=2$/.test(u)).length, 2);
    assert.ok(stalledDownload.error instanceof CliError, stalledDownload.error?.message ?? 'it read through');
    assert.match(stalledDownload.error.message, new RegExp(`^the server sent nothing for 1.5 seconds: /api/captures/${NET_ID}\\?project=${PROJECT}$`));
    // Given up once the limit has passed, and not before.
    assert.ok(stalledAfter >= 1500, `${stalledAfter} ms`);
  });
  const stallLater = await startProxy(base, { answer: (url) => (url.searchParams.get('view') === 'chunk' && url.searchParams.get('seq') !== '1' ? { stall: true } : null) });
  proxies.push(stallLater);
  const early = await outcome(
    within(
      (async () => {
        for await (const item of readerOf(stallLater.base).items(row, PROJECT, { bodies: () => [] })) {
          if (item.kind !== 'entry') continue;
          // Until a read ahead reaches the server, which holds it: on a loaded machine the first entry can come before one has.
          for (let i = 0; i < 100 && stallLater.held.open < 1; i++) await new Promise((resolve) => setTimeout(resolve, 50));
          break;
        }
      })(),
      20_000,
    ),
  );
  // The reads ahead, which the server holds, are closed once the export stops reading.
  for (let i = 0; i < 40 && stallLater.held.closed < stallLater.held.open; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  check('the chunks read ahead are given up once the export stops reading, as when writing failed', () => {
    assert.equal(early.error, undefined, early.error?.message);
    assert.ok(stallLater.held.open >= 1, 'no read ahead was held');
    assert.equal(stallLater.held.closed, stallLater.held.open);
  });

  // --- memory -------------------------------------------------------------------------
  // A capture of two seqs of 30 entries, each with a body, given as blob references.
  const MANY_ID = '20261027-150000-many-bodies';
  const manyEntries = Array.from({ length: 60 }, (_, i) => ({ ...NETWORK.log.entries.find((e) => e.response.content.text && e.response.status === 200), pageref: undefined, startedDateTime: new Date(Date.UTC(2026, 9, 27, 15) + i).toISOString(), _requestId: `many-${i}` }));
  for (const [i, e] of manyEntries.entries()) e.request = { ...e.request, url: `https://shop.example.com/api/item/${i}` };
  await upload(base, MANY_ID, { log: { ...NETWORK.log, _capture: { ...NETWORK.log._capture, id: MANY_ID }, pages: [], entries: manyEntries, _events: [] } }, { size: 30 });
  const asBlobs = await startProxy(base, { blobs: true });
  proxies.push(asBlobs);
  const heldBlobs = await startProxy(base, { blobs: true, rewrite: (url, json) => (url.searchParams.get('view') === 'chunks' ? { ...json, chunks: json.chunks.map((c) => ({ ...c, bytes: 40_000_000 })) } : json) });
  proxies.push(heldBlobs);
  /** At the first entry: how many view=blob and view=chunk requests the proxy had been sent; and how many entries came, with their bodies. */
  const firstSeen = async (proxy) => {
    let first = null;
    let bodies = 0;
    let entries = 0;
    for await (const item of readerOf(proxy.base).items({ id: MANY_ID, entries: 60 }, PROJECT, { bodies: blobBodies })) {
      if (item.kind !== 'entry') continue;
      first ??= { entry: proxy.log.filter((u) => /view=blob/.test(u)).length, chunk: proxy.log.filter((u) => /view=chunk&/.test(u)).length };
      entries += 1;
      if (typeof item.value.response.content.text === 'string') bodies += 1;
    }
    return { ...first, entries, bodies };
  };
  const windowed = await firstSeen(asBlobs);
  const byBytes = await firstSeen(heldBlobs);
  check("the export holds a few bodies read from blobs at a time, not a chunk's: each is read as its entry comes, at most 4 ahead", () => {
    assert.deepEqual([windowed.entries, windowed.bodies], [60, 60]);
    assert.ok(windowed.entry <= 1 + CONCURRENCY, `${windowed.entry} bodies read before the first entry was taken`);
  });
  check('the chunks read ahead are held to 64 MB by the sizes the chunk list gives, past the one being read', () => {
    assert.deepEqual([byBytes.entries, byBytes.bodies], [60, 60]);
    assert.equal(byBytes.chunk, 1, `${byBytes.chunk} chunks of 40 MB read before the first entry was taken`);
    assert.equal(windowed.chunk, 2);
  });

  // --- standard output, reproducibility ---------------------------------------------
  const toStdout = await run(['export', NET_ID, '--format', 'wacz', '--out', '-'], { base });
  check('--out - writes the WACZ to standard output, and what it says to standard error', () => {
    assert.equal(toStdout.code, 0, toStdout.stderr);
    const w = readWacz(toStdout.stdout);
    sameTraffic(netWacz, w);
    assert.ok(w.zip.entries.get('archive/data.warc.gz').flags & 0x0008, 'the WARC is followed by a data descriptor');
    assert.match(toStdout.stderr, /^reading 52 requests in 6 chunks\nwrote the WACZ to standard output \([\d.]+K\)\n/);
  });
  const again = await run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, 'again.wacz')], { base });
  check('the same capture exports to the same bytes', () => {
    assert.equal(again.code, 0, again.stderr);
    assert.ok(readFileSync(join(dir, 'again.wacz')).equals(netBytes));
  });

  // --- secrets ----------------------------------------------------------------------
  const keep = await run(['export', NET_ID, '--format', 'wacz', '--secrets', 'keep', '--events', 'all', '--out', join(dir, 'keep.wacz')], { base });
  check('--secrets keep and --events all are said to make the WACZ a credential', () => {
    assert.equal(keep.code, 0, keep.stderr);
    const out = lines(keep.stdout.toString());
    assert.ok(out.includes('  secrets    secret headers, requests and events kept as recorded (--secrets keep); storage and log events included (--events all);'), keep.stdout.toString());
    assert.ok(out.includes('             this WACZ is a credential: keep it as you keep the capture'));
    assert.match(readWacz(readFileSync(join(dir, 'keep.wacz'))).datapackage.description, /credential/);
  });
  check('netcapture\'s secret is in no WACZ, nor anything the CLI printed', () => {
    for (const file of ['%s.wacz', 'light.wacz', 'via-har.wacz', 'via-blobs.wacz', 'keep.wacz'].map((f) => f.replace('%s', NET_ID))) assert.ok(!plainOf(readWacz(readFileSync(join(dir, file)))).includes(SECRET), file);
    assert.ok(![net, light, viaHar, keep].some((r) => r.stdout.includes(SECRET) || r.stderr.includes(SECRET)));
  });

  // --- refusals ---------------------------------------------------------------------
  const watched = await startProxy(base);
  proxies.push(watched);
  const refusals = await Promise.all([
    run(['export', '--format', 'wacz'], { base }),
    run(['export', NET_ID, '--format', 'wacz', '--file', join(FIXTURES, 'acme-shop-network.har')], { base }),
    run(['export', NET_ID, '--format', 'wacz', '--secrets', 'some'], { base }),
    run(['export', NET_ID, '--format', 'wacz', '--events', 'storage'], { base }),
    run(['export', '--format', 'wacz', '--file', join(dir, 'missing.har')], { secret: null }),
    run(['export', '--format', 'wacz', '--file', join(FIXTURES, 'wacz-keys.json'), '--out', join(dir, 'not-a-har.wacz')], { secret: null }),
    run(['export', '20261027-000000-nothing', '--format', 'wacz', '--project', PROJECT], { base }),
    run(['export', NET_ID, '--format', 'bundle'], { base }),
    run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, 'no-such-dir', 'x.wacz')], { base }),
    run(['export', NET_ID, '--format', 'wacz', '--out', dir], { base: watched.base }),
    run(['export', '--format', 'wacz', '--file', join(FIXTURES, 'acme-shop-network.har'), '--out', join(dir, 'full.wacz')], { secret: null, fileBlocks: 8 }),
    run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, 'full-too.wacz')], { base, fileBlocks: 8 }),
  ]);
  check('refusals: no capture, both a capture and a file, unknown values, a file that is not there or not a HAR, an unknown id, a bundle, a directory that is not there', () => {
    const said = refusals.map((r) => [r.code, r.stderr.trim()]);
    assert.deepEqual(said.slice(0, 5), [
      [1, 'export --format wacz takes the id of a capture, or --file <path.har>'],
      [1, 'export --format wacz takes a capture id or --file <path.har>, not both'],
      [1, '--secrets takes strip or keep'],
      [1, '--events takes network or all'],
      [1, `${join(dir, 'missing.har')}: no such file`],
    ]);
    assert.equal(said[5][0], 1);
    assert.equal(said[5][1], `${join(FIXTURES, 'wacz-keys.json')}: not a HAR: it has no log`);
    assert.equal(said[6][0], 1);
    assert.match(said[6][1], /no capture called 20261027-000000-nothing in acme-shop/);
    assert.deepEqual(said[7], [1, 'export --format bundle is not in this version of netcapture; --format openapi and --format wacz are']);
    assert.equal(said[8][0], 1);
    assert.match(said[8][1], /^--out .*no-such-dir.*: no such directory$/);
  });
  // A server, or a proxy before one, that answers with what is not JSON, or an error page, holding terminal escapes.
  const ESCAPES = '\u001b]0;pwned\u0007\u001b[2J\u001b]8;;https://example.test/\u0007here\u001b]8;;\u0007';
  const hostile = [];
  const listing = (url) => url.pathname === '/api/captures' && url.searchParams.has('before');
  for (const [view, status] of [['chunk', 200], ['chunks', 500], ['blob', 200], ['blob', 502], ['listing', 200], ['listing', 502]]) {
    const asked = (url) => (view === 'listing' ? listing(url) : url.searchParams.get('view') === view);
    const proxy = await startProxy(base, { blobs: view === 'blob', answer: (url) => (asked(url) ? { status, body: `${ESCAPES} not JSON <html>` } : null) });
    proxies.push(proxy);
    hostile.push([view, status, await run(['export', NET_ID, '--format', 'wacz', '--out', join(dir, `hostile-${view}-${status}.wacz`)], { base: proxy.base })]);
  }
  check('a server\'s answer that is not JSON, or an error page, is said without its bytes: no escape reaches the terminal', () => {
    for (const [view, status, r] of hostile) {
      assert.equal(r.code, 1, `view=${view}: ${r.stderr}`);
      assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(r.stderr), `view=${view}: ${JSON.stringify(r.stderr)}`);
      assert.match(r.stderr, status !== 200 ? /^50[02] [A-Za-z ]+: \\u001b\]0;pwned/ : view === 'blob' ? /does not hash to its digest/ : /not JSON/, `view=${view}`);
    }
  });
  check('--out naming a directory is refused before the capture is read, and a failure to write is said as --out\'s, not the HAR\'s', () => {
    const said = refusals.slice(9).map((r) => [r.code, r.stderr.trim()]);
    assert.deepEqual(said[0], [1, `--out ${dir}: a directory; give the file to write, such as ${join(dir, `${NET_ID}.wacz`)}`]);
    assert.ok(!watched.log.some((u) => /view=chunk/.test(u)), watched.log.join(' '));
    for (const [code, stderr] of said.slice(1)) {
      assert.equal(code, 1);
      assert.match(stderr, /^--out .*full(-too)?\.wacz: EFBIG: file too large, write$/);
    }
  });
  // --- snapshots and screenshots, through view=blob ----------------------------------
  // A capture of Full site on a server with the blobs feature: its snapshot's
  // document and its screenshot uploaded as blobs, which its events refer to.
  const blobbed = await startReferenceServer({ secret: SECRET, name: 'netcapture-wacz-blobs-', env: { NETCAPTURE_FEATURES: 'policy,events,blobs' } });
  try {
    const SHOT_ID = '20261027-160000-shop-full';
    const ingest = async (body) => {
      const res = await fetch(`${blobbed.base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' }, body: JSON.stringify({ project: PROJECT, captureId: SHOT_ID, ...body }) });
      assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
    };
    const ref = async (bytes, encoding) => {
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      await ingest({ op: 'blob', digest, bytes: bytes.length, ...(encoding === 'base64' ? { data: bytes.toString('base64') } : { text: bytes.toString('utf8') }) });
      return { digest, bytes: bytes.length };
    };
    const document = NETWORK.log.entries.find((e) => e._resourceType === 'Document' && e.response.status === 200);
    const page = NETWORK.log.pages.find((p) => p.id === document.pageref);
    const t = Date.parse(document.startedDateTime) + 500;
    const docRef = await ref(Buffer.from(`<!DOCTYPE html><meta charset="utf-8"><meta name="nc-snapshot" content="1"><html><body><h1>Shop</h1><p>Seen in the snapshot only</p><link rel="stylesheet" href="../w/http/blog.example.test:8790/shop/app.css"></body></html>`));
    const shotRef = await ref(Buffer.from('RIFF....WEBPVP8 shot-bytes'), 'base64');
    const events = [
      { id: 'w.1', kind: 'snapshot', t, tab: document._tabId ?? 1, top: true, url: document.request.url, page: page.id, reason: 'load', detail: { format: 'snapshot/1', doc: { mimeType: 'text/html', _blob: docRef }, resources: [] } },
      { id: 'w.2', kind: 'screenshot', t: t + 10, tab: document._tabId ?? 1, top: true, url: document.request.url, page: page.id, reason: 'load', w: 10, h: 10, detail: { image: { mimeType: 'image/webp', encoding: 'base64', _blob: shotRef } } },
    ];
    await ingest({ op: 'start', label: 'shop full', startedAt: NETWORK.log._capture.startedAt, scope: 'all-tabs', bodies: 'all', redacted: false, policy: { ...NETWORK.log._capture.policy, preset: 'full', maskCredentials: true } });
    await ingest({ op: 'chunk', seq: 1, pages: NETWORK.log.pages, entries: NETWORK.log.entries, events });
    await ingest({ op: 'finish', endedAt: NETWORK.log._capture.endedAt, entries: NETWORK.log.entries.length, chunks: 1, events: events.length });
    const full = await run(['export', SHOT_ID, '--format', 'wacz', '--out', join(dir, 'full.wacz')], { base: blobbed.base });
    const fullWacz = readWacz(await readFile(join(dir, 'full.wacz')));
    const urns = fullWacz.index.map(parseCdx).filter((l) => l.json.url.startsWith('urn:'));
    check("export reads a snapshot's document and a screenshot's image with view=blob, and writes them as the page's DOM record, text and thumbnail", () => {
      assert.equal(full.code, 0, full.stderr);
      assert.deepEqual(urns.map((l) => l.json.url).sort(), [`urn:netcapture:dom:${document.request.url}`, `urn:thumbnail:${fullWacz.pages.find((p) => p.id === page.id).url}`].sort());
      assert.equal(fullWacz.pages.find((p) => p.id === page.id).text, 'Shop Seen in the snapshot only');
      assert.ok(lines(full.stdout.toString()).includes('  extras     1 DOM snapshot (urn:netcapture:dom), the text of 1 page · 1 thumbnail'), full.stdout.toString());
      const dom = plainOf(fullWacz).toString('utf8');
      assert.ok(dom.includes('href="http://blog.example.test:8790/shop/app.css"'));
    });
    // Its download, as `get` writes it: entries' bodies put back, events' blobs never.
    const harText = await (await fetch(`${blobbed.base}/api/captures/${SHOT_ID}?project=${PROJECT}`, { headers: { 'x-netcapture-secret': SECRET } })).text();
    await writeFile(join(dir, 'full.har'), harText);
    const fromHar = await run(['export', '--format', 'wacz', '--file', join(dir, 'full.har'), '--out', join(dir, 'full-file.wacz')], { secret: null });
    const fileUrns = readWacz(await readFile(join(dir, 'full-file.wacz'))).index.map(parseCdx).filter((l) => l.json.url.startsWith('urn:'));
    check('from a local HAR, which holds no blob, no snapshot or thumbnail is written, and the summary says why', () => {
      assert.equal(fromHar.code, 0, fromHar.stderr);
      assert.equal(fileUrns.length, 0);
      assert.ok(lines(fromHar.stdout.toString()).includes('  extras     1 snapshot and 1 thumbnail not written: they are blobs of the server, which a HAR does not hold; export the capture by its id'), fromHar.stdout.toString());
    });
  } finally {
    await blobbed.stop();
  }

  const left = (await readdir(dir)).filter((f) => f.includes('.partial-'));
  check('no partial file is left behind, after a failure either', () => {
    assert.deepEqual(left, []);
  });
} finally {
  for (const proxy of proxies) await proxy.stop();
  await reference.stop();
  await rm(dir, { recursive: true, force: true });
}

console.log('wacz-command');
console.log(results.join('\n'));
