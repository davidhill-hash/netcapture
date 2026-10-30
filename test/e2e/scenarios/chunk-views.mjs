// Chunk views: a capture the extension uploads in several chunks, read back
// chunk by chunk through view=chunks and view=chunk, is the same capture the
// HAR download and the streamed index give, on the reference server and on
// the application when it is built (`npm run build`).
//
//   node test/e2e/scenarios/chunk-views.mjs
//
// A reader that keeps what it read fetches only the chunks it has not seen,
// so the chunks, in seq order, must hold every entry the extension uploaded,
// once, in the order of the index, whose row n is the entry n of the
// download; and the pages of the chunks, the last version of each, must be
// the download's pages. Each of three pages of the fixture site is uploaded
// with Push now before the next is loaded, so that the capture has at least
// three chunks. The handshake's views and features are checked as the
// extension sees them.
//
// Both servers offer the events feature, whose chunk replies carry a count of
// events, and this extension sends none yet: it must upload as before, the
// chunks must list and hold no events, view=events must list none, and the
// download must have no _events, as from a server without the feature.
//
// Each is tried as it starts, which does not offer the blobs feature, and
// with it listed in NETCAPTURE_FEATURES. With it, chunk replies count the
// blobs a chunk references, and the application stores chunks gzipped; the
// pages' bodies are all smaller than the 64 KiB from which the extension
// stores a body as a blob (blobs-upload.mjs checks those it does). It must
// upload as before: no blob is stored, no chunk references one, and every
// read is the same, whether the chunks are stored gzipped, as by the
// application with blobs, or as they are, as by the reference server and by
// either server without them.

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const LABEL = 'chunk views';
/** Fetches per page: 4, 6 and 8, each page's document besides. */
const BATCHES = [4, 6, 8];

/** GET from the server's API with the secret, as JSON. */
const read = async (server, path) => {
  const res = await fetch(`${server.url}${path}`, { headers: { 'x-netcapture-secret': h.SECRET } });
  return { status: res.status, body: await res.json().catch(() => null) };
};

