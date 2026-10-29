// `netcapture export --format bundle`, run as the CLI runs it, against a
// reference server with the blobs feature: a project of two captures of a
// blog's admin, one recorded with Mask credentials on and one with it off,
// each with a document, a stylesheet and a script stored as blobs, a
// script kept in its entry, an image, an API call, and a navigation, an
// outline, a DOM snapshot and a screenshot of the page. The bundle has a
// folder for the screen with its endpoints, its latest outline as
// `outline` prints it, its latest snapshot as `snapshot` writes it and its
// latest screenshot; the OpenAPI document of the origin, the channels and
// coverage; the scripts and stylesheets by their URLs' paths, a query told
// apart, the assets by digest, and urls.json naming each. With --secrets
// strip, the default, the capture recorded with masking off gives no
// snapshot or outline, and keep takes them; a directory that is not empty
// is refused; from a local --file, the reports, the scripts the HAR
// holds and its outlines, one the same as an earlier one too, and a note
// that the rest is the server's, its scripts read a body at a time; and a
// HAR of another tool, whose entries have no Chrome type, from --file and
// imported, its scripts and stylesheets known by their MIME types.
//
//   node cli/tests/bundle-command.test.mjs

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') throw new Error('check bodies must be synchronous; await the CLI before check()');
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'bundle-test-secret-4d1c';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const PROJECT = 'blog';
const BLOG = 'https://blog.example.com';
const dir = await mkdtemp(join(tmpdir(), 'netcapture-bundle-'));
const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

async function run(args, { base, secret = SECRET, node = [] } = {}) {
  const env = { PATH: process.env.PATH, XDG_CACHE_HOME: join(dir, 'cache'), ...(base ? { NETCAPTURE_URL: base } : {}), ...(secret ? { NETCAPTURE_SECRET: secret } : {}) };
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [...node, CLI, ...args], { env, cwd: dir, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
}

/** Every file under `root`, by its path relative to it. */
async function filesOf(root) {
  const out = new Map();
  const walk = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.set(relative(root, path).split('\\').join('/'), await readFile(path));
    }
  };
  await walk(root);
  return out;
}

