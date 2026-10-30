// `netcapture gc`: what it prints, and how it exits, for the scripts that
// read it, against the reference server with the blobs feature and without.
//
//   node cli/tests/gc-command.test.mjs
//
// `gc --project <name> --dry-run` reports what a sweep of the project would
// remove (view=blobs), `gc --project <name>` sweeps it (DELETE view=blobs),
// and `gc --list` lists every project that has blobs, marking those with no
// capture left. A sweep the server refused because the project was written
// while it ran, which a proxy in front of the server answers here, as the
// server's own tests make it happen, is said with when to retry, and exits 1.
// The CLI runs with the server and the secret in an otherwise empty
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

/** A proxy in front of `target` that answers DELETE view=blobs itself with `answer`, [status, headers, body]. */
async function proxy(target, answer) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'DELETE' && url.searchParams.get('view') === 'blobs') {
      const [status, headers, body] = answer;
      res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', ...headers });
      return res.end(JSON.stringify(body));
    }
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(pieces),
    });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await upstream.arrayBuffer()));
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

/** A proxy in front of `target` that answers each DELETE view=blobs with the next of `answers`, [status, headers, body]. */
async function sequence(target, answers) {
  const next = [...answers];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'DELETE' && url.searchParams.get('view') === 'blobs') {
      const [status, headers, body] = next.shift() ?? [500, {}, { error: 'asked once too often' }];
      res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', ...headers });
      return res.end(JSON.stringify(body));
    }
    const upstream = await fetch(`${target}${req.url}`, { headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' } });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    left: () => next.length,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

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

  // --- refused sweeps -----------------------------------------------------------------
  {
    const written = await proxy(server.base, [409, { 'retry-after': '600' }, { error: 'project written during sweep', retryAfter: 600 }]);
    const soon = await proxy(server.base, [409, { 'retry-after': '45' }, { error: 'project written during sweep', retryAfter: 45 }]);
    const busy = await proxy(server.base, [503, { 'retry-after': '7' }, { error: 'storage is busy', retryAfter: 7 }]);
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
      check('a sweep the storage is too busy for says so, with when to retry, and exits 1', () => {
        assert.equal(refusedBusy.code, 1);
        assert.equal(refusedBusy.stderr.trim(), 'not swept: the server is busy; retry in 7 s');
      });
    } finally {
      await written.close();
      await soon.close();
      await busy.close();
    }
  }
  // --- sweeps of more blobs than a server removes at once ------------------------------
  {
    // 1,500 blobs no capture refers to, written straight into the directory
    // as uploads leave them, two days old: the server removes 1,000 a sweep
    // and says there are more, and gc sweeps until there are none.
    const since = new Date(Date.now() - 2 * DAY * 1000);
    for (let n = 0; n < 1500; n++) {
      const text = `large-shop ${n}`;
      const hex = sha(text).slice(7);
      const path = join(server.dir, 'blobs', 'large-shop', 'sha256', hex.slice(0, 2), hex);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, text);
      await utimes(path, since, since);
    }
    const large = await run(server.base, 'gc', '--project', 'large-shop');
    const after = await run(server.base, 'gc', '--project', 'large-shop', '--dry-run');
    check('gc sweeps again while the server says it left blobs for the next sweep, and says what all its sweeps removed', () => {
      assert.equal(large.code, 0, large.stderr);
      assert.match(out(large), /^swept blobs\/large-shop: removed 1,500 \([\d.]+K\) · kept 0$/);
      assert.equal(out(after), 'blobs/large-shop: no blobs');
    });

    const refusedLater = await sequence(server.base, [
      [200, {}, { ok: true, removed: 1000, bytes: 2_048_000, kept: 700, keptBytes: 1_433_600, more: true }],
      [409, { 'retry-after': '600' }, { error: 'project written during sweep', retryAfter: 600 }],
    ]);
    const stuck = await sequence(server.base, [[200, {}, { ok: true, removed: 0, bytes: 0, kept: 700, keptBytes: 1_433_600, more: true }]]);
    try {
      const partly = await run(refusedLater.base, 'gc', '--project', 'acme-shop');
      const once = await run(stuck.base, 'gc', '--project', 'acme-shop');
      check('a sweep refused after earlier sweeps removed blobs says what they removed, with when to retry, and exits 1', () => {
        assert.equal(partly.code, 1);
        assert.equal(partly.stdout, '');
        assert.equal(partly.stderr.trim(), 'not swept to the end: acme-shop was written during the sweep (it may be recording), after it removed 1,000 (2.0M); retry in 10 min');
      });
      check('a sweep that says there are more but removed none is not sent again', () => {
        assert.equal(once.code, 0, once.stderr);
        assert.equal(out(once), 'swept blobs/acme-shop: removed 0 · kept 700 (1.4M)');
        assert.equal(stuck.left(), 0);
      });
    } finally {
      await refusedLater.close();
      await stuck.close();
    }
  }

  const stillThere = await stat(join(server.dir, 'blobs', 'old-project')).then(() => true, () => false);
  check('gc of one project leaves another project as it was', () => assert.ok(stillThere));
} finally {
  await plain.stop();
  await server.stop();
  await rm(cacheDir, { recursive: true, force: true });
}

