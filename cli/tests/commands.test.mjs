// What every command of `netcapture` prints, and how it exits, for scripts
// that read it: projects, list, index, entry, search, get, import, rm and
// status, the project lookup, the errors, the usage, and flags before or
// after the command. Exact output, against a reference server holding a few
// captures uploaded straight through the protocol, and one with the blobs
// feature, whose bodies index, entry, search and get read from its blobs. events, event and fields
// have tests of their own, and so do the reports (reports-command.test.mjs).
//
//   node cli/tests/commands.test.mjs
//
// The CLI runs with the server and the secret in an otherwise empty
// environment, so it reads no .env file; the checks of what it says without
// a server or a secret run only in a clone with no .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { presetRecord, resolvePolicy } from '../../extension/policy.js';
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
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** The CLI's exit code, stdout and stderr, run with `env` only, and a cache of the test's own. */
const run = async (args, env) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, XDG_CACHE_HOME: join(dir, 'cache'), ...env }, timeout: 60_000 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
};

const T = Date.UTC(2026, 9, 16, 10, 0, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const policy = resolvePolicy({ record: presetRecord('network'), settings: { redactSecrets: false, scope: 'all-tabs', includeUrls: [], excludeUrls: [] }, maskRules: 1, server: { policy: true, events: true, blobs: false, maxChunkBytes: 20_000_000 }, extension: '1.1.0', chrome: 155 });

const entry = ({ at, method = 'GET', url, status = 200, mimeType = 'application/json', text, postData, error, time = 12 }) => ({
  startedDateTime: iso(at),
  time,
  request: { method, url, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: postData ? postData.length : 0, ...(postData ? { postData: { mimeType: 'application/json', text: postData } } : {}) },
  response: {
    status,
    statusText: status ? 'OK' : '',
    httpVersion: 'HTTP/1.1',
    headers: [],
    cookies: [],
    content: { size: text ? text.length : 0, mimeType, ...(text ? { text } : {}) },
    redirectURL: '',
    headersSize: -1,
    bodySize: text ? text.length : 0,
  },
  cache: {},
  timings: { send: 0, wait: time, receive: 0 },
  ...(error ? { _error: error } : {}),
});

const CHECKOUT = [
  entry({ at: T + 100, url: 'https://shop.example.com/checkout', mimeType: 'text/html', text: '<!doctype html><title>Checkout</title>', time: 40 }),
  entry({ at: T + 200, method: 'POST', url: 'https://shop.example.com/api/cart', text: '{"cart":{"id":42,"total":"12.50"}}', postData: '{"sku":"tea-01","qty":2}', time: 64 }),
  entry({ at: T + 300, url: 'https://cdn.example.com/logo.png', mimeType: 'image/png' }),
  entry({ at: T + 400, url: 'https://shop.example.com/api/slow', status: 0, mimeType: 'x-unknown', error: 'net::ERR_ABORTED', time: 0 }),
];

async function upload(base, { project, captureId, label, startedAt, entries, withPolicy = false, finish = true }) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
      body: JSON.stringify({ project, captureId, ...body }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${body.op}: ${text}`);
  };
  await post({ op: 'start', label, startedAt: iso(startedAt), scope: 'all-tabs', bodies: 'text', redacted: false, ...(withPolicy ? { policy } : {}) });
  await post({ op: 'chunk', seq: 1, pages: [], entries });
  if (finish) await post({ op: 'finish', endedAt: iso(startedAt + 60_000), entries: entries.length, chunks: 1 });
}

const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-commands-' });
const dir = await mkdtemp(join(tmpdir(), 'netcapture-commands-'));
const env = { NETCAPTURE_URL: server.base, NETCAPTURE_SECRET: SECRET };
const cli = (...args) => run(args, env);
const lines = (out) => out.stdout.replace(/\n$/, '').split('\n');

try {
  await upload(server.base, { project: 'acme-shop', captureId: '20261016-100000-checkout', label: 'checkout', startedAt: T, entries: CHECKOUT, withPolicy: true });
  await upload(server.base, { project: 'acme-shop', captureId: '20261015-090000-browse', label: '', startedAt: T - 86_400_000 - 3_600_000, entries: [entry({ at: T - 86_400_000, url: 'https://shop.example.com/' })] });
  await upload(server.base, { project: 'blog', captureId: '20261016-100000-checkout', label: 'same id', startedAt: T + 1_000, entries: [entry({ at: T + 1_100, url: 'https://blog.example.com/' })] });
  await upload(server.base, { project: 'blog', captureId: '20261014-080000-admin', label: 'admin', startedAt: T - 2 * 86_400_000 - 7_200_000, entries: [], finish: false });

  // --- projects and list ---------------------------------------------------------
  const projects = await cli('projects');
  const list = await cli('list');
  const listProject = await cli('list', '--project', 'acme-shop');
  const listLimit = await cli('list', '--project', 'acme-shop', '--limit', '1');
  const listBefore = await cli('list', '--project', 'acme-shop', '--before', '20261015-090000-browse');
  const flagsFirst = await cli('--project', 'acme-shop', 'list');
  const urlFlag = await run(['--url', server.base, 'list', '--project', 'acme-shop'], { NETCAPTURE_SECRET: SECRET });

  check('projects lists each project with its captures, size and newest capture', () => {
    assert.equal(projects.code, 0, projects.stderr);
    const size = (line) => line.replace(/(captures) {2}[ \d.]{4}\d[BKMG]/, '$1  <size>');
    assert.deepEqual(lines(projects).map(size), ['acme-shop               2 captures  <size>  newest 20261016-1000', 'blog                    2 captures  <size>  newest 20261016-1000']);
  });
  check('list prints two lines per capture, newest first, with the preset of its policy', () => {
    assert.equal(list.code, 0, list.stderr);
    const out = lines(list);
    assert.equal(out.length, 8);
    assert.deepEqual(
      out.filter((_, i) => i % 2 === 0),
      ['20261016-100000-checkout  [acme-shop]', '20261016-100000-checkout  [blog]', '20261015-090000-browse  [acme-shop]', '20261014-080000-admin  [blog]'],
    );
    // The size is what the server stores, which depends on how it stores it.
    const size = (line) => line.replace(/(requests) {2}[ \d.]{4}\d[BKMG]/, '$1  <size>');
    assert.deepEqual(out.filter((_, i) => i % 2 === 1).map(size), [
      '  2026-10-16 10:00      4 requests  <size>  Network only  checkout',
      '  2026-10-16 10:00      1 requests  <size>  policy not recorded  same id',
      '  2026-10-15 09:00      1 requests  <size>  policy not recorded',
      '  2026-10-14 08:00      ? requests  <size> ● recording  policy not recorded  admin',
    ]);
  });
  check('list takes --project, --limit and --before, and says when there is nothing older', () => {
    assert.deepEqual(lines(listProject).filter((l) => !l.startsWith(' ')), ['20261016-100000-checkout  [acme-shop]', '20261015-090000-browse  [acme-shop]']);
    assert.deepEqual(lines(listLimit).filter((l) => !l.startsWith(' ')), ['20261016-100000-checkout  [acme-shop]']);
    assert.deepEqual([listBefore.code, listBefore.stdout], [0, 'nothing older than that\n']);
  });
  check('flags may come before the command, and --url names the server', () => {
    assert.equal(flagsFirst.stdout, listProject.stdout);
    assert.equal(urlFlag.stdout, listProject.stdout);
  });

  // --- index, entry and search ---------------------------------------------------
  const index = await cli('index', '20261016-100000-checkout', '--project', 'acme-shop');
  const indexGrep = await cli('index', '20261016-100000-checkout', '--project', 'acme-shop', '--grep', 'API/');
  const indexLimit = await cli('index', '20261016-100000-checkout', '--project', 'acme-shop', '--limit', '2');
  const lookedUp = await cli('index', '20261015-090000-browse');
  const twice = await cli('index', '20261016-100000-checkout');
  const missing = await cli('index', '20261001-000000-nowhere');
  const one = await cli('entry', '20261016-100000-checkout', '1', '--project', 'acme-shop');
  const beyond = await cli('entry', '20261016-100000-checkout', '9', '--project', 'acme-shop');
  const search = await cli('search', '20261016-100000-checkout', 'cart', '--project', 'acme-shop');
  const searchUrl = await cli('search', '20261016-100000-checkout', 'tea-01', '--project', 'acme-shop', '--in', 'url');
  const searchLimit = await cli('search', '20261016-100000-checkout', 'shop', '--project', 'acme-shop', '--limit', '1');

  check('index prints the policy line, a count, and one line per request', () => {
    assert.equal(index.code, 0, index.stderr);
    assert.deepEqual(lines(index), [
      'policy: Network only · bodies text ≤2M · credentials masked · cookies kept',
      '4 of 4 requests',
      '    0  200 GET        40ms    38B  https://shop.example.com/checkout',
      '    1  200 POST       64ms    34B  https://shop.example.com/api/cart',
      '    2  200 GET        12ms      0  https://cdn.example.com/logo.png  (no body)',
      '    3  0   GET         0ms      0  https://shop.example.com/api/slow  (no body)  ✗ net::ERR_ABORTED',
    ]);
  });
  check('index --grep filters URLs, case-insensitively, and --limit takes the first', () => {
    assert.equal(lines(indexGrep)[1], '2 of 4 requests');
    assert.deepEqual(lines(indexGrep).slice(2).map((l) => l.trim().split(/\s+/)[0]), ['1', '3']);
    assert.deepEqual(lines(indexLimit).slice(1, 2), ['2 of 4 requests']);
  });
  check('a capture without a policy says so; an id in one project needs no --project', () => {
    assert.equal(lookedUp.code, 0, lookedUp.stderr);
    assert.deepEqual(lines(lookedUp).slice(0, 2), ['policy: not recorded (bodies text)', '1 of 1 requests']);
  });
  check('an id in two projects, or in none, is an error that says what to do', () => {
    assert.deepEqual([twice.code, twice.stdout, twice.stderr], [1, '', '20261016-100000-checkout exists in more than one project (acme-shop, blog). Pass --project <name>.\n']);
    assert.deepEqual([missing.code, missing.stdout, missing.stderr], [1, '', 'no capture called 20261001-000000-nowhere. `netcapture list` shows what there is; pass --project if you know it.\n']);
  });
  check('entry prints the stored entry as JSON, two-space indented', () => {
    assert.equal(one.code, 0, one.stderr);
    assert.equal(one.stdout, `${JSON.stringify(CHECKOUT[1], null, 2)}\n`);
  });
  check("a server's refusal is printed with its status, and exits 1", () => {
    assert.equal(beyond.code, 1);
    assert.match(beyond.stderr, /^404 Not Found: /);
    assert.equal(beyond.stdout, '');
  });
  check('search prints the hits, then one line per matching request', () => {
    assert.deepEqual(lines(search), ['1 hits in 4 requests', '    1  200 POST https://shop.example.com/api/cart']);
    assert.deepEqual(lines(searchUrl), ['0 hits in 4 requests']);
    assert.deepEqual(lines(searchLimit).length, 2);
  });

  // --- what index and search print of what a page or a server wrote --------------------
  // A WebSocket's handshake error quotes the server's response headers as
  // they were sent, and an imported HAR can hold anything: terminal escapes
  // in an error, a URL and a method. None reaches the terminal as it is.
  const handshakeError = "Error during WebSocket handshake: 'Sec-WebSocket-Protocol' header value '\u001b[31mEVIL\u001b]0;pwned\u0007' in response does not match any of sent values";
  await upload(server.base, {
    project: 'acme-shop',
    captureId: '20261016-120000-escapes',
    label: 'escapes',
    startedAt: T + 7_200_000,
    entries: [
      entry({ at: T + 7_200_100, url: 'wss://shop.example.com/live', status: 0, mimeType: 'x-unknown', error: handshakeError, time: 0 }),
      entry({ at: T + 7_200_200, method: 'GET\u001b[1A', url: 'https://shop.example.com/\u001b[2Jcleared?q=cart', status: 200, text: '{"cart":1}' }),
      entry({ at: T + 7_200_300, url: 'https://shop.example.com/api/(slow)', status: 0, mimeType: 'x-unknown', error: 'still in flight when the recording stopped', time: 0 }),
    ],
  });
  const escapes = await cli('index', '20261016-120000-escapes', '--project', 'acme-shop');
  const escapedSearch = await cli('search', '20261016-120000-escapes', 'cart', '--project', 'acme-shop');
  check('index prints an error, a URL and a method that are not such text as Chrome writes quoted, with control characters escaped, and clipped', () => {
    assert.equal(escapes.code, 0, escapes.stderr);
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f]/.test(escapes.stdout), JSON.stringify(escapes.stdout));
    assert.deepEqual(lines(escapes).slice(2), [
      `    0  0   GET         0ms      0  wss://shop.example.com/live  (no body)  ✗ "Error during WebSocket handshake: 'Sec-WebSocket-Protocol' header value '\\u001b[31mEVIL\\u001b]0;pwned\\u0007' in respons…"`,
      '    1  200 "GET\\u001b[1A"     12ms    10B  "https://shop.example.com/\\u001b[2Jcleared?q=cart"',
      '    2  0   GET         0ms      0  https://shop.example.com/api/(slow)  (no body)  ✗ still in flight when the recording stopped',
    ]);
  });
  check('and so does search', () => {
    assert.deepEqual(lines(escapedSearch), ['1 hits in 3 requests', '    1  200 "GET\\u001b[1A" "https://shop.example.com/\\u001b[2Jcleared?q=cart"']);
  });

  // --- get, import and rm ----------------------------------------------------------
  const out = join(dir, 'checkout.har');
  const got = await cli('get', '20261016-100000-checkout', '--project', 'acme-shop', '--out', out);
  const har = JSON.parse(await readFile(out, 'utf8'));
  const file = join(dir, 'walkthrough.har');
  await writeFile(file, JSON.stringify({ log: { version: '1.2', creator: { name: 'test', version: '1' }, pages: [], entries: CHECKOUT.slice(0, 2) } }));
  const imported = await cli('import', file, '--project', 'blog', '--label', 'Walk through');
  const importedId = lines(imported).at(-1)?.split(/\s+/)[0];
  const importedIndex = await cli('index', importedId, '--project', 'blog');
  const notHar = join(dir, 'not.har');
  await writeFile(notHar, '{"log":{}}');
  const refused = await cli('import', notHar);
  // --dry-run is gc's: given to rm or import, it once made the id or the
  // file a positional argument, and they deleted or uploaded.
  const dryRm = await cli('rm', '--dry-run', importedId, '--project', 'blog');
  const dryRmAfter = await cli('rm', importedId, '--dry-run', '--project', 'blog');
  const dryImport = await cli('import', '--dry-run', file, '--project', 'blog', '--label', 'Dry run');
  const afterDry = await cli('list', '--project', 'blog');
  const removed = await cli('rm', importedId, '--project', 'blog');
  const after = await cli('list', '--project', 'blog');

  check('get writes the HAR the server gives, and says where', () => {
    assert.deepEqual([got.code, got.stdout], [0, `wrote ${out}\n`]);
    assert.deepEqual(har.log.entries.map((e) => e.request.url), CHECKOUT.map((e) => e.request.url));
  });
  check('import uploads a HAR as a capture named after its first request and its label', () => {
    assert.equal(imported.code, 0, imported.stderr);
    assert.equal(importedId, '20261016-100000-imported-walk-through');
    assert.match(imported.stdout, /^\r {2}1 chunks uploaded {3}\n20261016-100000-imported-walk-through {2}\[blog\] {2}2 requests\n$/);
    assert.deepEqual(lines(importedIndex).slice(1, 2), ['2 of 2 requests']);
  });
  check('a file that is not a HAR is refused', () =>
    assert.deepEqual([refused.code, refused.stderr], [1, `${notHar} does not look like a HAR (no log.entries)\n`]));
  check('rm and import refuse --dry-run, which only gc takes, and exit 1 having deleted and uploaded nothing', () => {
    assert.deepEqual([dryRm.code, dryRm.stdout, dryRm.stderr], [1, '', 'rm does not take --dry-run\n']);
    assert.deepEqual([dryRmAfter.code, dryRmAfter.stderr], [1, 'rm does not take --dry-run\n']);
    assert.deepEqual([dryImport.code, dryImport.stdout, dryImport.stderr], [1, '', 'import does not take --dry-run\n']);
    assert.ok(afterDry.stdout.includes(importedId), afterDry.stdout);
    assert.ok(!afterDry.stdout.includes('dry-run'), afterDry.stdout);
  });
  check('rm prints what the server answers, and the capture is gone', () => {
    assert.equal(removed.code, 0, removed.stderr);
    assert.ok(removed.stdout.length > 0);
    assert.ok(!after.stdout.includes(importedId));
  });

  // --- status, usage and configuration ----------------------------------------------
  const status = await cli('status');
  const noCommand = await cli();
  const unknown = await cli('frobnicate');

  check('status says where the server is, what it offers, and whether it can be reached', () => {
    assert.equal(status.code, 0, status.stderr);
    const out = lines(status);
    assert.equal(out[0], `server    ${server.base}`);
    assert.equal(out[1], `about     netcapture-reference · protocol 1 · filesystem (${server.dir})`);
    assert.equal(out[2], 'features  policy, events');
    assert.match(out[3], /^views {5}index, entry, search, projects, .*events, event/);
    assert.match(out[4], /^limits {4}request \d/);
    assert.match(out[5], new RegExp(`^cache {5}${join(dir, 'cache', 'netcapture').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[0-9a-f]{12} · 0 captures · 0$`));
    assert.deepEqual(out.slice(6), ['secret    set', 'reach     200 OK']);
  });
  check('no command, or one it does not know, prints the usage and exits 1', () => {
    for (const result of [noCommand, unknown]) {
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^Usage: netcapture <command> \[options\]\n\nCommands:\n {2}projects {34}List projects\n/);
      assert.match(result.stderr, /\n {2}verify \[<url>\] \[--assume <section>\[,\.\.\.\]\] Run the protocol conformance suite\n/);
      assert.match(result.stderr, /\nEnvironment:\n {2}NETCAPTURE_URL {7}Server address\n {2}NETCAPTURE_SECRET {4}Shared secret\n {2}NETCAPTURE_PROJECT {3}Default project for import\n\n$/);
    }
  });

  // --- a server with the blobs feature ----------------------------------------------
  // A capture whose response and request bodies were uploaded as blobs, and
  // are referred to: index marks them, and entry, get and search with
  // --blobs on read them, which the server puts back.
  const blobServer = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-commands-blobs-' });
  try {
    const { createHash } = await import('node:crypto');
    const ingest = (body) =>
      fetch(`${blobServer.base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET }, body: JSON.stringify({ project: 'acme-shop', captureId: '20261016-110000-blobs', ...body }) });
    const reference = async (text) => {
      const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
      await ingest({ op: 'blob', digest, bytes: Buffer.byteLength(text), text });
      return { _blob: { digest, bytes: Buffer.byteLength(text) } };
    };
    const stored = JSON.parse(JSON.stringify(CHECKOUT));
    const cart = stored[1];
    cart.response.content = { size: cart.response.content.size, mimeType: 'application/json', ...(await reference(cart.response.content.text)) };
    cart.request.postData = { mimeType: 'application/json', ...(await reference(cart.request.postData.text)) };
    await ingest({ op: 'start', label: 'blobs', startedAt: iso(T), scope: 'all-tabs', bodies: 'text', redacted: false });
    await ingest({ op: 'chunk', seq: 1, pages: [], entries: stored });
    const blobEnv = { NETCAPTURE_URL: blobServer.base, NETCAPTURE_SECRET: SECRET };
    const at = (...args) => run(args, blobEnv);
    const blobIndex = await at('index', '20261016-110000-blobs');
    const blobEntry = await at('entry', '20261016-110000-blobs', '1');
    const blobSearch = await at('search', '20261016-110000-blobs', 'tea-01');
    const blobSearchOn = await at('search', '20261016-110000-blobs', 'tea-01', '--blobs', 'on');
    const blobSearchUrl = await at('search', '20261016-110000-blobs', 'tea-01', '--blobs', 'on', '--in', 'url');
    const blobSearchBad = await at('search', '20261016-110000-blobs', 'tea-01', '--blobs', 'yes');
    const plainSearchOn = await cli('search', '20261016-100000-checkout', 'tea-01', '--project', 'acme-shop', '--blobs', 'on');
    const blobOut = join(dir, 'blobs.har');
    const blobGet = await at('get', '20261016-110000-blobs', '--out', blobOut);
    const blobHar = JSON.parse(await readFile(blobOut, 'utf8'));
    check('index marks a request whose bodies a server keeps as blobs (blob), which has a body', () => {
      assert.equal(blobIndex.code, 0, blobIndex.stderr);
      assert.equal(lines(blobIndex)[3], '    1  200 POST       64ms    34B  https://shop.example.com/api/cart  (blob)');
      assert.ok(!lines(blobIndex).some((line, i) => i !== 3 && line.includes('(blob)')), blobIndex.stdout);
    });
    check('entry and get give such bodies whole, as the server puts them back', () => {
      assert.equal(blobEntry.code, 0, blobEntry.stderr);
      const one = JSON.parse(blobEntry.stdout);
      assert.equal(one.response.content.text, CHECKOUT[1].response.content.text);
      assert.equal(one.request.postData.text, CHECKOUT[1].request.postData.text);
      assert.equal(blobGet.code, 0, blobGet.stderr);
      assert.deepEqual(blobHar.log.entries.map((e) => e.response.content.text ?? null), CHECKOUT.map((e) => e.response.content.text ?? null));
    });
    check('search reads blobs only with --blobs on, and says how many it read', () => {
      assert.deepEqual(lines(blobSearch), ['0 hits in 4 requests']);
      assert.deepEqual(lines(blobSearchOn), ['1 hits in 4 requests, 2 blobs searched', '    1  200 POST https://shop.example.com/api/cart']);
      assert.deepEqual(lines(blobSearchUrl), ['0 hits in 4 requests, 0 blobs searched']);
    });
    check('and on a server without the feature, which keeps no blob, searches as without it', () =>
      assert.deepEqual(lines(plainSearchOn), ['1 hits in 4 requests', '    1  200 POST https://shop.example.com/api/cart']));
    check('--blobs takes on or off', () => assert.deepEqual([blobSearchBad.code, blobSearchBad.stderr], [1, '--blobs takes on or off\n']));
  } finally {
    await blobServer.stop();
  }

  if (existsSync(join(ROOT, '.env.local')) || existsSync(join(ROOT, '.env'))) {
    results.push('  skip without a server or a secret: this clone has a .env file the CLI would read');
  } else {
    const noServer = await run(['list'], { NETCAPTURE_SECRET: SECRET });
    const noSecret = await run(['list'], { NETCAPTURE_URL: server.base });
    const statusNoSecret = await run(['status'], { NETCAPTURE_URL: server.base });
    check('without a server it says how to name one, and exits 1', () => {
      assert.equal(noServer.code, 1);
      assert.match(noServer.stderr, /^No server configured\.\n {2}--url https:\/\/your-server {7}for this one command\n {2}export NETCAPTURE_URL=… {9}or put NETCAPTURE_URL=… in .+\/\.env\.local\n$/);
    });
    check('without the secret it says where to set it, and exits 1, except for status', () => {
      assert.equal(noSecret.code, 1);
      assert.match(noSecret.stderr, /^NETCAPTURE_SECRET is not set\.\n {2}export NETCAPTURE_SECRET=… {4}\(or put it in .+\/\.env\.local\)\nIt is the value of NETCAPTURE_SECRET on your netcapture server\.\n$/);
      assert.equal(statusNoSecret.code, 0);
      assert.match(statusNoSecret.stdout, /^secret {4}MISSING$/m);
      assert.ok(!statusNoSecret.stdout.includes('reach'));
    });
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await rm(dir, { recursive: true, force: true });
}

console.log('commands');
console.log(results.join('\n'));