/** Every file under a directory, relative to it; [] for one that does not exist. */
const filesUnder = async (dir) =>
  (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((item) => item.isFile())
    .map((item) => join(item.parentPath, item.name).slice(dir.length + 1));

await h.scenario('chunk-views', async (t) => {
  const site = await h.startFixtureSite();
  // [name, start, whether the server offers blobs, whether it stores a capture's chunks gzipped]
  const withBlobs = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
  const servers = [
    ['reference server', async (dataDir) => h.startReferenceServer({ dataDir }), false, false],
    ['reference server with blobs', async (dataDir) => h.startReferenceServer({ dataDir, env: withBlobs }), true, false],
  ];
  if (existsSync(join(h.REPO, '.next', 'BUILD_ID'))) {
    servers.push(['application', async (dataDir) => h.startApp({ dataDir }), false, false]);
    servers.push(['application with blobs', async (dataDir) => h.startApp({ dataDir, env: withBlobs }), true, true]);
  } else {
    t.note('the application is not built, so only the reference server is tried; `npm run build` adds it');
  }
  const chrome = await h.launchChrome();
  const { browser, ext } = chrome;
  t.log(`${await browser.version()} (pid ${chrome.pid}), extension ${chrome.extensionId} ${await ext.manifestVersion()}`);

  for (const [name, start, blobs, gzipped] of servers) {
    t.section(name);
    const dataDir = await h.newDir(name.replace(/\s+/g, '-'));
    const server = await start(dataDir);
    t.log(`${name} ${server.url}, fixture site ${site.origin('blog')}`);

    const caps = await (await fetch(`${server.url}/api/ingest`)).json();
    t.check(
      `the handshake lists the chunk views, the events views, and the policy and events features${blobs ? ', and blobs' : ', and not blobs'}`,
      ['chunks', 'chunk', 'events', 'event'].every((v) => caps.views.includes(v)) &&
        caps.features?.includes('policy') &&
        caps.features?.includes('events') &&
        caps.features?.includes('blobs') === blobs,
      `views ${JSON.stringify(caps.views)}, features ${JSON.stringify(caps.features)}`,
    );

    await ext.setSettings({ serverBase: server.url, ingestSecret: h.SECRET, project: PROJECT });
    const page = await h.openPage(browser, site.url('/blank'));
    const tabId = await ext.tabIdOf(page);
    const { state: started } = await ext.startCapture({ label: LABEL, project: PROJECT });
    const captureId = started.captureId;
    await ext.waitForAttached([tabId]);

    let recorded = 0;
    for (const [i, n] of BATCHES.entries()) {
      const token = h.token(`chunks-${i}`);
      await page.goto(site.url(`/many?n=${n}&token=${token}`));
      await h.pageDone(page);
      recorded += n + 1;
      await ext.waitForEntries(recorded);
      const pushed = await ext.pushNow();
      t.log(`page ${i + 1}: ${n + 1} requests, uploaded ${pushed.uploaded} of ${pushed.entries}, seq ${pushed.seq}`);
    }
    const { state: stopped } = await ext.stopCapture();
    await page.close();
    t.check(
      'Stop uploads every request',
      stopped.uploaded === recorded && stopped.pending === 0 && stopped.lastError === null,
      `recorded ${recorded}, uploaded ${stopped.uploaded}, pending ${stopped.pending}, lastError ${stopped.lastError}`,
    );

    const capture = (query) => `/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}${query}`;
    const listed = await read(server, capture('&view=chunks'));
    const har = await read(server, capture(''));
    const seqs = (listed.body?.chunks ?? []).map((c) => c.seq);
    t.check(
      'view=chunks lists chunks 1 to N, N being the chunks finish reported, each with its sizes',
      listed.status === 200 &&
        seqs.length >= BATCHES.length &&
        seqs.every((seq, i) => seq === i + 1) &&
        seqs.length === har.body?.log?._capture?.chunks &&
        listed.body.chunks.every((c) => c.bytes > 0 && Number.isInteger(c.pages) && c.pages >= 0 && c.events === 0),
      `${listed.status}: ${JSON.stringify(listed.body?.chunks)}; finish reported ${har.body?.log?._capture?.chunks}`,
    );

    const entries = [];
    const pages = [];
    const refused = [];
    const pagesSizes = [];
    const withEvents = [];
    for (const [i, seq] of seqs.entries()) {
      const chunk = await read(server, capture(`&view=chunk&seq=${seq}`));
      if (chunk.status !== 200 || chunk.body?.seq !== seq) refused.push(`${seq}: ${chunk.status}`);
      if (JSON.stringify(chunk.body?.events) !== '[]') withEvents.push(`${seq}: ${JSON.stringify(chunk.body?.events)?.slice(0, 80)}`);
      entries.push(...(chunk.body?.entries ?? []));
      pages.push(...(chunk.body?.pages ?? []));
      const listedPages = listed.body.chunks[i].pages;
      if ((listedPages > 0) !== (chunk.body?.pages?.length > 0)) pagesSizes.push(`seq ${seq}: pages ${listedPages}, ${chunk.body?.pages?.length} records`);
    }
    t.check('view=chunk returns each listed chunk', refused.length === 0, refused.join(', ') || `${seqs.length} chunks`);
    t.check('each chunk holds an empty list of events: the extension sends none yet', withEvents.length === 0, withEvents.join('; ') || `${seqs.length} chunks`);
    const events = await read(server, capture('&view=events'));
    t.check(
      'view=events lists none, and the download has no _events, as from a server without the feature',
      events.status === 200 && events.body?.count === 0 && events.body?.events?.length === 0 && har.body?.log && !('_events' in har.body.log) && har.body.log._capture?.events === undefined,
      `view=events ${events.status} ${JSON.stringify(events.body)}; download log keys ${Object.keys(har.body?.log ?? {}).join(', ')}`,
    );
    t.check(
      'a chunk is listed with a pages size exactly when it has pages',
      pagesSizes.length === 0,
      pagesSizes.join('; ') || `${listed.body.chunks.filter((c) => c.pages > 0).length} of ${seqs.length} with pages`,
    );
    t.check(
      'the chunks hold every request the extension uploaded, once',
      entries.length === stopped.uploaded && new Set(entries.map((e) => `${e.request.url} ${e.startedDateTime}`)).size === entries.length,
      `${entries.length} entries in the chunks, ${stopped.uploaded} uploaded`,
    );
    t.check(
      "the chunks, in seq order, are the download's entries",
      h.canonical(entries) === h.canonical(har.body?.log?.entries ?? null),
      `${entries.length} entries in the chunks, ${har.body?.log?.entries?.length} in the download`,
    );

    const index = await read(server, capture('&view=index'));
    const rows = index.body?.entries ?? [];
    t.check(
      'and the rows of the streamed index, row n being entry n',
      index.body?.count === entries.length &&
        rows.length === entries.length &&
        rows.every((row, n) => row.n === n && row.url === entries[n].request.url && row.at === entries[n].startedDateTime),
      `index count ${index.body?.count}, ${rows.length} rows, ${entries.length} entries`,
    );

    // The download keeps the last version of each page id, without the
    // recorder's internal fields; the chunks give every version as stored.
    const lastOf = new Map();
    for (const p of pages) lastOf.set(p.id, p);
    const asDownloaded = [...lastOf.values()].map(({ _tabId, _startTs, ...p }) => p);
    t.check(
      "the chunks' pages, the last version of each, are the download's pages",
      pages.length >= BATCHES.length && h.canonical(asDownloaded) === h.canonical(har.body?.log?.pages ?? null),
      `${pages.length} page records in the chunks, ${lastOf.size} pages; ${har.body?.log?.pages?.length} in the download`,
    );

    // What is stored: no blob, no refs, and the chunks in the form the
    // server keeps them, which no read above showed.
    const files = await filesUnder(dataDir);
    const chunkFiles = files.filter((path) => /[\\/]chunks[\\/]\d+\.json$/.test(path));
    const forms = new Set();
    for (const path of chunkFiles) {
      const bytes = await readFile(join(dataDir, path));
      forms.add(bytes[0] === 0x1f && bytes[1] === 0x8b ? 'gzip' : 'plain');
    }
    t.check(
      'the extension stores no blob of bodies under 64 KiB and references none: nothing under blobs/, no refs file',
      !files.some((path) => path.startsWith('blobs') || /[\\/]refs[\\/]/.test(path)),
      files.filter((path) => path.startsWith('blobs') || /refs/.test(path)).join(', ') || `${files.length} files, none of either`,
    );
    t.check(
      `the policy pinned at Start says the server ${blobs ? 'offered' : 'did not offer'} blobs`,
      har.body?.log?._capture?.policy?.server?.blobs === blobs,
      JSON.stringify(har.body?.log?._capture?.policy?.server),
    );
    t.check(
      `the chunks are stored ${gzipped ? 'gzipped' : 'as they are'}, and every read above was the same`,
      chunkFiles.length === seqs.length && forms.size === 1 && forms.has(gzipped ? 'gzip' : 'plain'),
      `${chunkFiles.length} chunk files: ${[...forms].join(', ')}`,
    );

    await server.stop();
  }
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