// --- how long gc waits for a sweep ---------------------------------------------------
// A server sends nothing of a sweep until it has read every refs file of the
// project, which the application may take 300 seconds to do; a page of a
// report is a bounded request like any other. gc runs here in this process,
// with a stand-in for fetch() that answers when the test says, and the timers
// mocked, so that minutes pass at once.
{
  const { mock } = await import('node:test');
  const { gc } = await import('../commands/gc.mjs');
  const { createClient } = await import('../lib/client.mjs');
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const printed = [];
  /** The requests made, each with `answer(body)` and whether it was given up. */
  const asked = [];
  globalThis.fetch = (url, init = {}) => {
    const path = String(url).replace(/^http:\/\/[^/]+/, '');
    if (path === '/api/ingest') return Promise.resolve(Response.json({ protocol: 1, features: ['blobs'], views: ['blobs'] }));
    return new Promise((resolve, reject) => {
      const request = { method: init.method ?? 'GET', path, abandoned: false, answer: (body) => resolve(Response.json(body)) };
      init.signal?.addEventListener('abort', () => {
        request.abandoned = true;
        reject(init.signal.reason);
      });
      asked.push(request);
    });
  };
  console.log = (...args) => printed.push(args.join(' '));
  mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () => new Promise((done) => setImmediate(done));
  const runGc = (flags, switches = []) => {
    const flag = (name) => flags[name] ?? null;
    const client = createClient({ base: 'http://netcapture.example.test', secret: SECRET, flag });
    return gc({ client, flag, has: (name) => switches.includes(name) }).then(() => 'done', (err) => err);
  };
  const waited = [];
  try {
    for (const [what, flags, switches, body] of [['a sweep', { project: 'blog' }, [], { ok: true, removed: 0, bytes: 0, kept: 0, keptBytes: 0 }]]) {
      const from = asked.length;
      const outcome = runGc(flags, switches);
      await settle();
      mock.timers.tick(299_000);
      await settle();
      const stillWaiting = asked.length === from + 1 && !asked[from].abandoned;
      asked[from]?.answer(body);
      waited.push([what, stillWaiting, await outcome]);
    }
    const from = asked.length;
    const givenUp = runGc({ project: 'blog' });
    await settle();
    mock.timers.tick(331_000);
    await settle();
    waited.push(['a sweep past 330 s', asked[from]?.abandoned, await givenUp]);
    const pageFrom = asked.length;
    const givenUpPage = runGc({ project: 'blog' }, ['dry-run']);
    await settle();
    mock.timers.tick(61_000);
    await settle();
    waited.push(['a page past 60 s', asked[pageFrom]?.abandoned, await givenUpPage]);
  } finally {
    mock.timers.reset();
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  check('gc waits for a sweep for as long as the server may take, past the minute other requests wait', () => {
    for (const [what, stillWaiting, outcome] of waited.slice(0, 1)) {
      assert.ok(stillWaiting, `${what} was given up within 299 s`);
      assert.equal(outcome, 'done', `${what}: ${outcome?.message ?? outcome}`);
    }
  });
  check('... and gives one up once the server has sent nothing for 330 s', () => {
    const [, abandoned, outcome] = waited[1];
    assert.ok(abandoned);
    assert.match(String(outcome?.message), /^the server sent nothing for 330 seconds: \/api\/captures\?view=blobs&project=blog/);
  });
  check('a page of a report is given up after the minute other requests wait', () => {
    const [, abandoned, outcome] = waited[2];
    assert.ok(abandoned);
    assert.match(String(outcome?.message), /^the server sent nothing for 60 seconds: \/api\/captures\?view=blobs&project=blog/);
  });
}

console.log('gc command');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
