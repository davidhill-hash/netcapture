// A WACZ that `netcapture export --format wacz` writes, opened in
// ReplayWeb.page, as a person opens one (design 11.12 and decision 4): a
// smoke test, run by CI in a job that does not block a merge, as the WACZ
// validators are. ReplayWeb.page is AGPL-3.0 and no dependency of
// netcapture: a pinned release is downloaded from the npm registry when the
// test runs, checked against its published integrity, served from
// 127.0.0.1 with the WACZ, and never kept in the repository.
//
//   node test/replay/replaywebpage.mjs
//   REPLAYWEBPAGE_TGZ=<replaywebpage-2.5.3.tgz> node test/replay/replaywebpage.mjs
//
// It needs the network to fetch the release, unless REPLAYWEBPAGE_TGZ names
// the tarball already downloaded (which is checked all the same), and a
// Chrome, as the browser tests find one (CHROME_PATH). Chrome is headless,
// on a new profile, and loads nothing but what the local server serves.
//
// Two WACZ files are written by cli/wacz.mjs. One is of a capture made
// here: a page and its stylesheet and image, a WebSocket, a DOM snapshot
// of the page with a word that only the snapshot holds, and a screenshot,
// its bytes and the image's taken by Chrome itself. ReplayWeb.page must
// list the page by its title, show its screenshot as the page's thumbnail,
// replay the page styled from the archive with its image, find it by the
// snapshot's word, and serve the snapshot's document and the socket's
// frames from their records. The other is of a capture the extension made
// in real Chrome, the Full-site walk of the browser tests
// (test/replay/fixtures/full-site.json, written by `FULL_SITE_FIXTURE=1
// node test/e2e/scenarios/full-site.mjs`): its snapshot as the serializer
// writes one, with frames by their index paths, an iframe of another site
// at urn:netcapture:frame:, and its canvases, adopted sheets and large
// images as parts, inlined as data: URLs. ReplayWeb.page must list its
// page, show its thumbnail and serve the snapshot's document and the
// other site's frame from their records, as written.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWaczWriter, fileSink } from '../../cli/wacz.mjs';
import { resourcePath } from '../../cli/lib/snapshot-folder.mjs';
import { parseCdx, readWacz } from '../../cli/tests/wacz-read.mjs';
import * as h from '../e2e/lib/index.mjs';

/** The release run, and the integrity the npm registry publishes for its tarball. */
export const REPLAYWEBPAGE = Object.freeze({
  version: '2.5.3',
  tarball: 'https://registry.npmjs.org/replaywebpage/-/replaywebpage-2.5.3.tgz',
  integrity: 'sha512-nCj2PSON3BxeSJKE8AsYPyULv0XPZKJWfy4l9PyQre9SqwLZ+WKZVs/sfLqPOQ4GrH+0YkjbwOhr8cSTH08gsQ==',
});

const ORIGIN = 'https://blog.example.test';
const PAGE_URL = `${ORIGIN}/smoke`;
/** A word only the snapshot holds: the page's own HTML does not. */
const SNAPSHOT_WORD = 'quokkaword';
const T0 = Date.UTC(2026, 9, 27, 9);

/**
 * The release's tarball: REPLAYWEBPAGE_TGZ, or fetched. { integrity, root }:
 * the integrity of its bytes, and where it is extracted, only when that is
 * the registry's (null otherwise: a tarball that is not is never opened).
 */
async function tarball(dir) {
  let bytes;
  if (process.env.REPLAYWEBPAGE_TGZ) bytes = await readFile(process.env.REPLAYWEBPAGE_TGZ);
  else {
    const res = await fetch(REPLAYWEBPAGE.tarball);
    if (!res.ok) throw new Error(`${REPLAYWEBPAGE.tarball}: ${res.status}`);
    bytes = Buffer.from(await res.arrayBuffer());
  }
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== REPLAYWEBPAGE.integrity) return { integrity, root: null };
  const file = join(dir, `replaywebpage-${REPLAYWEBPAGE.version}.tgz`);
  await writeFile(file, bytes);
  // Extracted in a directory of its own, and only read from: its files are served, never run here.
  execFileSync('tar', ['-xzf', file, '-C', dir]);
  return { integrity, root: join(dir, 'package') };
}

