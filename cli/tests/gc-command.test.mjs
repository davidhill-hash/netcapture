// `netcapture gc`: what it prints, and how it exits, for the scripts that
// read it, against the reference server with the blobs feature and without.
//
//   node cli/tests/gc-command.test.mjs
//
// `gc --project <name> --dry-run` walks view=blobs and says what a sweep of the
// project would remove, `gc --project <name>` sweeps it, and `gc --list` lists
// every project that has blobs, marking those with no capture left. A proxy in
// front of the server makes a write land between two of gc's requests, which
// the server then refuses as it would any, and answers some requests itself,
// for what gc does when a server is busy, fails, or says something it should
// not. The CLI runs with the server and the secret in an otherwise empty
// environment, so it reads no .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
const cacheDir = await mkdtemp(join(tmpdir(), 'netcapture-gc-'));

/** The CLI's exit code, stdout and stderr, run against `base` with nothing else in its environment. */
const run = async (base, ...args) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, XDG_CACHE_HOME: cacheDir, NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
};
const out = (result) => result.stdout.replace(/\n$/, '');

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const DAY = 86_400;

/** POST /api/ingest with `payload`, as a client sends it. */
async function ingest(base, payload) {
  const res = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  assert.equal(res.status, 200, `${payload.op}: ${JSON.stringify(body)}`);
  return body;
}
/** Uploads `size` bytes of text, unique to `name`, to `project`, uploaded `ago` seconds ago by its file's time. */
async function blob(server, project, name, size, ago = 0) {
  const text = name.padEnd(size, '.');
  const digest = sha(text);
  await ingest(server.base, { op: 'blob', captureId: 'gc', project, digest, bytes: size, text });
  if (ago) {
    const when = new Date(Date.now() - ago * 1000);
    await utimes(join(server.dir, 'blobs', project, 'sha256', digest.slice(7, 9), digest.slice(7)), when, when);
  }
  return digest;
}
const missing = async (base, project, digests) => (await ingest(base, { op: 'have', captureId: 'gc', project, digests })).missing;

/**
 * A proxy in front of `target` that passes every request on, after `before`
 * has seen it, which is given the request's method, its URL and its body, and
 * can make a write of its own first, or answer in the server's place with
 * [status, headers, body]. `log` lists the requests, as "METHOD query".
 */
async function proxy(target, before = async () => {}) {
  const log = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const body = Buffer.concat(pieces);
    if (url.pathname === '/api/captures') log.push(`${req.method} ${url.searchParams.get('view') ?? ''}${url.searchParams.has('sweep') ? ' sweep' : ''}${url.searchParams.has('cursor') ? ' cursor' : ''}`);
    const answer = await before(req.method, url, body);
    if (answer) {
      const [status, headers, reply] = answer;
      res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', ...headers });
      return res.end(JSON.stringify(reply));
    }
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    });
    const headers = { 'content-type': upstream.headers.get('content-type') ?? 'application/json' };
    for (const name of ['retry-after']) if (upstream.headers.has(name)) headers[name] = upstream.headers.get(name);
    res.writeHead(upstream.status, headers);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    log,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

const isBlobs = (url) => url.pathname === '/api/captures' && url.searchParams.get('view') === 'blobs';
/** Whether a request is a page of the walk of a sweep, a page with a cursor, as the second and every later one has. */
const isLaterPage = (method, url) => method === 'GET' && isBlobs(url) && url.searchParams.has('cursor');
const WRITTEN = [409, { 'retry-after': '600' }, { error: 'project written during sweep', retryAfter: 600 }];

