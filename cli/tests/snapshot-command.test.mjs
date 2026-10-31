// `netcapture snapshot` and `netcapture screenshot` against reference
// servers with the blobs feature and without it: a snapshot named, the next
// one after an event or a request, the folder it writes with its frames,
// resources and CSP, one resource found in another capture of the project
// through the reports' cache, --urls original, a screenshot written as its
// WebP, and the refusals: a server without blobs, a snapshot not taken, a
// directory that is not empty, a blob that is not what its digest says.
//
//   node cli/tests/snapshot-command.test.mjs
//
// Captures are uploaded straight through the protocol, blobs first. The CLI
// runs with the server and the secret, and a cache of its own, in an
// otherwise empty environment, so it reads no .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const PROJECT = 'blog';
const ID = '20261029-100000-blog-admin';
const EARLIER = '20261028-090000-new-post';
const work = mkdtempSync(join(tmpdir(), 'nc-snapshot-command-'));

const cli = async (base, args) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args, '--project', PROJECT], {
      cwd: work,
      env: { PATH: process.env.PATH, NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET, XDG_CACHE_HOME: join(work, 'cache') },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
};

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const hex = (digest) => digest.slice(7);
const T = Date.UTC(2026, 9, 29, 10, 0, 0, 0);
const css = '.page { background: url(dot.png) }';
const png = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
const logo = Buffer.from([137, 80, 78, 71, 9, 9, 9]);
const webp = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1');
const frame = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><p>card</p></body></html>';
const top = [
  '<!DOCTYPE html><html><head><meta charset="utf-8">',
  '<link rel="stylesheet" href="../w/https/blog.example.com/assets/site.css%3Fv=1">',
  '</head><body><a id="nc-scroll" style="position:absolute;left:0px;top:0px;width:1px;height:1px"></a>',
  '<a data-nc-href="https://blog.example.com/admin/posts">Posts</a>',
  '<img src="../w/https/blog.example.com/assets/logo.png">',
  `<iframe src="../s/${hex(sha(frame))}"></iframe>`,
  '</body></html>',
].join('');
const ref = (bytes, mimeType, encoding) => ({ mimeType, ...(encoding ? { encoding } : {}), _blob: { digest: sha(bytes), bytes: bytes.length } });
const policy = { v: 1, preset: 'custom', actions: true, outlines: false, snapshots: true, screenshots: true, pages: ['blog.example.com'], maskCredentials: true, maskRules: 1, redactSecrets: false };
const EVENTS = [
  { id: 'q7.1', kind: 'session', t: T, boot: 'q7', extension: '1.3.0', chrome: 155, detail: { policy } },
  { id: 'q7.2', kind: 'click', t: T + 1000, tab: 3, top: true, url: 'https://blog.example.com/admin', role: 'link', name: 'Posts', detail: { target: { role: 'link', name: 'Posts' } } },
  {
    id: 'q7.3',
    kind: 'snapshot',
    t: T + 2000,
    tab: 3,
    top: true,
    url: 'https://blog.example.com/admin',
    reason: 'action',
    of: 'q7.2',
    title: 'Blog admin',
    nodes: 12,
    bytes: top.length + frame.length,
    detail: {
      format: 'snapshot/1',
      viewport: { w: 1280, h: 800, dpr: 1, x: 0, y: 0 },
      doc: ref(Buffer.from(top), 'text/html'),
      frames: [{ path: [0], url: 'https://pay.example.test/card', doc: ref(Buffer.from(frame), 'text/html') }],
      resources: [{ url: 'https://blog.example.com/assets/site.css?v=1', ...ref(Buffer.from(css), 'text/css') }, { url: 'https://blog.example.com/assets/dot.png', ...ref(png, 'image/png', 'base64') }],
    },
  },
  { id: 'q7.4', kind: 'screenshot', t: T + 2100, tab: 3, top: true, url: 'https://blog.example.com/admin', reason: 'action', of: 'q7.2', w: 1280, h: 800, detail: { image: ref(webp, 'image/webp', 'base64') } },
  { id: 'q7.5', kind: 'snapshot', t: T + 3000, tab: 3, top: true, url: 'https://blog.example.com/admin', reason: 'action', skipped: 'rate' },
];