/** A server on 127.0.0.1 of the release's files and of `archives` (path → bytes), with ranges, as ReplayWeb.page reads a WACZ by its parts. */
async function serve(root, archives) {
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
  const asked = [];
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    asked.push(path);
    try {
      let bytes;
      let type;
      if (archives.has(path)) {
        bytes = archives.get(path);
        type = 'application/octet-stream';
      } else {
        const file = normalize(join(root, path === '/' ? 'index.html' : path));
        if (!file.startsWith(root + sep)) throw new Error('outside');
        if (!(await stat(file)).isFile()) throw new Error('not a file');
        bytes = await readFile(file);
        type = TYPES[extname(file)] ?? 'application/octet-stream';
      }
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
        res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${bytes.length}`, 'content-length': end - start + 1 });
        res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { ...head, 'content-length': bytes.length });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  return { url: `http://127.0.0.1:${server.address().port}`, asked, close };
}

/** An entry of the capture, as the extension records one. */
function entry(ms, url, { type, mime, text, encoding, status = 200, headers = [], pageref = 'page_1', ...extra }) {
  return {
    pageref,
    startedDateTime: new Date(T0 + ms).toISOString(),
    time: 5,
    request: { method: 'GET', url, httpVersion: 'http/1.1', headers: [{ name: 'Host', value: new URL(url).host }], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
    response: {
      status,
      statusText: status === 101 ? 'Switching Protocols' : 'OK',
      httpVersion: 'http/1.1',
      headers: [...(mime ? [{ name: 'Content-Type', value: mime }] : []), ...headers],
      cookies: [],
      content: { size: text?.length ?? 0, mimeType: mime ?? '', ...(text !== undefined ? { text } : {}), ...(encoding ? { encoding } : {}) },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { send: 0, wait: 5, receive: 0 },
    _resourceType: type,
    _loaderId: 'L1',
    ...extra,
  };
}

/** The WACZ of a capture made here, its images Chrome's: { bytes, summary }. */
async function makeWacz(dir, { png, webp }) {
  const blobs = new Map();
  const put = (bytes) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    const digest = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    blobs.set(digest, buf);
    return { digest, bytes: buf.length };
  };
  const page = `<!doctype html><html><head><title>Smoke page</title><link rel="stylesheet" href="/smoke.css"></head><body><h1 id="heading">Archived heading</h1><img id="logo" src="/logo.png" width="40" height="30"></body></html>`;
  const snapshot = put(
    `<!DOCTYPE html><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=${PAGE_URL}; t=1"><html><head><title>Smoke page</title><link rel="stylesheet" href="${resourcePath(`${ORIGIN}/smoke.css`)}"></head>` +
      `<body><h1 id="heading">Archived heading</h1><p>A ${SNAPSHOT_WORD} the page showed after a click.</p><img src="${resourcePath(`${ORIGIN}/logo.png`)}"></body></html>`,
  );
  const shot = put(webp);
  const sheet = 'h1 { color: rgb(0, 128, 0); }';
  const frames = [
    { type: 'send', time: (T0 + 400) / 1000, opcode: 1, data: '{"type":"subscribe","channel":"posts"}' },
    { type: 'receive', time: (T0 + 450) / 1000, opcode: 1, data: '{"event":"post.updated","id":42}' },
  ];
  const ws = { _requestId: 'ws.1', _tabId: 3 };
  const entries = [
    entry(0, PAGE_URL, { type: 'Document', mime: 'text/html; charset=utf-8', text: page }),
    entry(50, `${ORIGIN}/smoke.css`, { type: 'Stylesheet', mime: 'text/css', text: sheet }),
    entry(60, `${ORIGIN}/logo.png`, { type: 'Image', mime: 'image/png', text: png.toString('base64'), encoding: 'base64' }),
    entry(300, 'wss://blog.example.test/live', { type: 'WebSocket', status: 101, headers: [{ name: 'Upgrade', value: 'websocket' }, { name: 'Connection', value: 'Upgrade' }], _segment: 0, ...ws }),
    entry(300, 'wss://blog.example.test/live', { type: 'WebSocket', status: 101, _segment: 1, _webSocketMessages: frames, ...ws }),
  ];
  const events = [
    { id: 'r.1', kind: 'snapshot', t: T0 + 1000, tab: 3, top: true, url: PAGE_URL, page: 'page_1', reason: 'load', title: 'Smoke page', detail: { format: 'snapshot/1', doc: { mimeType: 'text/html', _blob: snapshot }, resources: [] } },
    { id: 'r.2', kind: 'screenshot', t: T0 + 1010, tab: 3, top: true, url: PAGE_URL, page: 'page_1', reason: 'load', w: 320, h: 200, detail: { image: { mimeType: 'image/webp', encoding: 'base64', _blob: shot } } },
  ];
  const path = join(dir, 'archive.wacz');
  const sink = await fileSink(path);
  const writer = await createWaczWriter({
    sink,
    capture: { id: '20261027-090000-smoke', project: 'blog', label: 'smoke', policy: { preset: 'full', maskCredentials: true } },
    software: 'netcapture smoke test',
    created: new Date(T0),
    blob: async (digest) => blobs.get(digest) ?? null,
  });
  writer.page({ id: 'page_1', startedDateTime: new Date(T0).toISOString(), title: 'Smoke page', _tabId: 3 });
  for (const [n, e] of entries.entries()) await writer.entry(e, n);
  for (const e of events) await writer.event(e);
  const summary = await writer.finish();
  await sink.close();
  return { bytes: await readFile(path), summary };
}

/** The capture the extension made in real Chrome, the Full-site walk of the browser tests. */
const FIXTURE = fileURLToPath(new URL('./fixtures/full-site.json', import.meta.url));

/**
 * The WACZ of the fixture's capture, as `export --format wacz` writes one
 * from the server it was recorded to: { bytes, summary, url, frame }, `url`
 * its snapshot's page and `frame` the URN of its frame of another site.
 */
async function fixtureWacz(dir) {
  const { log, blobs } = JSON.parse(await readFile(FIXTURE, 'utf8'));
  const stored = new Map(Object.entries(blobs).map(([digest, base64]) => [digest, Buffer.from(base64, 'base64')]));
  const path = join(dir, 'full-site.wacz');
  const sink = await fileSink(path);
  const writer = await createWaczWriter({ sink, capture: log._capture, software: 'netcapture smoke test', created: new Date(T0), blob: async (digest) => stored.get(digest) ?? null });
  for (const page of log.pages ?? []) writer.page(page);
  for (const [n, e] of log.entries.entries()) await writer.entry(e, n);
  for (const e of log._events ?? []) await writer.event(e);
  const summary = await writer.finish();
  await sink.close();
  const bytes = await readFile(path);
  const urns = readWacz(bytes).index.map((line) => parseCdx(line).json.url);
  return {
    bytes,
    summary,
    url: log._events.find((e) => e.kind === 'snapshot').url,
    frame: urns.find((u) => /^urn:netcapture:frame:[\d.]+:http:\/\/pay\.example\.test:\d+\/snapshot\/card/.test(u)) ?? null,
  };
}

/** In the page: the elements matching `selector` in the document and in every shadow root under it. */
function deepAll(selector) {
  const out = [];
  const walk = (root) => {
    out.push(...root.querySelectorAll(selector));
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot);
  };
  walk(document);
  return out;
}

await h.scenario('replaywebpage', async (t) => {
  t.section('the release');
  const dir = await h.newDir('replaywebpage');
  const { integrity, root } = await tarball(dir);
  t.check(`ReplayWeb.page ${REPLAYWEBPAGE.version}'s tarball has the integrity the registry publishes`, integrity === REPLAYWEBPAGE.integrity && root !== null, integrity);
  if (!root) return;

  const { browser } = await h.launchChrome({ extension: null });
  // The images Chrome encodes itself: the screenshot as WebP, as the extension records one.
  const drawn = await h.openPage(browser);
  await drawn.setViewport({ width: 320, height: 200 });
  await drawn.setContent('<body style="margin:0;background:#1d6fe0"><h1 style="color:#fff;font:40px sans-serif;margin:40px">netcapture</h1></body>');
  const webp = Buffer.from(await drawn.screenshot({ type: 'webp', quality: 60 }));
  const png = Buffer.from(await drawn.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 40, height: 30 } }));
  await drawn.close();
  const { bytes, summary } = await makeWacz(dir, { png, webp });
  t.check('the WACZ holds the page, its socket, its snapshot and its thumbnail', summary.pages === 1 && summary.websockets === 1 && summary.snapshots === 1 && summary.thumbnails === 1 && summary.texts === 1, JSON.stringify(summary));
  const real = await fixtureWacz(dir);
  t.check(
    "the WACZ of the real capture holds its snapshot, its frame of another site at urn:netcapture:frame:, and its thumbnail",
    real.summary.snapshots === 1 && real.summary.thumbnails === 1 && real.frame !== null,
    JSON.stringify({ summary: real.summary, frame: real.frame }),
  );

  const server = await serve(root, new Map([['/archive.wacz', bytes], ['/full-site.wacz', real.bytes]]));
  try {
    t.section('ReplayWeb.page');
    const source = `${server.url}/archive.wacz`;
    const ui = await h.openPage(browser);
    const away = [];
    ui.on('request', (req) => {
      if (!req.url().startsWith(`${server.url}/`) && !/^(data|blob|about|chrome-extension):/.test(req.url())) away.push(req.url());
    });
    await ui.goto(`${server.url}/index.html?source=${encodeURIComponent(source)}`);
    // The texts of the leaves of every shadow tree, as the page list shows them.
    const texts = (find) =>
      eval(find)('*')
        .filter((el) => el.childElementCount === 0 && el.localName !== 'style')
        .map((el) => el.textContent.replace(/\s+/g, ' ').trim());
    const listed = await ui
      .waitForFunction((read, find) => eval(read)(find).includes('Smoke page'), { polling: 250, timeout: 60_000 }, `(${texts})`, `(${deepAll})`)
      .then(() => true, () => false);
    t.check('it opens the WACZ and lists the page by its title', listed, listed ? 'listed' : 'not listed within 60 s');
    const thumbnail = await ui
      .waitForFunction((find) => eval(find)('img.thumbnail').find((img) => img.complete && img.naturalWidth > 0)?.getAttribute('src') ?? null, { polling: 250, timeout: 30_000 }, `(${deepAll})`)
      .then((handle) => handle.jsonValue(), () => null);
    t.check("it shows the page's screenshot as its thumbnail, at urn:thumbnail:<url>", typeof thumbnail === 'string' && thumbnail.endsWith(`/urn:thumbnail:${PAGE_URL}`), String(thumbnail));

    // The replay prefix, from the thumbnail's URL: <prefix>/<ts>id_/urn:thumbnail:<url>.
    const prefixOf = (shown) => (typeof shown === 'string' ? shown.slice(0, shown.indexOf('/urn:thumbnail:')) : null);
    /** What ReplayWeb.page serves of `url` under the replay prefix `at`, as a page's fetch gets it. */
    const servedAt = async (at, url) =>
      at ? ui.evaluate(async (u) => {
        const res = await fetch(u);
        return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
      }, `${new URL(at, server.url).href}/${url}`) : null;
    const prefix = prefixOf(thumbnail);
    const served = (url) => servedAt(prefix, url);
    const dom = await served(`urn:netcapture:dom:${PAGE_URL}`);
    t.check(
      "it serves the snapshot's document from its record, its resources named by their absolute URLs",
      dom?.status === 200 && /^text\/html/.test(dom.type ?? '') && dom.text.includes(SNAPSHOT_WORD) && dom.text.includes(`href="${ORIGIN}/smoke.css"`),
      JSON.stringify(dom ? { ...dom, text: dom.text.slice(0, 200) } : null),
    );
    const socket = await served('wss://blog.example.test/live');
    const socketLines = socket?.status === 200 ? socket.text.trim().split('\n').map((line) => JSON.parse(line)) : [];
    t.check(
      "it serves the socket's frames from their record, a line of JSON a frame",
      socketLines.length === 2 && socketLines[1].payloadData === '{"event":"post.updated","id":42}' && /^application\/jsonl/.test(socket.type ?? ''),
      JSON.stringify(socket ? { ...socket, text: socket.text.slice(0, 200) } : null),
    );

    // The page replayed: styled by its stylesheet, its image drawn, from the archive.
    await ui.goto(`${server.url}/index.html?source=${encodeURIComponent(source)}#view=pages&url=${encodeURIComponent(PAGE_URL)}`);
    const replayed = await h
      .waitFor(
        async () => {
          for (const frame of ui.frames()) {
            const seen = await frame
              .evaluate(() => {
                const heading = document.getElementById('heading');
                const logo = document.getElementById('logo');
                return heading ? { color: getComputedStyle(heading).color, image: logo?.naturalWidth ?? 0 } : null;
              })
              .catch(() => null);
            if (seen && seen.color === 'rgb(0, 128, 0)' && seen.image > 0) return seen;
          }
          return null;
        },
        { timeout: 60_000, what: 'the page replayed' },
      )
      .catch(() => null);
    t.check('it replays the page, styled by its stylesheet and with its image, from the archive', replayed !== null, JSON.stringify(replayed));

    // Found by the word only its snapshot's text holds, which pages.jsonl gives
    // as the page's text. ReplayWeb.page's page list draws itself, "0 pages",
    // before it has fetched that text (its /textIndex), indexed it and run the
    // search, so its count is read only once the list says its search is done:
    // its index built, neither initialising nor searching, for this query, and
    // every result shown. The search runs on a page slowed down 4x, as on a
    // slow CI runner, where the list is first seen before its search: a count
    // read too early must fail here too.
    const searched = async (word) =>
      ui
        .waitForFunction(
          (read, find, query) => {
            const list = eval(find)('wr-page-view').find((el) => el.query === query);
            if (!list?.flex || list.updatingSearch || list.loading) return null;
            const all = eval(read)(find);
            const count = all.find((text) => /^\d+ pages?$/.test(text));
            return count ? { count, text: all.find((text) => text.includes('Archived heading')) ?? null } : null;
          },
          { polling: 250, timeout: 30_000 },
          `(${texts})`,
          `(${deepAll})`,
          word,
        )
        .then((handle) => handle.jsonValue(), () => null);
    await ui.emulateCPUThrottling(4);
    await ui.goto(`${server.url}/index.html?source=${encodeURIComponent(source)}#view=pages&query=${SNAPSHOT_WORD}`);
    const found = await searched(SNAPSHOT_WORD);
    await ui.goto(`${server.url}/index.html?source=${encodeURIComponent(source)}#view=pages&query=nosuchwordanywhere`);
    const none = await searched('nosuchwordanywhere');
    await ui.emulateCPUThrottling(null);
    t.check(
      `a search of its pages for "${SNAPSHOT_WORD}", a word only the snapshot's text holds, finds the page and shows that text; a word in none finds none`,
      found?.count === '1 page' && found.text?.includes(SNAPSHOT_WORD) && none?.count === '0 pages',
      JSON.stringify({ found, none }),
    );
    // The capture made in real Chrome, its snapshot as the serializer writes one.
    t.section('a capture made in real Chrome');
    await ui.goto(`${server.url}/index.html?source=${encodeURIComponent(`${server.url}/full-site.wacz`)}`);
    const realThumbnail = await ui
      .waitForFunction(
        (find, url) => eval(find)('img.thumbnail').find((img) => img.complete && img.naturalWidth > 0 && img.getAttribute('src')?.endsWith(`/urn:thumbnail:${url}`))?.getAttribute('src') ?? null,
        { polling: 250, timeout: 60_000 },
        `(${deepAll})`,
        real.url,
      )
      .then((handle) => handle.jsonValue(), () => null);
    t.check("it opens the WACZ and lists the page, with its screenshot as its thumbnail", typeof realThumbnail === 'string', String(realThumbnail));
    const realPrefix = prefixOf(realThumbnail);
    const realDom = await servedAt(realPrefix, `urn:netcapture:dom:${real.url}`);
    t.check(
      "it serves the snapshot's document from its record as written: the page, its frame of another site by its URN, its parts inlined as data: URLs",
      realDom?.status === 200 && /^text\/html/.test(realDom.type ?? '') && realDom.text.includes('Snapshot cases') &&
        realDom.text.includes(`src="${real.frame}"`) && /src="data:image\/png;base64,/.test(realDom.text) && !realDom.text.includes('../w/') && !realDom.text.includes('../b/'),
      JSON.stringify(realDom ? { ...realDom, text: realDom.text.slice(0, 200) } : null),
    );
    const realFrame = real.frame ? await servedAt(realPrefix, real.frame) : null;
    t.check(
      "it serves the frame of another site from its record, its card fields as the snapshot masked them",
      realFrame?.status === 200 && /^text\/html/.test(realFrame.type ?? '') && realFrame.text.includes('Pay with card') && realFrame.text.includes('data-nc-masked="card"'),
      JSON.stringify(realFrame ? { ...realFrame, text: realFrame.text.slice(0, 200) } : null),
    );
    t.check('ReplayWeb.page asked for nothing but the local server', away.length === 0, away.slice(0, 5).join(', ') || 'none');
    await ui.close();
  } finally {
    await server.close();
    // The release is not kept, in the run directory or the logs CI uploads.
    await rm(root, { recursive: true, force: true });
    await rm(join(dir, `replaywebpage-${REPLAYWEBPAGE.version}.tgz`), { force: true });
  }
});