const plain = await startReferenceServer({ secret: SECRET, name: 'netcapture-gc-' });
const server = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-gc-' });
try {
  // --- a server without the feature ------------------------------------------------
  {
    const sweep = await run(plain.base, 'gc', '--project', 'acme-shop');
    const list = await run(plain.base, 'gc', '--list');
    check('a server without the blobs feature: gc says so, and exits 1, for a sweep and for --list', () => {
      for (const result of [sweep, list]) {
        assert.equal(result.code, 1);
        assert.equal(result.stdout, '');
        assert.equal(result.stderr.trim(), 'this server does not keep blobs (no "blobs" feature)');
      }
    });
  }

  // --- what gc refuses before it asks anything -----------------------------------
  {
    const none = await run(server.base, 'gc');
    const badGrace = await run(server.base, 'gc', '--project', 'acme-shop', '--grace', 'soon');
    const negative = await run(server.base, 'gc', '--project', 'acme-shop', '--grace', '-5');
    check('gc without --project or --list says what it takes, and exits 1', () => {
      assert.equal(none.code, 1);
      assert.match(none.stderr, /^gc needs --project <name>, or --list/);
    });
    check('a --grace that is not a time is refused, and exits 1', () => {
      for (const result of [badGrace, negative]) {
        assert.equal(result.code, 1);
        assert.match(result.stderr, /^--grace takes a time: seconds, or a number with s, m, h or d/);
      }
    });
  }

  // acme-shop: a capture refers to R; U1 was uploaded two days ago, U2 now. old-project: a blob, and no capture.
  const R = await blob(server, 'acme-shop', 'referenced', 3000);
  const U1 = await blob(server, 'acme-shop', 'old', 2048, 2 * DAY);
  const U2 = await blob(server, 'acme-shop', 'new', 1024);
  await blob(server, 'old-project', 'left', 40_000, 3 * DAY);
  await ingest(server.base, { op: 'start', captureId: '20261028-100000-checkout', project: 'acme-shop', label: 'checkout' });
  await ingest(server.base, {
    op: 'chunk',
    captureId: '20261028-100000-checkout',
    project: 'acme-shop',
    seq: 1,
    pages: [],
    entries: [{ startedDateTime: '2026-10-28T10:00:00.000Z', request: { method: 'GET', url: 'https://shop.example.com/app.js' }, response: { status: 200, content: { size: 3000, _blob: { digest: R, bytes: 3000 } } } }],
  });

  // --- --dry-run and --list --------------------------------------------------------
  {
    const dry = await run(server.base, 'gc', '--project', 'acme-shop', '--dry-run');
    const dryZero = await run(server.base, 'gc', '--dry-run', '--project', 'acme-shop', '--grace', '0');
    const dryHour = await run(server.base, 'gc', '--project', 'acme-shop', '--grace', '90m', '--dry-run');
    const left = await missing(server.base, 'acme-shop', [R, U1, U2]);
    check('--dry-run says what a sweep would remove, by the grace of a day from its upload, and what it would keep', () => {
      assert.equal(dry.code, 0, dry.stderr);
      assert.equal(out(dry), 'blobs/acme-shop: 3 blobs (5.9K) · 1 unreferenced and uploaded more than 24h ago (2.0K) would be removed; 1 more, uploaded within 24h, would be kept');
    });
    check('--dry-run with --grace 0 counts every unreferenced blob, and --grace takes minutes', () => {
      assert.equal(out(dryZero), 'blobs/acme-shop: 3 blobs (5.9K) · 2 unreferenced (3.0K) would be removed');
      assert.equal(out(dryHour), 'blobs/acme-shop: 3 blobs (5.9K) · 1 unreferenced and uploaded more than 90m ago (2.0K) would be removed; 1 more, uploaded within 90m, would be kept');
    });
    check('--dry-run removes nothing', () => assert.deepEqual(left, []));

    const list = await run(server.base, 'gc', '--list');
    check('--list lists every project that has blobs, by name, and says which have no capture', () => {
      assert.equal(list.code, 0, list.stderr);
      assert.deepEqual(out(list).split('\n'), [
        'acme-shop                 3 blobs    5.9K',
        'old-project               1 blob    39.1K  (no captures)',
      ]);
    });
  }

  // --- sweeps -----------------------------------------------------------------------
  {
    const swept = await run(server.base, 'gc', '--project', 'acme-shop');
    const afterDay = await missing(server.base, 'acme-shop', [R, U1, U2]);
    const sweptZero = await run(server.base, 'gc', '--project', 'acme-shop', '--grace', '0');
    const afterZero = await missing(server.base, 'acme-shop', [R, U1, U2]);
    const nothing = await run(server.base, 'gc', '--project', 'acme-shop', '--grace', '0s');
    check('gc sweeps the project: it removes the blobs no capture refers to, uploaded more than a day ago, and says what it removed and kept', () => {
      assert.equal(swept.code, 0, swept.stderr);
      assert.equal(out(swept), 'swept blobs/acme-shop: removed 1 (2.0K) · kept 2 (3.9K)');
      assert.deepEqual(afterDay, [U1]);
    });
    check('gc with --grace 0 removes every blob no capture refers to, and keeps those one does', () => {
      assert.equal(out(sweptZero), 'swept blobs/acme-shop: removed 1 (1.0K) · kept 1 (2.9K)');
      assert.deepEqual(afterZero.sort(), [U1, U2].sort());
    });
    check('a sweep with nothing to remove says so', () => assert.equal(out(nothing), 'swept blobs/acme-shop: removed 0 · kept 1 (2.9K)'));
    const dots = await run(server.base, 'gc', '--project', '..');
    check('a project the server refuses is said with its answer, and exits 1', () => {
      assert.equal(dots.code, 1);
      assert.match(dots.stderr, /^400 /);
    });
  }

  // --- pages ----------------------------------------------------------------------------
  // 1,500 blobs no capture refers to, written straight into the directory as
  // uploads leave them, two days old, the n-th a second newer than the one
  // before: more than a page lists, and more than a removal takes.
  const since = Date.now() - 2 * DAY * 1000;
  const large = [];
  const storeLarge = async (project) => {
    for (let n = 0; n < 1500; n++) {
      const text = `${project} ${n}`;
      const hex = sha(text).slice(7);
      const path = join(server.dir, 'blobs', project, 'sha256', hex.slice(0, 2), hex);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, text);
      const when = new Date(since + n * 1000);
      await utimes(path, when, when);
      if (project === 'large-shop') large.push(`sha256:${hex}`);
    }
  };
  await storeLarge('large-shop');
  {
    const seen = await proxy(server.base);
    try {
      const dry = await run(seen.base, 'gc', '--project', 'large-shop', '--dry-run');
      const list = await run(seen.base, 'gc', '--list');
      check('--dry-run walks every page, and asks nothing but pages', () => {
        assert.equal(dry.code, 0, dry.stderr);
        assert.match(out(dry), /^blobs\/large-shop: 1,500 blobs \([\d.]+K\) · 1,500 unreferenced and uploaded more than 24h ago \([\d.]+K\) would be removed$/);
        const dryRun = seen.log.filter((line) => !line.includes('blobs') || line.startsWith('GET blobs'));
        assert.ok(dryRun.filter((line) => line.startsWith('GET blobs')).length >= 3, seen.log.join(', '));
        assert.ok(!seen.log.some((line) => line.startsWith('DELETE')), seen.log.join(', '));
      });
      check("--list adds up a project's rows across pages", () => {
        assert.equal(list.code, 0, list.stderr);
        assert.ok(out(list).split('\n').some((line) => /^large-shop\s+1,500 blobs/.test(line)), out(list));
      });
    } finally {
      await seen.close();
    }
    const seenSweep = await proxy(server.base);
    try {
      const swept = await run(seenSweep.base, 'gc', '--project', 'large-shop');
      const after = await run(server.base, 'gc', '--project', 'large-shop', '--dry-run');
      check('a sweep of more blobs than one removal takes sends two, and says what both removed', () => {
        assert.equal(swept.code, 0, swept.stderr);
        assert.match(out(swept), /^swept blobs\/large-shop: removed 1,500 \([\d.]+K\) · kept 0$/);
        assert.equal(out(after), 'blobs/large-shop: no blobs');
        assert.deepEqual(seenSweep.log.filter((line) => line.startsWith('DELETE')), ['DELETE blobs', 'DELETE blobs sweep', 'DELETE blobs sweep']);
      });
      check('a page of the walk of a sweep names the sweep', () =>
        assert.ok(seenSweep.log.filter((line) => line.startsWith('GET blobs')).every((line) => line.includes('sweep')), seenSweep.log.join(', ')));
      const left = await stat(join(server.dir, 'blobs', 'large-shop')).then(() => true, () => false);
      check('a sweep that removed every blob of a project leaves no directory of its', () => assert.equal(left, false));
    } finally {
      await seenSweep.close();
    }
  }

  // --- writes between two of gc's requests ---------------------------------------------
  {
    // keep-shop: X, old, which no capture refers to yet, and the capture
    // that keeps the walk going. A chunk that refers to X lands in the gap
    // before gc's second page.
    const X = await blob(server, 'keep-shop', 'chosen', 500, 2 * DAY);
    const K = await blob(server, 'keep-shop', 'kept', 500, 2 * DAY);
    await ingest(server.base, { op: 'start', captureId: '20261028-110000-keep', project: 'keep-shop', label: 'keep' });
    await ingest(server.base, {
      op: 'chunk',
      captureId: '20261028-110000-keep',
      project: 'keep-shop',
      seq: 1,
      pages: [],
      entries: [{ startedDateTime: '2026-10-28T11:00:00.000Z', request: { method: 'GET', url: 'https://shop.example.com/k.js' }, response: { status: 200, content: { size: 500, _blob: { digest: K, bytes: 500 } } } }],
    });
    let wrote = 0;
    const between = await proxy(server.base, async (method, url) => {
      if (!isLaterPage(method, url) || wrote++) return null;
      await ingest(server.base, {
        op: 'chunk',
        captureId: '20261028-110000-keep',
        project: 'keep-shop',
        seq: 2,
        pages: [],
        entries: [{ startedDateTime: '2026-10-28T11:00:01.000Z', request: { method: 'GET', url: 'https://shop.example.com/x.js' }, response: { status: 200, content: { size: 500, _blob: { digest: X, bytes: 500 } } } }],
      });
      return null;
    });
    try {
      const stopped = await run(between.base, 'gc', '--project', 'keep-shop', '--grace', '0');
      const left = await missing(server.base, 'keep-shop', [X, K]);
      check('a chunk stored between two pages of a sweep stops it: gc says when to retry, exits 1, and the blob it refers to stays', () => {
        assert.equal(stopped.code, 1);
        assert.equal(stopped.stdout, '');
        assert.equal(stopped.stderr.trim(), 'not swept: keep-shop was written during the sweep (it may be recording); retry in 10 min');
        assert.deepEqual(left, []);
        assert.ok(!between.log.includes('DELETE blobs sweep'), between.log.join(', '));
      });
      const again = await run(server.base, 'gc', '--project', 'keep-shop', '--grace', '0');
      const afterwards = await missing(server.base, 'keep-shop', [X, K]);
      check('... and the next gc finds the refs of that chunk, and keeps the blob', () => {
        assert.equal(again.code, 0, again.stderr);
        assert.match(out(again), /^swept blobs\/keep-shop: removed 0 · kept 2 /);
        assert.deepEqual(afterwards, []);
      });
    } finally {
      await between.close();
    }

    await storeLarge('split-shop');
    let removals = 0;
    const midway = await proxy(server.base, async (method, url) => {
      if (method !== 'DELETE' || !url.searchParams.has('sweep') || removals++ !== 1) return null;
      await ingest(server.base, { op: 'have', captureId: '20261028-120000-late', project: 'split-shop', digests: [] });
      return null;
    });
    try {
      const partly = await run(midway.base, 'gc', '--project', 'split-shop');
      check('a write between two removals stops the second: gc says what the first removed, with when to retry, and exits 1', () => {
        assert.equal(partly.code, 1);
        assert.equal(partly.stdout, '');
        assert.match(partly.stderr.trim(), /^not swept to the end: split-shop was written during the sweep \(it may be recording\), after it removed 1,000 \([\d.]+K\); retry in 10 min$/);
      });
    } finally {
      await midway.close();
    }
  }

  // --- what a server says --------------------------------------------------------------
  {
    const refuseSweeps = async (answer) => proxy(server.base, async (method, url) => (method === 'DELETE' && isBlobs(url) ? answer : null));
    const written = await refuseSweeps(WRITTEN);
    const soon = await refuseSweeps([409, { 'retry-after': '45' }, { error: 'project written during sweep', retryAfter: 45 }]);
    const busy = await refuseSweeps([503, { 'retry-after': '1' }, { error: 'storage is busy', retryAfter: 1 }]);
    try {
      const refused = await run(written.base, 'gc', '--project', 'acme-shop');
      const refusedSoon = await run(soon.base, 'gc', '--project', 'acme-shop');
      const refusedBusy = await run(busy.base, 'gc', '--project', 'acme-shop');
      check('a sweep refused because the project was written while it ran says so, with when to retry, and exits 1', () => {
        assert.equal(refused.code, 1);
        assert.equal(refused.stdout, '');
        assert.equal(refused.stderr.trim(), 'not swept: acme-shop was written during the sweep (it may be recording); retry in 10 min');
        assert.equal(refusedSoon.stderr.trim(), 'not swept: acme-shop was written during the sweep (it may be recording); retry in 45 s');
      });
      check('a sweep the storage stays too busy for says so, with when to retry, and exits 1, after asking four times', () => {
        assert.equal(refusedBusy.code, 1);
        assert.equal(refusedBusy.stderr.trim(), 'not swept: the server is busy; retry in 1 s');
        assert.equal(busy.log.filter((line) => line.startsWith('DELETE')).length, 4);
      });
    } finally {
      await written.close();
      await soon.close();
      await busy.close();
    }

    let busyOnce = 0;
    const once = await proxy(server.base, async (method, url) => (isLaterPage(method, url) && !busyOnce++ ? [503, { 'retry-after': '1' }, { error: 'storage is busy', retryAfter: 1 }] : null));
    const failing = await proxy(server.base, async (method, url) => (isLaterPage(method, url) ? [502, {}, { error: 'blob report failed' }] : null));
    const looping = await proxy(server.base, async (method, url) => (method === 'GET' && isBlobs(url) ? [200, {}, { project: 'acme-shop', blobs: [], refs: [], cursor: 'around' }] : null));
    const other = await proxy(server.base, async (method, url) => (method === 'GET' && isBlobs(url) ? [200, {}, { captures: [] }] : null));
    try {
      const waited = await run(once.base, 'gc', '--project', 'acme-shop', '--dry-run');
      const failed = await run(failing.base, 'gc', '--project', 'acme-shop', '--grace', '0');
      const failedPages = failing.log.length;
      const stuck = await run(looping.base, 'gc', '--project', 'acme-shop');
      const notPage = await run(other.base, 'gc', '--project', 'acme-shop', '--grace', '0');
      const left = await missing(server.base, 'acme-shop', [R]);
      check('a page the storage is too busy for is asked for again, and the walk goes on', () => {
        assert.equal(waited.code, 0, waited.stderr);
        assert.match(out(waited), /^blobs\/acme-shop: 1 blob /);
      });
      check('a page that fails stops the sweep, with nothing removed', () => {
        assert.equal(failed.code, 1);
        assert.match(failed.stderr, /^502 /);
        assert.ok(!failing.log.slice(0, failedPages).includes('DELETE blobs sweep'), failing.log.join(', '));
        assert.deepEqual(left, []);
      });
      check('a server whose cursors go round is left, with nothing removed', () => {
        assert.equal(stuck.code, 1);
        assert.match(stuck.stderr, /^the server gave a cursor that does not lead on/);
        assert.ok(!looping.log.includes('DELETE blobs sweep'), looping.log.join(', '));
      });
      check('an answer that is no page stops the sweep, with nothing removed', () => {
        assert.equal(notPage.code, 1);
        assert.match(notPage.stderr, /^the server's answer to view=blobs is not a page of blobs/);
        assert.ok(!other.log.includes('DELETE blobs sweep'), other.log.join(', '));
      });
    } finally {
      await once.close();
      await failing.close();
      await looping.close();
      await other.close();
    }

    // A server that gives references before blobs: the protocol's servers do
    // not, and it says a client does not depend on that.
    const A = sha('first');
    const B = sha('second');
    const named = [];
    const reordered = await proxy(server.base, async (method, url, body) => {
      if (method === 'DELETE' && isBlobs(url)) {
        if (!url.searchParams.has('sweep')) return [200, {}, { ok: true, sweep: 'a'.repeat(32) }];
        const { digests } = JSON.parse(body.toString());
        named.push(...digests);
        return [200, {}, { ok: true, removed: digests }];
      }
      if (method !== 'GET' || !isBlobs(url)) return null;
      return url.searchParams.has('cursor')
        ? [200, {}, { project: 'acme-shop', blobs: [{ digest: A, bytes: 10, age: 9 * DAY }, { digest: B, bytes: 20, age: 9 * DAY }], refs: [], walked: 'whole' }]
        : [200, {}, { project: 'acme-shop', blobs: [], refs: [A], cursor: 'next' }];
    });
    try {
      const swept = await run(reordered.base, 'gc', '--project', 'acme-shop');
      check('a reference that comes before its blob still keeps it', () => {
        assert.equal(swept.code, 0, swept.stderr);
        assert.deepEqual(named, [B]);
        assert.equal(out(swept), 'swept blobs/acme-shop: removed 1 (20B) · kept 1 (10B)');
      });
    } finally {
      await reordered.close();
    }

    // A walk that does not end by saying so has not shown that it is whole.
    const unproved = await proxy(server.base, async (method, url) => {
      if (method === 'DELETE' && isBlobs(url) && !url.searchParams.has('sweep')) return [200, {}, { ok: true, sweep: 'a'.repeat(32) }];
      return method === 'GET' && isBlobs(url) ? [200, {}, { project: 'acme-shop', blobs: [{ digest: A, bytes: 10, age: 9 * DAY }], refs: [] }] : null;
    });
    try {
      const swept = await run(unproved.base, 'gc', '--project', 'acme-shop');
      check('a server whose walk of a sweep never says it was walked is left, with nothing removed', () => {
        assert.equal(swept.code, 1);
        assert.match(swept.stderr, /^the last page of the server's walk of a sweep does not say it was walked/);
        assert.ok(!unproved.log.includes('DELETE blobs sweep'), unproved.log.join(', '));
      });
    } finally {
      await unproved.close();
    }
  }

  const stillThere = await stat(join(server.dir, 'blobs', 'old-project')).then(() => true, () => false);
  check('gc of one project leaves another project as it was', () => assert.ok(stillThere));
} finally {
  await plain.stop();
  await server.stop();
  await rm(cacheDir, { recursive: true, force: true });
}

console.log('gc command');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