let proxy = null;
const reference = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-bundle-ref-' });
try {
  const base = reference.base;
  const ingest = async (id, body) => {
    const res = await fetch(`${base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' }, body: JSON.stringify({ project: PROJECT, captureId: id, ...body }) });
    assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
  };
  const blob = async (id, bytes, base64 = false) => {
    await ingest(id, { op: 'blob', digest: sha(bytes), bytes: bytes.length, ...(base64 ? { data: bytes.toString('base64') } : { text: bytes.toString('utf8') }) });
    return { digest: sha(bytes), bytes: bytes.length };
  };
  const SIGNATURE = '7f3a9c2e1b4d5f6a7b8c9d0e1f2a3b4c';
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
  const SHEET = '.admin{color:rebeccapurple;background:url("/img/logo.png")}';
  const VENDOR = 'window.vendor = 3;';
  const APP_JS = 'console.log("admin");\n//# sourceMappingURL=app.js.map\n';
  const EXTRA_JS = 'window.extra = true;';
  const PAGE = `<!doctype html><html><head><title>Posts – Blog admin</title><link rel="stylesheet" href="/assets/app.css"></head><body><h1>Posts</h1><form method="get" action="/admin/posts" aria-label="Search"><input name="q"><button>Search</button></form><img src="/img/logo.png"></body></html>`;

  /** A capture of the posts page, `masked` saying whether it was recorded with Mask credentials on. */
  async function capture(id, { masked, t0, word }) {
    const at = (ms) => new Date(t0 + ms).toISOString();
    await ingest(id, { op: 'start', label: id, startedAt: at(0), scope: 'all-tabs', bodies: 'all', redacted: false, policy: { v: 1, preset: 'full', maskCredentials: masked } });
    const sheet = await blob(id, Buffer.from(SHEET));
    const vendor = await blob(id, Buffer.from(VENDOR));
    const logo = await blob(id, PNG, true);
    const snapshot = Buffer.from(
      `<!DOCTYPE html><meta charset="utf-8"><meta name="nc-snapshot" content="1"><html><head><title>Posts</title><link rel="stylesheet" href="../w/https/blog.example.com/assets/app.css"></head><body><h1>Posts ${word}</h1><img src="../w/https/blog.example.com/img/logo.png"><img loading="lazy" src="../w/https/cdn.example.com/hero.png%3Fv=2&signature=${SIGNATURE}"></body></html>`,
    );
    const doc = await blob(id, snapshot);
    const shot = await blob(id, Buffer.from(`RIFF....WEBPVP8 ${word}`), true);
    let n = 0;
    const entry = (ms, url, type, content, headers = []) => ({
      pageref: 'page_1', startedDateTime: at(ms), time: 5, _resourceType: type, _tabId: 3, _frameId: 'TOP', _requestId: `R${++n}`, _loaderId: 'L1',
      request: { method: 'GET', url, headers: [], queryString: [], cookies: [], httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: 0 },
      response: { status: 200, statusText: 'OK', headers, cookies: [], content, redirectURL: '', httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: -1 },
      cache: {}, timings: { send: 0, wait: 5, receive: 0 },
    });
    const entries = [
      entry(0, `${BLOG}/admin/posts`, 'Document', { size: PAGE.length, mimeType: 'text/html', text: PAGE }, [{ name: 'Content-Type', value: 'text/html' }]),
      entry(10, `${BLOG}/assets/app.css`, 'Stylesheet', { size: SHEET.length, mimeType: 'text/css', _blob: sheet }),
      entry(20, `${BLOG}/assets/app.js`, 'Script', { size: APP_JS.length, mimeType: 'application/javascript', text: APP_JS }),
      entry(25, `${BLOG}/assets/extra.js`, 'Script', { size: EXTRA_JS.length, mimeType: 'application/javascript', text: EXTRA_JS }),
      entry(30, `${BLOG}/assets/vendor.js?v=3`, 'Script', { size: VENDOR.length, mimeType: 'application/javascript', _blob: vendor }),
      entry(40, `${BLOG}/img/logo.png`, 'Image', { size: PNG.length, mimeType: 'image/png', encoding: 'base64', _blob: logo }),
      entry(50, `${BLOG}/api/posts?page=1`, 'Fetch', { size: 11, mimeType: 'application/json', text: '{"posts":[]}' }, [{ name: 'Content-Type', value: 'application/json' }]),
    ];
    const ev = (ms, kind, fields) => ({ id: `${id}.${ms}`, kind, t: t0 + ms, tab: 3, frame: 'TOP', top: true, url: `${BLOG}/admin/posts`, page: 'page_1', ...fields });
    const events = [
      ev(60, 'navigate', { how: 'load', title: 'Posts – Blog admin' }),
      ev(70, 'outline', { reason: 'load', title: 'Posts', detail: { format: 'outline/1', viewport: { w: 1280, h: 800 }, nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'heading', name: `Posts ${word}`, level: 1 }, { d: 1, role: 'textbox', name: 'Search', field: 'q', value: masked ? '' : 'typed-in-clear' }] } }),
      ev(80, 'snapshot', { reason: 'load', title: 'Posts', nodes: 9, bytes: snapshot.length, detail: { format: 'snapshot/1', doc: { mimeType: 'text/html', _blob: doc }, resources: [{ url: `${BLOG}/assets/app.css`, mimeType: 'text/css', _blob: sheet }, { url: `${BLOG}/img/logo.png`, mimeType: 'image/png', _blob: logo }] } }),
      ev(90, 'screenshot', { reason: 'load', w: 10, h: 10, detail: { image: { mimeType: 'image/webp', encoding: 'base64', _blob: shot } } }),
    ];
    await ingest(id, { op: 'chunk', seq: 1, pages: [{ id: 'page_1', startedDateTime: at(0), title: 'Posts – Blog admin' }], entries, events });
    await ingest(id, { op: 'finish', endedAt: at(100), entries: entries.length, chunks: 1, events: events.length });
  }
  const MASKED = '20261027-100000-masked';
  const CLEAR = '20261027-110000-clear';
  await capture(MASKED, { masked: true, t0: Date.parse('2026-10-27T10:00:00Z'), word: 'masked' });
  await capture(CLEAR, { masked: false, t0: Date.parse('2026-10-27T11:00:00Z'), word: 'clear' });

  // The server, through a proxy that notes what each run asks it.
  const asked = [];
  proxy = createServer((req, res) => {
    asked.push(req.url);
    const upstream = request(`${base}${req.url}`, { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    req.pipe(upstream);
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxied = `http://127.0.0.1:${proxy.address().port}`;

  const out = join(dir, 'bundle');
  const made = await run(['export', '--format', 'bundle', '--project', PROJECT, '--out', out], { base: proxied });
  const files = made.code === 0 ? await filesOf(out) : new Map();
  const screenDir = 'screens/GET_blog.example.com_admin_posts';
  const text = (path) => files.get(path)?.toString('utf8') ?? '';
  check('export --format bundle writes a folder a screen, the OpenAPI document of its origin, the channels, coverage, the scripts, stylesheets and assets, and says so', () => {
    assert.equal(made.code, 0, made.stderr);
    const said = made.stdout.trimEnd().split('\n');
    assert.match(said[0], new RegExp(`^wrote ${out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/ · 1 screen · 1 OpenAPI document · 0 channels · 2 assets \\([\\d.]+[BKM]\\) · coverage\\.json$`), said[0]);
    assert.equal(said[1], '  screens    1 folder: 1 snapshot, 1 screenshot, 1 outline');
    assert.match(said[2], /^ {2}files {6}3 scripts, 1 stylesheet, 2 assets \([\d.]+[BKM]\) → urls\.json$/);
    for (const path of [`${screenDir}/screen.json`, `${screenDir}/endpoints.json`, `${screenDir}/outline.txt`, `${screenDir}/snapshot/index.html`, `${screenDir}/screenshot.webp`, 'openapi-https_blog.example.com.json', 'channels.json', 'coverage.json', 'urls.json']) assert.ok(files.has(path), `${path}: ${[...files.keys()].join(', ')}`);
  });
  check("a screen's folder: the screen whole, what it called and loaded, and its latest outline, snapshot and screenshot of a capture masked as it was recorded", () => {
    const screen = JSON.parse(text(`${screenDir}/screen.json`)).screen;
    assert.equal(screen.path, '/admin/posts');
    const endpoints = JSON.parse(text(`${screenDir}/endpoints.json`));
    assert.deepEqual(endpoints.endpoints.map((e) => [e.method, e.path]), [['GET', '/api/posts']]);
    assert.ok(endpoints.resources.some((r) => r.type === 'stylesheet' && r.path === '/assets/app.css'));
    assert.match(text(`${screenDir}/outline.txt`), /heading "Posts masked"/);
    const snapshot = [...files.keys()].find((p) => p.startsWith(`${screenDir}/snapshot/s/`));
    assert.ok(text(snapshot).includes('Posts masked') && text(snapshot).includes('Content-Security-Policy'), text(snapshot).slice(0, 300));
    assert.ok([...files.keys()].some((p) => p.startsWith(`${screenDir}/snapshot/r/`) && p.endsWith('.png')), 'its image a file of its folder');
    assert.equal(text(`${screenDir}/screenshot.webp`), 'RIFF....WEBPVP8 clear', 'the newest screenshot: screenshots are never masked, whatever the setting');
    assert.match(made.stdout, /note {7}2 outlines or snapshots of captures recorded with Mask credentials off left out \(--secrets keep includes them\)/);
    assert.ok(!made.stdout.includes('typed-in-clear') && ![...files.values()].some((b) => b.includes('typed-in-clear')), 'nothing typed in clear');
    // A signed URL the snapshot named and no capture stored: masked in the screen and coverage, as the reports print it.
    assert.ok(screen.references.some((r) => r.url === 'https://cdn.example.com/hero.png?v=2&signature=[masked:token]'), JSON.stringify(screen.references));
    for (const path of [`${screenDir}/screen.json`, `${screenDir}/endpoints.json`, 'coverage.json', 'urls.json']) assert.ok(!text(path).includes(SIGNATURE), `${path} holds the signature`);
  });
  check('scripts and stylesheets by their URLs\' paths, a query told apart; assets by digest; urls.json naming each with its capture', () => {
    assert.equal(text('styles/blog.example.com/assets/app.css'), SHEET);
    assert.equal(text('scripts/blog.example.com/assets/app.js'), APP_JS);
    assert.equal(text('scripts/blog.example.com/assets/extra.js'), EXTRA_JS);
    const vendor = [...files.keys()].find((p) => /^scripts\/blog\.example\.com\/assets\/vendor\.js\.q[0-9a-f]{8}$/.test(p));
    assert.ok(vendor && text(vendor) === VENDOR, [...files.keys()].join(', '));
    const urls = JSON.parse(text('urls.json'));
    assert.deepEqual(urls['styles/blog.example.com/assets/app.css'], { url: `${BLOG}/assets/app.css`, capture: CLEAR });
    assert.equal(urls[vendor].url, `${BLOG}/assets/vendor.js?v=3`);
    const png = `assets/${sha(PNG).slice(7)}.png`;
    assert.ok(files.get(png)?.equals(PNG), png);
    assert.deepEqual(urls[png].urls, [`${BLOG}/img/logo.png`]);
    assert.ok(files.has(`assets/${sha(Buffer.from(SHEET)).slice(7)}.css`));
  });
  check('the OpenAPI document, the channels and coverage, as their reports write them, and the resources never stored', () => {
    const openapi = JSON.parse(text('openapi-https_blog.example.com.json'));
    assert.equal(openapi.openapi, '3.1.0');
    assert.deepEqual(Object.keys(openapi.paths), ['/api/posts']);
    assert.deepEqual(JSON.parse(text('channels.json')).channels, []);
    const coverage = JSON.parse(text('coverage.json'));
    assert.deepEqual(Object.keys(coverage), ['coverage', 'format', 'project', 'resources']);
    assert.ok(coverage.resources.resources.some((s) => s.resources.some((r) => r.reason === 'source-map' && r.url === `${BLOG}/assets/app.js.map`)), JSON.stringify(coverage.resources));
  });

  // Once the reports are cached, a run reads only what the bundle needs: the bodies kept in entries from their chunk, once a chunk.
  asked.length = 0;
  const counted = await run(['export', '--format', 'bundle', '--project', PROJECT, '--out', join(dir, 'counted')], { base: proxied });
  const countedFiles = counted.code === 0 ? await filesOf(join(dir, 'counted')) : new Map();
  check("the scripts and stylesheets kept in entries are read from the chunk that holds them, each chunk once, never with view=entry, which reads a capture's chunks from its first", () => {
    assert.equal(counted.code, 0, counted.stderr);
    const views = asked.map((u) => new URL(u, 'http://x').searchParams.get('view'));
    assert.equal(views.filter((v) => v === 'entry').length, 0, asked.join('\n'));
    assert.deepEqual(asked.filter((u) => u.includes('view=chunk&')).map((u) => [new URL(u, 'http://x').pathname.split('/').pop(), new URL(u, 'http://x').searchParams.get('seq')]), [[CLEAR, '1']], asked.join('\n'));
    for (const path of ['scripts/blog.example.com/assets/app.js', 'scripts/blog.example.com/assets/extra.js']) assert.ok(countedFiles.get(path)?.equals(files.get(path)), path);
  });

  const keep = await run(['export', '--format', 'bundle', '--project', PROJECT, '--out', join(dir, 'kept'), '--secrets', 'keep'], { base });
  const kept = keep.code === 0 ? await filesOf(join(dir, 'kept')) : new Map();
  const again = await run(['export', '--format', 'bundle', '--project', PROJECT, '--out', out], { base });
  check('--secrets keep takes the newest capture\'s outline and snapshot, recorded with masking off; a directory that is not empty is refused', () => {
    assert.equal(keep.code, 0, keep.stderr);
    assert.match(kept.get(`${screenDir}/outline.txt`)?.toString() ?? '', /heading "Posts clear"/);
    assert.ok(!keep.stdout.includes('left out'));
    assert.equal(again.code, 1);
    assert.equal(again.stderr.trim(), `${out} is not empty; --out names a new directory`);
  });

  // The download, as `get` writes it, read as a local HAR.
  const har = await (await fetch(`${base}/api/captures/${MASKED}?project=${PROJECT}`, { headers: { 'x-netcapture-secret': SECRET } })).text();
  await writeFile(join(dir, 'masked.har'), har);
  const offline = await run(['export', '--format', 'bundle', '--file', join(dir, 'masked.har'), '--out', join(dir, 'offline')], { secret: null });
  const offlineFiles = offline.code === 0 ? await filesOf(join(dir, 'offline')) : new Map();
  check('from a local --file: the reports, the scripts and stylesheets the HAR holds and the outline its events hold, no snapshot, screenshot or asset, and a note saying why', () => {
    assert.equal(offline.code, 0, offline.stderr);
    assert.match(offlineFiles.get(`${screenDir}/outline.txt`)?.toString() ?? '', /^e1  10:00:00\.070  https:\/\/blog\.example\.com\/admin\/posts  "Posts"  tab 3  load  1280x800\n.*heading "Posts masked"/s);
    assert.equal(offlineFiles.get(`${screenDir}/outline.txt`)?.toString(), files.get(`${screenDir}/outline.txt`)?.toString(), 'the outline as the server gives it');
    assert.match(offline.stdout, /^ {2}screens {4}1 folder: 0 snapshots, 0 screenshots, 1 outline$/m);
    assert.equal(offlineFiles.get('scripts/blog.example.com/assets/app.js')?.toString(), APP_JS);
    assert.equal(offlineFiles.get('scripts/blog.example.com/assets/extra.js')?.toString(), EXTRA_JS);
    assert.equal(offlineFiles.get('styles/blog.example.com/assets/app.css')?.toString(), SHEET, 'a body the download put back from its blob');
    assert.ok(![...offlineFiles.keys()].some((p) => p.includes('/snapshot/') || p.endsWith('.webp') || p.startsWith('assets/')), [...offlineFiles.keys()].join(', '));
    assert.match(offline.stdout, /note {7}from a local HAR: no snapshot, screenshot or blob, which a server serves/);
    assert.ok(existsSync(join(dir, 'offline', 'coverage.json')));
  });

  // A HAR whose scripts' and stylesheets' URL paths are both a file and a directory of another, in either order.
  const T = Date.parse('2026-10-27T12:00:00Z');
  /** The `n`th entry of a local HAR's page: a GET of `url` answered with `text`. */
  const harEntry = (n, url, type, mimeType, text) => ({
    pageref: 'page_1', startedDateTime: new Date(T + n * 10).toISOString(), time: 5, _resourceType: type, _tabId: 3, _frameId: 'TOP', _requestId: `R${n + 1}`,
    request: { method: 'GET', url, headers: [], queryString: [], cookies: [], httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: 0 },
    response: { status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: mimeType }], cookies: [], content: { size: text.length, mimeType, text }, redirectURL: '', httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: -1 },
    cache: {}, timings: { send: 0, wait: 5, receive: 0 },
  });
  const harHead = { version: '1.2', creator: { name: 'netcapture', version: '1.0.0' }, pages: [{ id: 'page_1', startedDateTime: new Date(T).toISOString(), title: 'Posts' }] };
  /** A local HAR of a page of blog.example.com and `files`, each { url, type, text }. */
  const harOf = (files) => {
    const entries = [harEntry(0, `${BLOG}/admin/posts`, 'Document', 'text/html', PAGE)];
    for (const f of files) entries.push(harEntry(entries.length, f.url, f.type, f.mimeType ?? (f.type === 'Stylesheet' ? 'text/css' : 'application/javascript'), f.text));
    return JSON.stringify({ log: { ...harHead, entries } });
  };
  const nested = [
    // A file, then a directory of the same name: /js, then /js/app.js.
    { url: `${BLOG}/js`, type: 'Script', text: 'window.js = 1;' },
    { url: `${BLOG}/js/app.js`, type: 'Script', text: 'window.app = 2;' },
    // A directory, then a file of its name: /lib/x.js sorts before /lib~, whose ~ is written _ and dropped.
    { url: `${BLOG}/lib/x.js`, type: 'Script', text: 'window.x = 3;' },
    { url: `${BLOG}/lib~`, type: 'Script', text: 'window.lib = 4;' },
    // A path and the same path ending with /: a and a/index.
    { url: `${BLOG}/css/a`, type: 'Stylesheet', text: '.a{}' },
    { url: `${BLOG}/css/a/`, type: 'Stylesheet', text: '.a-index{}' },
  ];
  await writeFile(join(dir, 'nested.har'), harOf(nested));
  const clash = await run(['export', '--format', 'bundle', '--file', join(dir, 'nested.har'), '--out', join(dir, 'nested')], { secret: null });
  const clashFiles = clash.code === 0 ? await filesOf(join(dir, 'nested')) : new Map();
  check('a script or a stylesheet whose path is also a directory of another, in either order, is written beside it under a name no URL makes, and urls.json says which', () => {
    assert.equal(clash.code, 0, clash.stderr);
    const urls = JSON.parse(clashFiles.get('urls.json')?.toString() ?? '{}');
    const byUrl = new Map(Object.entries(urls).map(([path, v]) => [v.url, path]));
    for (const f of nested) {
      const path = byUrl.get(f.url);
      assert.ok(path, `${f.url}: ${JSON.stringify(urls)}`);
      assert.equal(clashFiles.get(path)?.toString(), f.text, path);
    }
    assert.equal(byUrl.get(`${BLOG}/js/app.js`), 'scripts/blog.example.com/js/app.js');
    assert.equal(byUrl.get(`${BLOG}/lib/x.js`), 'scripts/blog.example.com/lib/x.js');
    assert.equal(byUrl.get(`${BLOG}/css/a/`), 'styles/blog.example.com/css/a/index');
    for (const url of [`${BLOG}/js`, `${BLOG}/lib~`, `${BLOG}/css/a`]) assert.match(byUrl.get(url), /\.~[0-9a-f]{8}$/, url);
  });

  // A HAR of another tool, as Firefox and Playwright write one: no entry has
  // Chrome's type (`_resourceType`), so its scripts and stylesheets are
  // known by their responses' MIME types; read from --file, and imported to
  // the server, from which their bodies, kept in their entries, are read
  // with view=chunk.
  const SHOP = 'https://shop.example.com';
  const other = [
    { url: `${SHOP}/static/app.js`, mimeType: 'application/javascript', text: 'window.app = "other tool";' },
    { url: `${SHOP}/static/legacy.js`, mimeType: 'text/javascript; charset=utf-8', text: 'var legacy = 1;' },
    { url: `${SHOP}/static/module.mjs`, mimeType: 'text/ecmascript', text: 'export const m = 1;' },
    { url: `${SHOP}/static/site.css`, mimeType: 'text/css; charset=utf-8', text: '.shop{color:teal}' },
    { url: `${SHOP}/static/data.txt`, mimeType: 'text/plain', text: 'not code' },
    { url: `${SHOP}/static/config.json`, mimeType: 'application/json', text: '{"code":false}' },
  ];
  const otherHar = JSON.parse(harOf([]));
  otherHar.log.creator = { name: 'Firefox', version: '140.0' };
  otherHar.log.entries = [harEntry(0, `${SHOP}/cart`, 'Document', 'text/html', PAGE), ...other.map((f, i) => harEntry(i + 1, f.url, null, f.mimeType, f.text))];
  for (const e of otherHar.log.entries) for (const key of Object.keys(e)) if (key.startsWith('_')) delete e[key];
  await writeFile(join(dir, 'other-tool.har'), JSON.stringify(otherHar));
  const fromOther = await run(['export', '--format', 'bundle', '--file', join(dir, 'other-tool.har'), '--out', join(dir, 'other-tool')], { secret: null });
  const otherFiles = fromOther.code === 0 ? await filesOf(join(dir, 'other-tool')) : new Map();
  const imported = await run(['import', join(dir, 'other-tool.har'), '--project', 'acme-shop', '--label', 'other tool'], { base });
  const fromImported = imported.code === 0 ? await run(['export', '--format', 'bundle', '--project', 'acme-shop', '--out', join(dir, 'imported')], { base }) : imported;
  const importedFiles = fromImported.code === 0 ? await filesOf(join(dir, 'imported')) : new Map();
  check("a HAR of another tool, whose entries have no Chrome type: its scripts and stylesheets known by their MIME types, from --file and imported to the server, and nothing else", () => {
    assert.ok(otherHar.log.entries.every((e) => !('_resourceType' in e)));
    for (const [what, made, written] of [['--file', fromOther, otherFiles], ['imported', fromImported, importedFiles]]) {
      assert.equal(made.code, 0, `${what}: ${made.stderr}`);
      assert.equal(written.get('scripts/shop.example.com/static/app.js')?.toString(), other[0].text, what);
      assert.equal(written.get('scripts/shop.example.com/static/legacy.js')?.toString(), other[1].text, what);
      assert.equal(written.get('scripts/shop.example.com/static/module.mjs')?.toString(), other[2].text, what);
      assert.equal(written.get('styles/shop.example.com/static/site.css')?.toString(), other[3].text, what);
      const code = [...written.keys()].filter((p) => p.startsWith('scripts/') || p.startsWith('styles/')).sort();
      assert.deepEqual(code, ['scripts/shop.example.com/static/app.js', 'scripts/shop.example.com/static/legacy.js', 'scripts/shop.example.com/static/module.mjs', 'styles/shop.example.com/static/site.css'], what);
      assert.match(made.stdout, /^ {2}files {6}3 scripts, 1 stylesheet, 0 assets /m, what);
    }
  });

  // One API at two origins of one host: plain HTTP and HTTPS.
  const twoOrigins = [
    { url: 'http://api.example.com/v1/posts', type: 'Fetch', mimeType: 'application/json', text: '{"posts":[]}' },
    { url: 'https://api.example.com/v1/posts', type: 'Fetch', mimeType: 'application/json', text: '{"posts":[{"id":1}]}' },
    { url: 'https://api.example.com/v1/users', type: 'Fetch', mimeType: 'application/json', text: '{"users":[]}' },
  ];
  await writeFile(join(dir, 'origins.har'), harOf(twoOrigins));
  const both = await run(['export', '--format', 'bundle', '--file', join(dir, 'origins.har'), '--out', join(dir, 'origins')], { secret: null });
  const bothFiles = both.code === 0 ? await filesOf(join(dir, 'origins')) : new Map();
  check('two origins of one host, http:// and https://, give two OpenAPI documents, each named by its scheme and host, and the summary counts what was written', () => {
    assert.equal(both.code, 0, both.stderr);
    const documents = [...bothFiles.keys()].filter((p) => p.startsWith('openapi-')).sort();
    assert.deepEqual(documents, ['openapi-http_api.example.com.json', 'openapi-https_api.example.com.json']);
    assert.deepEqual(Object.keys(JSON.parse(bothFiles.get('openapi-http_api.example.com.json').toString()).paths), ['/v1/posts']);
    assert.deepEqual(Object.keys(JSON.parse(bothFiles.get('openapi-https_api.example.com.json').toString()).paths), ['/v1/posts', '/v1/users']);
    assert.match(both.stdout, / · 2 OpenAPI documents · /);
  });

  // A Save .har whose latest outline is the same as an earlier one, which a second pass reads.
  const ev = (n, kind, fields) => ({ id: `local.${n}`, kind, t: T + 100 + n, tab: 3, frame: 'TOP', top: true, url: `${BLOG}/admin/posts`, page: 'page_1', ...fields });
  const saved = JSON.parse(harOf([]));
  saved.log._capture = { id: '20261027-120000-saved', project: PROJECT, startedAt: new Date(T).toISOString(), policy: { v: 1, preset: 'standard', maskCredentials: true } };
  saved.log._events = [
    ev(0, 'navigate', { how: 'load', title: 'Posts' }),
    ev(1, 'outline', { reason: 'load', title: 'Posts', detail: { format: 'outline/1', viewport: { w: 1280, h: 800 }, nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'heading', name: 'Posts saved', level: 1 }] } }),
    ev(2, 'click', { role: 'button', name: 'Search' }),
    ev(3, 'outline', { reason: 'click', title: 'Posts', of: 'local.2', detail: { same: 'local.1' } }),
  ];
  await writeFile(join(dir, 'saved.har'), JSON.stringify(saved));
  const fromSaved = await run(['export', '--format', 'bundle', '--file', join(dir, 'saved.har'), '--out', join(dir, 'saved')], { secret: null });
  const savedOutline = fromSaved.code === 0 ? await readFile(join(dir, 'saved', screenDir, 'outline.txt'), 'utf8').catch(() => '') : '';
  check("from --file, a screen's latest outline the same as an earlier one is printed with that one's nodes, as `outline` prints it", () => {
    assert.equal(fromSaved.code, 0, fromSaved.stderr);
    const lines = savedOutline.trimEnd().split('\n');
    assert.match(lines[0], /^e3  12:00:00\.103  https:\/\/blog\.example\.com\/admin\/posts  "Posts"  tab 3  click after e2 click .*same as e1$/, savedOutline);
    assert.ok(lines.some((l) => l.includes('heading "Posts saved"')), savedOutline);
  });

  // A Save .har of a site of many large scripts, read with a heap smaller than they are together.
  const SIGNED = `${BLOG}/js/signed.js?token=${SIGNATURE}`;
  const BODY = `/*${'x'.repeat(3 * 1024 * 1024)}*/`;
  await new Promise((resolve, reject) => {
    const w = createWriteStream(join(dir, 'large.har'));
    w.on('error', reject).on('finish', resolve);
    const head = JSON.stringify({ log: { ...harHead, entries: [harEntry(0, `${BLOG}/admin/posts`, 'Document', 'text/html', PAGE), harEntry(1, SIGNED, 'Script', 'application/javascript', 'window.signed = 1;')] } });
    w.write(head.slice(0, -3));
    for (let i = 0; i < 32; i++) w.write(`,${JSON.stringify(harEntry(2 + i, `${BLOG}/js/chunk-${i}.js`, 'Script', 'application/javascript', BODY))}`);
    w.end(']}}');
  });
  const large = await run(['export', '--format', 'bundle', '--file', join(dir, 'large.har'), '--out', join(dir, 'large')], { secret: null, node: ['--max-old-space-size=48'] });
  const largeUrls = large.code === 0 ? JSON.parse(await readFile(join(dir, 'large', 'urls.json'), 'utf8')) : {};
  check('from --file, each script is written as it is read, so 96 MB of scripts go through a 48 MB heap; one at a signed URL, which the digest names masked, is written too', () => {
    assert.equal(large.code, 0, large.stderr.slice(0, 400));
    assert.match(large.stdout, /^ {2}files {6}33 scripts, 0 stylesheets, 0 assets \(96\.\dM\) → urls\.json$/m);
    const signed = Object.entries(largeUrls).find(([, v]) => v.url.startsWith(`${BLOG}/js/signed.js`));
    assert.ok(signed && signed[1].url === `${BLOG}/js/signed.js?token=[masked:token]`, JSON.stringify(signed));
    assert.ok(!JSON.stringify(largeUrls).includes(SIGNATURE));
  });
  await rm(join(dir, 'large.har'), { force: true });
  await rm(join(dir, 'large'), { recursive: true, force: true });

} finally {
  if (proxy) await new Promise((resolve) => proxy.close(resolve));
  await reference.stop();
  await rm(dir, { recursive: true, force: true });
}

console.log('bundle-command');
console.log(results.join('\n'));