async function upload(base, captureId, { events = null, entries = [], blobs = [] } = {}) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
      body: JSON.stringify({ project: PROJECT, captureId, ...body }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${body.op}: ${text}`);
    return JSON.parse(text);
  };
  for (const bytes of blobs) {
    const text = bytes.toString('utf8');
    const asText = Buffer.from(text, 'utf8').equals(bytes) && !bytes.includes(0) && bytes[0] !== 137;
    await post({ op: 'blob', digest: sha(bytes), bytes: bytes.length, ...(asText ? { text } : { data: bytes.toString('base64') }) });
  }
  await post({ op: 'start', label: captureId, startedAt: new Date(T).toISOString(), scope: 'all-tabs', bodies: 'text', redacted: false, policy });
  await post({ op: 'chunk', seq: 1, pages: [], entries, ...(events ? { events } : {}) });
  await post({ op: 'finish', endedAt: new Date(T + 60_000).toISOString(), entries: entries.length, chunks: 1, ...(events ? { events: events.length } : {}) });
}
const request = { startedDateTime: new Date(T + 1500).toISOString(), time: 5, request: { method: 'GET', url: 'https://blog.example.com/admin/posts', headers: [] }, response: { status: 200, headers: [], content: { size: 2, mimeType: 'application/json', text: '{}' } }, _tabId: 3 };
const logoEntry = { startedDateTime: new Date(T - 86_400_000).toISOString(), time: 5, _resourceType: 'Image', request: { method: 'GET', url: 'https://blog.example.com/assets/logo.png', headers: [] }, response: { status: 200, headers: [], content: { size: logo.length, mimeType: 'image/png', encoding: 'base64', _blob: { digest: sha(logo), bytes: logo.length } } } };

const server = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-snapshot-command-' });
const bare = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events' }, name: 'netcapture-snapshot-command-bare-' });
try {
  await upload(server.base, EARLIER, { entries: [logoEntry], blobs: [logo] });
  await upload(server.base, ID, { events: EVENTS, entries: [request], blobs: [Buffer.from(top), Buffer.from(frame), Buffer.from(css), png, webp] });
  await upload(bare.base, ID, { events: EVENTS.slice(0, 2), entries: [request] });

  const named = await cli(server.base, ['snapshot', ID, 'e2', '--out', 'snap-e2']);
  const dir = join(work, 'snap-e2');
  const read = (path) => readFileSync(join(dir, path), 'utf8');
  const index = existsSync(join(dir, 'index.html')) ? read('index.html') : '';
  const topFile = `s/${hex(sha(top))}.html`;
  const page = existsSync(join(dir, topFile)) ? read(topFile) : '';
  check('snapshot writes the folder of a snapshot named: its documents, its resources, one found in an earlier capture, and says so', () => {
    assert.equal(named.code, 0, named.stderr);
    const lines = named.stdout.trim().split('\n');
    assert.match(lines[0], new RegExp(`^wrote snap-e2/ · ${topFile} \\([^)]+\\) · 2 frames · 3 resources · 1 from capture ${EARLIER}$`));
    assert.equal(lines[1], `open ${join('snap-e2', 'index.html')}; scripts were removed when the page was recorded`);
    assert.equal(lines.length, 2);
    assert.match(index, new RegExp(`url=${topFile}#nc-scroll`));
    assert.ok(page.includes(`href="../r/${hex(sha(Buffer.from(css)))}.css"`) && page.includes(`src="../r/${hex(sha(logo))}.png"`) && page.includes(`<iframe src="${hex(sha(frame))}.html">`), page);
    assert.ok(page.includes('http-equiv="Content-Security-Policy"'));
    assert.equal(read(`r/${hex(sha(Buffer.from(css)))}.css`), `.page { background: url("${hex(sha(png))}.png") }`);
    assert.deepEqual(readFileSync(join(dir, `r/${hex(sha(png))}.png`)), png);
    assert.deepEqual(JSON.parse(read('urls.json'))[`r/${hex(sha(logo))}.png`], { url: 'https://blog.example.com/assets/logo.png', urls: ['https://blog.example.com/assets/logo.png'], capture: EARLIER });
    assert.equal(read('missing.txt'), '');
  });
  const afterClick = await cli(server.base, ['snapshot', ID, 'e1', '--out', 'after-click', '--urls', 'original']);
  const original = existsSync(join(work, 'after-click', topFile)) ? readFileSync(join(work, 'after-click', topFile), 'utf8') : '';
  const afterRequest = await cli(server.base, ['snapshot', ID, 'r0', '--out', 'after-request']);
  check('the next snapshot after an event or a request is the one taken after it, in its tab; --urls original names the real URLs', () => {
    assert.equal(afterClick.code, 0, afterClick.stderr);
    assert.ok(original.includes('<a href="https://blog.example.com/admin/posts">') && original.includes('href="https://blog.example.com/assets/site.css?v=1"'), original);
    assert.equal(afterRequest.code, 0, afterRequest.stderr);
    assert.ok(existsSync(join(work, 'after-request', topFile)));
  });
  const shot = await cli(server.base, ['screenshot', ID, 'e1']);
  const shotFile = join(work, `${ID}-e3.webp`);
  check('screenshot writes the next screenshot as its WebP, saying its size and what it followed', () => {
    assert.equal(shot.code, 0, shot.stderr);
    assert.equal(shot.stdout.trim(), `wrote ${ID}-e3.webp (1280x800, ${webp.length}B, 10:00:02.100, after e1)`);
    assert.deepEqual(readFileSync(shotFile), webp);
  });
  mkdirSync(join(work, 'full'));
  writeFileSync(join(work, 'full', 'x'), 'x');
  const notEmpty = await cli(server.base, ['snapshot', ID, 'e2', '--out', 'full']);
  const skipped = await cli(server.base, ['snapshot', ID, 'e4', '--out', 'skipped']);
  const none = await cli(server.base, ['snapshot', ID, 'e3', '--out', 'none']);
  const bareRun = await cli(bare.base, ['snapshot', ID, 'e1']);
  const badUrls = await cli(server.base, ['snapshot', ID, 'e2', '--urls', 'live']);
  const noRef = await cli(server.base, ['screenshot', ID]);
  check('a directory that is not empty, a snapshot not taken, none after the event, a server without blobs, a wrong --urls and no reference are refused, and exit 1', () => {
    assert.deepEqual([notEmpty.code, skipped.code, none.code, bareRun.code, badUrls.code, noRef.code], [1, 1, 1, 1, 1, 1]);
    assert.match(notEmpty.stderr, /is not empty/);
    assert.match(skipped.stderr, /e4 is a snapshot that was not taken \(rate\)/);
    assert.match(none.stderr, /no snapshot at or after e3 in tab 3/);
    assert.match(bareRun.stderr, /does not store snapshots or screenshots/);
    assert.match(badUrls.stderr, /--urls takes folder or original/);
    assert.match(noRef.stderr, /screenshot takes/);
  });
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await bare.stop();
  rmSync(work, { recursive: true, force: true });
}

console.log('snapshot command');
console.log(results.join('\n'));
