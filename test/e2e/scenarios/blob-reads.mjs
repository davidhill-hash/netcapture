// Blob reads, as Chrome takes them: a blob's bytes served with view=blob,
// and a body a blob holds read in the application's web UI, on servers with
// the blobs feature listed.
//
//   node test/e2e/scenarios/blob-reads.mjs
//
// A blob is what a recorded page sent, which can be a document with a
// script. view=blob serves it as bytes of no type, as an attachment, with
// nosniff and a policy that sandboxes it (docs/protocol.md, view=blob), so
// that Chrome saves it, whole, under its digest's name, and never shows it
// as a page of the server's origin: a tab sent to it with the secret, as
// the web UI's fetch of one sends it, downloads the file and stays where it
// was, and nothing of the document runs or loads. Chrome keeps none in its
// cache, which would give it to a later request without the secret. Against
// the reference server, and the application when it is built.
//
// The application's web UI reads an entry as stored, with view=entry and
// blobs=refs, and the start of each body a blob holds with view=blob, no more
// of it than it shows: a capture uploaded with its JSON response and its
// document stored as blobs shows both in the entry panel of its Requests tab,
// as text, the document's script and image never run or loaded, and of a
// body of megabytes its start, with its size. The capture is uploaded
// through the protocol, as a client uploads one, so that its blobs are the
// documents chosen here (blobs-upload.mjs checks the extension's uploads).

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const LABEL = 'blob reads';
const WITH_BLOBS = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** POST one operation to `server`'s upload route. */
async function ingest(server, body) {
  const res = await fetch(`${server.url}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': h.SECRET }, body: JSON.stringify({ project: PROJECT, ...body }) });
  const reply = await res.json().catch(() => null);
  if (res.status !== 200) throw new Error(`${body.op}: ${res.status} ${JSON.stringify(reply)}`);
  return reply;
}

await h.scenario('blob-reads', async (t) => {
  // Whatever a page of a blob would load or send, which nothing must.
  const hits = [];
  const beacon = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => beacon.listen(0, h.HOST, resolve));
  const beaconUrl = `http://${h.HOST}:${beacon.address().port}`;

  const servers = [['reference server', await h.startReferenceServer({ dataDir: await h.newDir('reference'), env: WITH_BLOBS })]];
  const built = existsSync(join(h.REPO, '.next', 'BUILD_ID'));
  if (built) servers.push(['application', await h.startApp({ dataDir: await h.newDir('app'), env: WITH_BLOBS })]);
  else t.note('the application is not built, so only the reference server is tried; `npm run build` adds it and its web UI');
  const { browser } = await h.launchChrome({ extension: null });
  t.log(`${await browser.version()}, beacon ${beaconUrl}`);

  try {
    for (const [name, server] of servers) {
      t.section(name);
      const token = h.token('blob');
      const captureId = `20261028-120000-${token}`;
      const json = JSON.stringify({ token, items: [{ id: 1, name: 'alpha' }] });
      const html = `<!doctype html><title>pwned</title><img src="${beaconUrl}/img?${token}"><script>window.__pwned = 1; fetch('${beaconUrl}/script?${token}');</script><p>${token}</p>`;
      // A body of megabytes, of which the entry panel shows the start only.
      const large = JSON.stringify({ token, rows: Array.from({ length: 60_000 }, (_, i) => ({ id: i, note: 'é'.repeat(20) })) });
      const blobs = { json: Buffer.from(json), html: Buffer.from(html), large: Buffer.from(large) };
      for (const bytes of Object.values(blobs)) {
        await ingest(server, { op: 'blob', captureId, digest: `sha256:${sha(bytes)}`, bytes: bytes.length, text: bytes.toString('utf8') });
      }
      const ref = (bytes, mimeType) => ({ size: bytes.length, mimeType, _blob: { digest: `sha256:${sha(bytes)}`, bytes: bytes.length } });
      const at = (s) => new Date(Date.UTC(2026, 9, 28, 12, 0, s)).toISOString();
      const entry = (n, url, mimeType, content) => ({
        startedDateTime: at(n),
        time: 12,
        request: { method: 'GET', url, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [{ name: 'Content-Type', value: mimeType }], cookies: [], content, redirectURL: '', headersSize: -1, bodySize: content.size },
        cache: {},
        timings: { send: 0, wait: 10, receive: 2 },
        _resourceType: n === 0 ? 'Document' : 'Fetch',
      });
      await ingest(server, { op: 'start', captureId, label: LABEL, startedAt: at(0), scope: 'all-tabs', bodies: 'text', redacted: false });
      await ingest(server, {
        op: 'chunk',
        captureId,
        seq: 1,
        pages: [],
        entries: [
          entry(0, `https://shop.example.com/page?token=${token}`, 'text/html', ref(blobs.html, 'text/html')),
          entry(1, `https://shop.example.com/api/items?token=${token}`, 'application/json', ref(blobs.json, 'application/json')),
          entry(2, `https://shop.example.com/api/rows?token=${token}`, 'application/json', ref(blobs.large, 'application/json')),
        ],
      });
      await ingest(server, { op: 'finish', captureId, entries: 3, chunks: 1 });

      // --- view=blob, opened in a tab ------------------------------------------------------
      const downloads = await h.newDir(`downloads-${name.replace(/\s+/g, '-')}`);
      const cdp = await browser.target().createCDPSession();
      const finished = new Map();
      cdp.on('Browser.downloadProgress', (e) => {
        if (e.state === 'completed' || e.state === 'canceled') finished.set(e.guid, e.state);
      });
      const begun = [];
      cdp.on('Browser.downloadWillBegin', (e) => begun.push(e));
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
      const page = await h.openPage(browser);
      await page.setExtraHTTPHeaders({ 'x-netcapture-secret': h.SECRET });
      const hex = sha(blobs.html);
      const blobUrl = `${server.url}/api/captures/${captureId}?project=${PROJECT}&view=blob&digest=sha256:${hex}`;
      const response = page.waitForResponse((res) => res.url() === blobUrl, { timeout: 15_000 });
      const navigated = await page.goto(blobUrl, { timeout: 15_000 }).then(() => 'loaded', (err) => String(err.message));
      const headers = (await response).headers();
      await h.waitFor(() => begun.length === 1 && finished.size === 1, { timeout: 15_000, what: 'the download to end' });
      const saved = await readdir(downloads);
      const bytes = saved.length === 1 ? await readFile(join(downloads, saved[0])) : null;
      t.check(
        'view=blob answers with bytes of no type, as an attachment, nosniff and a sandbox policy',
        headers['content-type'] === 'application/octet-stream' &&
          /^attachment\b/.test(headers['content-disposition'] ?? '') &&
          headers['x-content-type-options'] === 'nosniff' &&
          /(^|[;,]\s*)sandbox\s*([;,]|$)/.test(headers['content-security-policy'] ?? ''),
        JSON.stringify({ type: headers['content-type'], disposition: headers['content-disposition'], csp: headers['content-security-policy'] }),
      );
      t.check(
        'Chrome saves the blob, whole, under its digest, and does not show it: the tab stays where it was',
        [...finished.values()].join() === 'completed' && saved.length === 1 && saved[0] === hex && bytes?.equals(blobs.html) && page.url() === 'about:blank' && /ERR_ABORTED/.test(navigated),
        `navigation: ${navigated}; tab at ${page.url()}; saved ${JSON.stringify(saved)}, ${bytes?.length} of ${blobs.html.length} bytes, ${[...finished.values()]}`,
      );
      await page.close();
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
      await cdp.detach();

      // --- view=blob and Chrome's cache ----------------------------------------------------
      // The secret is a header, and a cache keys a response on its URL: a
      // blob kept in Chrome's cache would be given to a later request
      // without the secret, by any page of the server's origin: here the
      // web UI's page, whose policy lets it fetch the API, or the reference
      // server's handshake.
      const origin = await h.openPage(browser);
      await origin.goto(`${server.url}${name === 'application' ? '/captures' : '/api/ingest'}`, { timeout: 15_000 });
      const cached = await origin.evaluate(
        async (url, secret) => {
          const withSecret = await fetch(url, { headers: { 'x-netcapture-secret': secret } });
          await withSecret.arrayBuffer();
          const without = await fetch(url);
          await without.arrayBuffer();
          return { withSecret: withSecret.status, without: without.status, cacheControl: withSecret.headers.get('cache-control') };
        },
        blobUrl,
        h.SECRET,
      );
      t.check(
        "Chrome keeps no blob in its cache: a fetch of view=blob without the secret, after one with it, is 401",
        cached.withSecret === 200 && cached.without === 401,
        JSON.stringify(cached),
      );
      await origin.close();

      // --- the web UI's entry panel --------------------------------------------------------
      if (name === 'application') {
        const ui = await h.openPage(browser);
        const errors = [];
        ui.on('pageerror', (err) => errors.push(String(err)));
        const reads = [];
        ui.on('request', (req) => {
          const url = new URL(req.url());
          if (url.pathname.startsWith('/api/captures/')) reads.push({ view: url.searchParams.get('view'), blobs: url.searchParams.get('blobs'), digest: url.searchParams.get('digest') });
        });
        const findText = async (selector, text) =>
          (
            await ui.waitForFunction(
              (sel, want) => [...document.querySelectorAll(sel)].find((el) => el.textContent.trim() === want) ?? null,
              { polling: 50, timeout: 15_000 },
              selector,
              text,
            )
          ).asElement();
        await ui.goto(`${server.url}/captures`);
        await ui.waitForSelector('form input[type=password]', { timeout: 15_000 });
        await ui.type('form input[type=password]', h.SECRET);
        await ui.click('form button');
        await (await findText('button', PROJECT)).click();
        await (await findText('button', LABEL)).click();
        await ui.waitForSelector('[data-requests] tbody tr[data-r="1"]', { timeout: 15_000 });
        /** The entry panel of row `r`, once it shows `want`. */
        const panel = async (r, want) => {
          await ui.click(`[data-requests] tbody tr[data-r="${r}"]`);
          await ui.waitForFunction((text) => document.querySelector('[data-panel=entry] pre')?.textContent.includes(text), { polling: 50, timeout: 15_000 }, want);
          return ui.$eval('[data-panel=entry] pre', (el) => el.textContent);
        };
        const jsonPanel = await panel(1, '/api/items');
        t.check('the entry panel shows a body a blob holds, read with view=blob', jsonPanel.includes(JSON.stringify(json).slice(1, -1)) && jsonPanel.includes('"_blob"'), jsonPanel.slice(0, 400));
        const largePanel = await panel(2, '/api/rows');
        t.check(
          'and of a body of megabytes its start only, saying how large it is and that the rest is not read',
          largePanel.includes(JSON.stringify(large.slice(0, 1000)).slice(1, -1)) && largePanel.includes(`${blobs.large.length.toLocaleString('en-US')} bytes in all, the rest not read in this view`),
          largePanel.slice(-300),
        );
        const htmlPanel = await panel(0, '/page?token');
        await h.observationWindow(500); // time for anything the document would load to be asked for
        const dom = await ui.evaluate(() => ({ pwned: window.__pwned ?? null, elements: document.querySelectorAll('main img, main script:not([src]):not([nonce]), main iframe').length }));
        t.check(
          "and a document's, as text: its script does not run and its image is not loaded",
          htmlPanel.includes('<script>window.__pwned = 1;') && dom.pwned === null && dom.elements === 0 && errors.length === 0,
          `${JSON.stringify(dom)}; errors ${errors.join(' | ')}; ${htmlPanel.slice(0, 200)}`,
        );
        const entryReads = reads.filter((r) => r.view === 'entry');
        const blobReads = reads.filter((r) => r.view === 'blob').map((r) => r.digest);
        t.check(
          'the web UI reads entries as stored, with blobs=refs, and what it shows of their blobs with view=blob',
          entryReads.length >= 3 && entryReads.every((r) => r.blobs === 'refs') && [blobs.json, blobs.html, blobs.large].every((bytes) => blobReads.includes(`sha256:${sha(bytes)}`)),
          JSON.stringify(reads),
        );
        t.log(`the web UI's reads: ${reads.map((r) => [r.view, r.blobs].filter(Boolean).join('&')).join(', ')}`);
        await ui.close();
      }
      t.check('nothing of the document ran or loaded, in a tab or in the web UI', hits.length === 0, hits.join(', ') || 'no request');
    }
  } finally {
    await new Promise((resolve) => beacon.close(resolve));
  }
});
