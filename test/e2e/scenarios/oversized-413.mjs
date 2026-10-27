// Entries larger than the server accepts.
//
//   node test/e2e/scenarios/oversized-413.mjs
//
// A. The server's own limit (a JSON 413). The reference server runs with
//    NETCAPTURE_MAX_CHUNK_BYTES=200000, and the extension keeps every body up
//    to 10 MB, so only the upload can refuse an entry. A proxy in front
//    answers the handshake with a limit of 20,000,000 bytes, as for a server
//    whose limit went down since, so that the extension sends the first
//    oversized chunk and the server refuses it with a 413 that names its
//    limit, which the extension then measures entries against before it
//    sends them (C is the limit as the handshake gives it). One page loads a
//    600 KB incompressible JSON body, keeps a WebSocket open for about 2 s
//    exchanging 12 frames of about 50 KB, closes it, makes 5 small GETs and a
//    POST, and opens a second large-frame socket that stays open.
//      A1  Push now until the queue is empty: the uploaded count moves on
//          every push, the first oversized chunk is refused with a 413 that
//          names the limit, and the oversized entries go up cut down.
//      A2  Another 600 KB body and small requests, left to the flush alarm
//          (every 30 s): the body is cut before it is sent, with the limit
//          the 413 named, and the alarm alone uploads it, refused nowhere.
//      A3  Stop with the large socket still open: its last segment is filed
//          at Stop, and nothing is left in the queue.
//    A socket is a handshake entry and segments of its frames, each segment
//    filed once its frames reach 256 KB: six frames of 50 KB, more than the
//    server takes. On the server the oversized entries arrive cut
//    (_bodySkipped "too-large-for-server", and each segment with
//    _webSocketMessagesDropped and as many of its leading frames as fit),
//    the requests after them keep their bodies, nothing is there twice.
// B. A plain HTTP proxy in front of a second reference server, refusing any
//    request body over 150,000 bytes (compressed, as sent) with an HTML 413
//    that names no limit. The same page without the open socket: Push now
//    until the queue is empty, each 413 followed by a smaller attempt.
// C. The server's limit as its handshake gives it, 200,000 bytes: the same
//    page without the open socket, and one Push now. The oversized entries
//    are cut before they are sent (_bodySkipped "too-large-for-server", and
//    as many leading frames as fit), and nothing is refused.
//
// Oracles: the ingest requests seen by a CDP session of the test's own on the
// extension's service worker (every status, and every 413's body), the
// proxy's log, the page's log of every frame, and the servers' chunk files.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as h from '../lib/index.mjs';

const LIMIT = 200_000; // server A, uncompressed
const PROXY_LIMIT = 150_000; // the proxy, compressed bytes on the wire
const PROJECT = 'acme-shop';
const BIG = 600_000;
const FRAMES = 6; // frames sent per socket; each is echoed, so 12 per socket
const FRAME = 50_000; // characters per frame, below capture.js's 65,536-byte cut
// The entries of a socket that sends FRAMES frames and gets each echoed: its
// handshake entry; segments of six frames, each filed once its frames reach
// 256 KB; and, once it is closed, the last, then empty.
const SOCKET_ENTRIES = 1 + (2 * FRAMES) / 6 + 1;
const OPEN_SOCKET_ENTRIES = 1 + (2 * FRAMES) / 6;
/** Every entry a socket is, and none twice: a URL with the segment of a live channel's entry. */
const entryKey = (e) => `${e.request.url}#${e._segment ?? ''}`;
const GAP = 400; // ms between frames on the socket that closes
const SMALL = 5;
const SETTINGS = { bodies: 'all', maxBodyBytes: 10_000_000 };

const utf8 = new TextEncoder();
/** Size as the server and fitEntry() measure it: UTF-8 bytes of the JSON. */
const byteSize = (v) => utf8.encode(JSON.stringify(v)).length;
const heavyPage = (token, ws2) =>
  `/heavy-page?token=${token}&ws2=${ws2 ? 1 : 0}&big=${BIG}&frames=${FRAMES}&frame=${FRAME}&gap=${GAP}&small=${SMALL}`;

/**
 * Every ingest POST the extension's worker makes, seen by a CDP session of
 * the test's own on the worker: { at, status, failed, op, seq, urls, ms,
 * reused, body (of a 413) }. settled() waits for the 413 bodies asked for.
 */
async function watchIngest(ext) {
  const rows = [];
  const byId = new Map();
  const bodyReads = [];
  const session = await (await ext.workerTarget()).createCDPSession();
  session.on('Network.requestWillBeSent', (p) => {
    if (p.request.method !== 'POST' || !p.request.url.includes('/api/ingest')) return;
    const row = { at: Date.now(), ts: p.timestamp, status: null, failed: null, op: null, seq: null, urls: null, ms: null };
    const parts = p.request.postDataEntries;
    if (parts?.length && parts.every((e) => typeof e.bytes === 'string')) {
      try {
        const payload = JSON.parse(gunzipSync(Buffer.concat(parts.map((e) => Buffer.from(e.bytes, 'base64')))));
        Object.assign(row, { op: payload.op, seq: payload.seq ?? null, urls: (payload.entries || []).map((e) => e.request?.url) });
      } catch {
        /* body not reported in full */
      }
    }
    rows.push(row);
    byId.set(p.requestId, row);
  });
  session.on('Network.responseReceived', (p) => {
    const row = byId.get(p.requestId);
    if (!row) return;
    row.status = p.response.status;
    row.ms = Math.round((p.timestamp - row.ts) * 1000);
    row.reused = p.response.connectionReused;
  });
  session.on('Network.loadingFailed', (p) => {
    const row = byId.get(p.requestId);
    if (row) row.failed = p.errorText;
  });
  session.on('Network.loadingFinished', (p) => {
    const row = byId.get(p.requestId);
    if (row?.status !== 413) return;
    bodyReads.push(
      session.send('Network.getResponseBody', { requestId: p.requestId }).then(
        (r) => (row.body = r.base64Encoded ? Buffer.from(r.body, 'base64').toString('utf8') : r.body),
        (err) => (row.bodyError = String(err?.message || err)),
      ),
    );
  });
  await session.send('Network.enable', { maxPostDataSize: 64 * 1024 * 1024 });
  return {
    rows,
    /** Every request answered or failed, and every 413 body read. */
    settled: async () => {
      await h.waitFor(() => rows.every((r) => r.status != null || r.failed), { what: 'every ingest request answered' });
      await Promise.all(bodyReads);
    },
    detach: () => session.detach().catch(() => {}),
  };
}

/** Click Push now until the queue is empty, at most `max` times; one row per push. */
async function pushUntilEmpty(t, ext, { max, tag, proxy = null }) {
  const rows = [];
  for (let i = 1; i <= max; i++) {
    const from = proxy?.rows.length ?? 0;
    const st = await ext.pushNow();
    const popup = await ext.waitForPopup((p) => p.uploaded >= st.uploaded, { timeout: 5000, what: 'the popup upload count' }).catch(() => null);
    const posts = proxy ? proxy.rows.slice(from).filter((r) => r.method === 'POST' && r.op === 'chunk') : null;
    rows.push({ push: i, entries: st.entries, uploaded: st.uploaded, pending: st.pending, lastError: st.lastError, popup });
    t.log(
      `${tag} push ${i}: uploaded ${st.uploaded}, pending ${st.pending}, ` +
        `lastError ${JSON.stringify(st.lastError)}${posts ? `; proxy saw ${posts.map((p) => `${p.status} ${p.bytes}B`).join(', ') || 'no chunk'}` : ''}`,
    );
    if (st.pending === 0) break;
  }
  return rows;
}

/** The server's chunk files: [{ seq, entries, pages }]. */
async function serverChunks(dataDir, captureId) {
  const base = join(dataDir, 'captures', PROJECT, captureId);
  const out = [];
  for (const f of (await readdir(join(base, 'chunks'))).filter((x) => x.endsWith('.json')).sort()) {
    out.push({
      seq: Number(f.replace('.json', '')),
      entries: JSON.parse(await readFile(join(base, 'chunks', f), 'utf8')),
      pages: JSON.parse(await readFile(join(base, 'pages', f), 'utf8').catch(() => '[]')),
    });
  }
  return out;
}
const chunkBytes = (captureId, c) => byteSize({ op: 'chunk', captureId, project: PROJECT, seq: c.seq, entries: c.entries, pages: c.pages });

/**
 * A socket's entries, `entries`, its segments cut to fit: in some of them
 * frames dropped, and in each the frames kept the first of those the page
 * exchanged in it, unchanged. Resolves to { segments: [{ entry, frames,
 * dropped, next }] }, `next` the page's frame after those a cut segment kept.
 */
function checkCutSocket(t, name, entries, pageEvents) {
  const segments = (entries ?? []).filter((e) => e._segment > 0).sort((a, b) => a._segment - b._segment);
  let at = 0;
  let same = true;
  const out = [];
  for (const entry of segments) {
    const frames = entry._webSocketMessages || [];
    const dropped = entry._webSocketMessagesDropped ?? 0;
    same &&= frames.every((f, i) => pageEvents[at + i] && f.type === pageEvents[at + i].type && f.data === pageEvents[at + i].data);
    out.push({ entry, frames, dropped, next: dropped ? pageEvents[at + frames.length] : null });
    at += frames.length + dropped;
  }
  const kept = out.reduce((n, s) => n + s.frames.length, 0);
  const dropped = out.reduce((n, s) => n + s.dropped, 0);
  t.check(
    `${name} arrives cut, each segment keeping its first frames unchanged`,
    segments.length > 0 && dropped > 0 && at === pageEvents.length && same,
    segments.length
      ? `${kept} kept + ${dropped} dropped of the ${pageEvents.length} the page exchanged, in ${segments.length} segments ` +
          `(${out.map((s) => `${s.frames.length}+${s.dropped}`).join(', ')}); kept frames identical: ${same}; ` +
          `entries ${out.map((s) => byteSize(s.entry)).join(', ')} bytes`
      : 'missing on the server',
  );
  return { segments: out };
}

/**
 * Each cut segment of `cut` keeps as many frames as the room its chunk left
 * holds: the frames it kept fit, and the next would not.
 */
function checkRoom(t, name, cut, chunks, captureId) {
  const rows = cut.segments
    .filter((s) => s.dropped)
    .map(({ entry, frames, next }) => {
      const carrier = chunks.find((c) => c.entries.some((e) => e.request?.url === entry.request.url && e._segment === entry._segment));
      const room = LIMIT - (carrier ? chunkBytes(captureId, { ...carrier, entries: [] }) : NaN);
      const size = byteSize(entry);
      const nextBytes = next ? byteSize({ type: next.type, time: frames.at(-1)?.time ?? 0, opcode: 1, data: next.data }) + 1 : Infinity;
      return { segment: entry._segment, kept: frames.length, size, room, nextBytes, fits: frames.length > 0 && size <= room && size + nextBytes > room };
    });
  t.check(
    name,
    rows.length > 0 && rows.every((r) => r.fits),
    rows.map((r) => `segment ${r.segment}: ${r.kept} frames, ${r.size} bytes in ${r.room}; the next frame, ${r.nextBytes} bytes, would not fit`).join('; '),
  );
}

await h.scenario('oversized-413', async (t) => {
  const site = await h.startFixtureSite();

  // =========================================================================
  t.section('A');
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server-a'), env: { NETCAPTURE_MAX_CHUNK_BYTES: String(LIMIT) } });
  const caps = await (await fetch(`${ref.url}/api/ingest`)).json();
  t.check('server A advertises its 200,000-byte limit', caps.maxChunkBytes === LIMIT, `maxChunkBytes ${caps.maxChunkBytes}`);

  // The handshake overstates the limit, so that the server's own 413 is what tells the extension.
  const frontA = await h.startIngestProxy({
    target: ref.url,
    refuse: (row) =>
      row.method === 'GET' && row.path === '/api/ingest'
        ? { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...caps, maxChunkBytes: 20_000_000 }) }
        : null,
  });

  const chromeA = await h.launchChrome();
  const extA = chromeA.ext;
  const ingest = await watchIngest(extA);
  await extA.setSettings({ serverBase: frontA.url, ingestSecret: h.SECRET, project: PROJECT, ...SETTINGS });
  const tabA = await h.openPage(chromeA.browser, site.url('/blank'));
  const tabIdA = await extA.tabIdOf(tabA);
  const startedA = await extA.startCapture({ label: 'oversized', project: PROJECT });
  const idA = startedA.state.captureId;
  await extA.waitForAttached([tabIdA]);
  t.check(
    'the capture keeps every body up to 10 MB',
    startedA.state.settings?.bodies === 'all' && startedA.state.settings?.maxBodyBytes === SETTINGS.maxBodyBytes,
    JSON.stringify(startedA.state.settings),
  );

  const tokA = h.token('ov');
  await tabA.goto(site.url(heavyPage(tokA, true)));
  await h.pageDone(tabA, { timeout: 30_000 });
  const pageA = await tabA.evaluate(() => window.__ov);
  t.check(
    'the page loaded the 600 KB body, exchanged 12 large frames over about 2 s, then 12 on a socket left open',
    pageA.big === BIG &&
      pageA.one.length === 2 * FRAMES &&
      pageA.oneClose === 1000 &&
      pageA.oneClosedAt - pageA.oneOpenAt >= (FRAMES - 1) * GAP &&
      pageA.two.length === 2 * FRAMES &&
      pageA.twoClose == null,
    `body ${pageA.big}; socket one ${pageA.one.length} frames over ${pageA.oneClosedAt - pageA.oneOpenAt} ms, close ${pageA.oneClose}; ` +
      `socket two ${pageA.two.length} frames, open`,
  );
  // Recorded: the document, the body, socket one, socket two so far, 5 GETs and the POST.
  const before = await extA.waitForEntries(2 + SOCKET_ENTRIES + OPEN_SOCKET_ENTRIES + SMALL + 1);
  const queued = await extA.queuedEntries();
  const qBig = queued.find((e) => e.url?.includes(`/random?bytes=${BIG}&token=${tokA}`));
  const qOne = queued.filter((e) => e.url?.includes(`token=${tokA}-one`));
  const qOneFrames = qOne.reduce((n, e) => n + (e.frames ?? 0), 0);
  t.check(
    'the oversized entries are kept whole in the queue; the cut happens only at upload',
    qBig?.text >= BIG &&
      qBig.bodySkipped == null &&
      qBig.bytes > LIMIT &&
      qOne.length === SOCKET_ENTRIES &&
      qOneFrames === 2 * FRAMES &&
      qOne.every((e) => !e.dropped) &&
      qOne.some((e) => e.bytes > LIMIT),
    `body entry ${qBig?.bytes} bytes (body ${qBig?.text}), socket one ${qOne.map((e) => `#${e.segment} ${e.bytes} bytes, ${e.frames ?? 0} frames`).join('; ')}`,
  );

  // --- A1: Push now until the queue is empty ------------------------------------
  const a1From = ingest.rows.length;
  const pushes = await pushUntilEmpty(t, extA, { max: 6, tag: 'A1' });
  const a1To = ingest.rows.length;
  const uploads = [before.uploaded, ...pushes.map((r) => r.uploaded)];
  t.check(
    'the uploaded count moves on every Push now, past both oversized entries',
    uploads.every((u, i) => i === 0 || u > uploads[i - 1]) && pushes.at(-1).pending === 0 && pushes.length <= 3,
    `uploaded ${uploads.join(' -> ')} over ${pushes.length} pushes`,
  );
  await ingest.settled();
  const refusedA1 = ingest.rows.slice(a1From, a1To).filter((r) => r.status === 413);
  const namesLimit = (r) => {
    try {
      const body = JSON.parse(r.body);
      return body.maxChunkBytes === LIMIT && /too large/i.test(body.error);
    } catch {
      return false;
    }
  };
  t.check(
    "every 413 names the server's limit, and no error is left once the queue is empty",
    refusedA1.length >= 1 && refusedA1.every(namesLimit) && pushes.at(-1).lastError == null,
    `${refusedA1.length} 413s: ${refusedA1.map((r) => `#${r.seq} ${r.body ?? r.bodyError ?? r.failed}`).join('; ')}; ` +
      `lastError per push ${pushes.map((r) => JSON.stringify(r.lastError)).join(', ')}`,
  );
  t.check('the queue is empty while still recording', (await extA.queuedEntries()).length === 0 && (await extA.status()).recording, 'empty');

  // --- A2: the flush alarm alone ---------------------------------------------------
  const tokA2 = `${tokA}-alarm`;
  const popup = await extA.openPopup();
  const flushesBefore = await popup.evaluate(() => window.__ncMessages.filter((m) => m.type === 'flush').length);
  const a2At = Date.now();
  const a2From = ingest.rows.length;
  await tabA.evaluate(
    async (token, big, n) => {
      await (await fetch(`/random?bytes=${big}&token=${token}`)).text();
      for (let i = 0; i < n; i++) await (await fetch(`/api/items.json?token=${token}-after-${i}`)).json();
    },
    tokA2,
    BIG,
    3,
  );
  await extA.waitForEntries(before.entries + 4);
  const transitions = [];
  // Every 30 s, so up to a minute and a half covers the next tick after a refused one.
  const a2Done = await h
    .waitFor(
      async () => {
        const st = await extA.status();
        const key = `${st.uploaded}/${st.pending}/${st.lastError ? 'error' : ''}`;
        if (transitions.at(-1)?.key !== key) transitions.push({ key, s: ((Date.now() - a2At) / 1000).toFixed(1) });
        return st.pending === 0 && st.uploaded === st.entries ? st : null;
      },
      { timeout: 100_000, interval: 250, what: 'the flush alarm to upload everything' },
    )
    .catch(() => null);
  const flushesAfter = await popup.evaluate(() => window.__ncMessages.filter((m) => m.type === 'flush').length);
  await ingest.settled();
  // The A2 body is cut before it is sent, with the limit the 413 in A1
  // named: the alarm's flush uploads it, and nothing is refused.
  const carriesA2 = (r) => Boolean(r?.urls?.some((u) => u?.includes(`/random?bytes=${BIG}&token=${tokA2}`)));
  const rows = ingest.rows.slice(a2From);
  const carrier = rows.find((r) => r.op === 'chunk' && carriesA2(r));
  t.check(
    'without Push now, the flush alarm uploads the next oversized entry, cut before the send, and nothing is refused',
    a2Done &&
      flushesAfter === flushesBefore &&
      carrier?.status === 200 &&
      rows.every((r) => r.status === 200) &&
      a2Done.lastError == null,
    `${a2Done ? `queue empty after ${((Date.now() - a2At) / 1000).toFixed(1)} s` : 'NOT empty after 100 s'}; ` +
      `Push now clicks ${flushesAfter - flushesBefore}; ` +
      `${rows.map((r) => `${r.op}${r.seq ? ` #${r.seq}` : ''} ${r.status ?? r.failed}${carriesA2(r) ? ' (A2 body)' : ''}`).join(', ')}; ` +
      `states ${transitions.map((x) => `+${x.s}s ${x.key}`).join(' | ')}`,
  );

  // --- A3: Stop with the large socket still open --------------------------------------
  const preStop = await extA.status();
  const stoppedA = await extA.stopCapture();
  const sA = stoppedA.state;
  const qA = await extA.queueCounts();
  t.check(
    'the last segment of the socket open at Stop is filed by Stop',
    sA.entries === preStop.entries + 1,
    `entries ${preStop.entries} before Stop, ${sA.entries} after`,
  );
  t.check(
    'nothing is stuck in the queue after Stop',
    sA.pending === 0 && qA.entries === 0 && qA.pages === 0 && sA.lastError == null && sA.uploaded === sA.entries,
    `pending ${sA.pending}, queue ${JSON.stringify(qA)}, uploaded ${sA.uploaded} of ${sA.entries}, lastError ${JSON.stringify(sA.lastError)}`,
  );

  await ingest.settled();
  const refusedA = ingest.rows.filter((r) => r.status === 413);
  t.check(
    "the server's JSON limit costs one 413, which names it: every oversized entry after it is cut before it is sent",
    refusedA.length === 1 && ingest.rows.every((r) => r.status === 200 || r.status === 413),
    `${ingest.rows.length} requests, ${refusedA.length} refused: ${refusedA.map((r) => `#${r.seq} [${(r.urls || ['?']).map(h.short).join(', ')}]`).join('; ')}`,
  );
  // The server answers keep-alive, and the request after a 413 goes out on
  // the connection the 413 came back on: it must not wait for it to time out.
  const afterRefusal = ingest.rows.map((r, i) => (r.status === 413 ? ingest.rows[i + 1] : null)).filter(Boolean);
  t.check(
    'the upload after each 413 is not held up',
    afterRefusal.length === refusedA.length && afterRefusal.every((r) => r.ms != null && r.ms < 2000),
    afterRefusal.map((r) => `${r.op}#${r.seq} ${r.ms} ms${r.reused ? ' (same connection)' : ''}`).join('; '),
  );
  await ingest.detach();

  const harA = await h.cliGetHar(idA, { url: ref.url });
  const entriesA = harA.log.entries;
  const chunksA = await serverChunks(ref.dataDir, idA);
  const urlsA = entriesA.map(entryKey);
  t.check(
    'the server holds every request once, in chunks within its limit',
    entriesA.length === sA.entries && new Set(urlsA).size === urlsA.length && chunksA.every((c) => chunkBytes(idA, c) <= LIMIT),
    `${entriesA.length} on the server, ${sA.entries} recorded; largest chunk ${Math.max(...chunksA.map((c) => chunkBytes(idA, c)))} bytes`,
  );
  for (const [name, token] of [
    ['A1', tokA],
    ['A2', tokA2],
  ]) {
    const e = entriesA.find((x) => x.request.url.includes(`/random?bytes=${BIG}&token=${token}`));
    const c = e?.response?.content;
    t.check(
      `the ${name} 600 KB response arrives without its body, marked too-large-for-server`,
      e?.response.status === 200 && c._bodySkipped === 'too-large-for-server' && c.text == null && c.size >= BIG && !e._error,
      e ? JSON.stringify({ size: c.size, _bodySkipped: c._bodySkipped, text: c.text != null, entryBytes: byteSize(e) }) : 'missing',
    );
  }
  const oneA = entriesA.filter((e) => e.request.url.includes(`token=${tokA}-one`));
  const cut = checkCutSocket(t, 'socket one (closed while recording)', oneA, pageA.one);
  // As many frames as fit: the room the 413 left holds the kept frames but
  // not the next one.
  checkRoom(t, "socket one keeps as many frames as the server's limit has room for", cut, chunksA, idA);
  checkCutSocket(
    t,
    'socket two (open at Stop)',
    entriesA.filter((e) => e.request.url.includes(`token=${tokA}-two`)),
    pageA.two,
  );
  const small = [...Array(SMALL).keys()].map((i) => `${tokA}-after-${i}`).concat([0, 1, 2].map((i) => `${tokA2}-after-${i}`));
  const smallMissing = small.filter(
    (tok) => !entriesA.find((x) => x.request.url.includes(`/api/items.json?token=${tok}`) && x.response.content.text?.includes(tok)),
  );
  const echoA = entriesA.find((e) => e.request.url.endsWith('/api/echo'));
  t.check(
    'the requests after the oversized entries are uploaded with their bodies',
    smallMissing.length === 0 && echoA?.request.postData?.text?.includes(tokA) && echoA.response.content.text?.includes(tokA),
    `${small.length - smallMissing.length}/${small.length} GETs with their bodies; POST ${echoA ? 'with its body' : 'missing'}`,
  );
  const listA = h.parseList(await h.cli(['list'], { url: ref.url })).find((r) => r.id === idA);
  const indexA = h.parseIndex(await h.cli(['index', idA], { url: ref.url }));
  const bigRows = indexA.filter((r) => r.url.includes(`/random?bytes=${BIG}`));
  t.check(
    'the CLI lists every request, the oversized bodies as (no body)',
    listA?.requests === entriesA.length &&
      harA.log._capture?.status === 'finished' &&
      indexA.length === entriesA.length &&
      bigRows.length === 2 &&
      bigRows.every((r) => !r.hasBody),
    `list ${listA?.requests}, index ${indexA.length}, oversized rows ${bigRows.map((r) => `${r.status} hasBody=${r.hasBody}`).join(', ')}`,
  );
  await chromeA.close();

  // =========================================================================
  t.section('B');
  const backend = await h.startReferenceServer({ dataDir: await h.newDir('server-b') });
  const proxy = await h.startIngestProxy({
    target: backend.url,
    refuse: (row) =>
      row.method === 'POST' && row.bytes > PROXY_LIMIT
        ? {
            status: 413,
            headers: { 'content-type': 'text/html', connection: 'close' },
            body: '<html><head><title>413 Request Entity Too Large</title></head><body><h1>413 Request Entity Too Large</h1></body></html>',
          }
        : null,
  });
  const capsB = await (await fetch(`${proxy.url}/api/ingest`)).json();
  const chromeB = await h.launchChrome();
  const extB = chromeB.ext;
  await extB.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: PROJECT, ...SETTINGS });
  const tabB = await h.openPage(chromeB.browser, site.url('/blank'));
  const tabIdB = await extB.tabIdOf(tabB);
  const idB = (await extB.startCapture({ label: 'oversized-proxy', project: PROJECT })).state.captureId;
  await extB.waitForAttached([tabIdB]);
  const tokB = h.token('px');
  await tabB.goto(site.url(heavyPage(tokB, false)));
  await h.pageDone(tabB, { timeout: 30_000 });
  const pageB = await tabB.evaluate(() => window.__ov);
  t.check(
    'the page loaded the 600 KB body, a 12-frame socket and the small requests',
    pageB.big === BIG && pageB.one.length === 2 * FRAMES && pageB.oneClose === 1000,
    `body ${pageB.big}, socket ${pageB.one.length} frames`,
  );
  const beforeB = await extB.waitForEntries(2 + SOCKET_ENTRIES + SMALL + 1);

  const pushesB = await pushUntilEmpty(t, extB, { max: 12, tag: 'B', proxy });
  const chunkRows = proxy.rows.filter((r) => r.method === 'POST' && r.op === 'chunk');
  const refusedB = chunkRows.filter((r) => r.status === 413);
  const noSmaller = chunkRows.filter((r, i) => r.status === 413 && !(chunkRows[i + 1]?.raw < r.raw));
  t.check(
    'the proxy refused chunks with a plain 413 that names no limit',
    refusedB.length >= 1 && capsB.maxChunkBytes > PROXY_LIMIT * 100,
    `${refusedB.length} of ${chunkRows.length} chunks refused; the server still advertises ${capsB.maxChunkBytes} bytes`,
  );
  t.check(
    'every refused chunk is followed by a smaller attempt',
    refusedB.length >= 1 && noSmaller.length === 0,
    chunkRows
      .map((r, i) => (r.status === 413 ? `${r.raw}->${chunkRows[i + 1]?.raw ?? 'none'}` : null))
      .filter(Boolean)
      .join(', '),
  );
  const upB = [beforeB.uploaded, ...pushesB.map((r) => r.uploaded)];
  t.check(
    'the uploaded count keeps moving until the queue is empty',
    pushesB.at(-1).pending === 0 &&
      upB.every((u, i) => i === 0 || u >= upB[i - 1]) &&
      pushesB.at(-1).uploaded === pushesB.at(-1).entries &&
      chunkRows.filter((r) => r.status === 200).every((r) => r.bytes <= PROXY_LIMIT),
    `uploaded ${upB.join(' -> ')} over ${pushesB.length} pushes`,
  );
  const sB = (await extB.stopCapture()).state;
  const qB = await extB.queueCounts();
  t.check(
    'nothing is stuck in the queue after Stop',
    sB.pending === 0 && qB.entries === 0 && qB.pages === 0 && sB.lastError == null && sB.uploaded === sB.entries,
    `pending ${sB.pending}, uploaded ${sB.uploaded} of ${sB.entries}, lastError ${JSON.stringify(sB.lastError)}`,
  );
  const harB = await h.cliGetHar(idB, { url: backend.url });
  const urlsB = harB.log.entries.map(entryKey);
  t.check(
    'the server behind the proxy holds every request once',
    urlsB.length === sB.entries && new Set(urlsB).size === urlsB.length && harB.log._capture?.status === 'finished',
    `${urlsB.length} on the server, ${sB.entries} recorded`,
  );
  const bigB = harB.log.entries.find((e) => e.request.url.includes(`/random?bytes=${BIG}&token=${tokB}`));
  t.check(
    'the 600 KB response arrives without its body, marked too-large',
    bigB?.response.status === 200 && bigB.response.content._bodySkipped === 'too-large' && bigB.response.content.text == null,
    JSON.stringify(bigB?.response.content ?? null).slice(0, 200),
  );
  checkCutSocket(
    t,
    'the socket (proxy halving)',
    harB.log.entries.filter((e) => e.request.url.includes(`token=${tokB}-one`)),
    pageB.one,
  );
  const smallB = [...Array(SMALL).keys()].map((i) => `${tokB}-after-${i}`);
  const missingB = smallB.filter(
    (tok) => !harB.log.entries.find((x) => x.request.url.includes(`token=${tok}`) && x.response.content.text?.includes(tok)),
  );
  t.check(
    'the requests after the oversized entries are uploaded with their bodies',
    missingB.length === 0,
    `${smallB.length - missingB.length}/${smallB.length}`,
  );
  t.note(`lastError shown after a proxy 413: ${JSON.stringify([...new Set(pushesB.map((r) => r.lastError).filter(Boolean))])}`);
  await chromeB.close();

  // =========================================================================
  t.section('C');
  const refC = await h.startReferenceServer({ dataDir: await h.newDir('server-c'), env: { NETCAPTURE_MAX_CHUNK_BYTES: String(LIMIT) } });
  const chromeC = await h.launchChrome();
  const extC = chromeC.ext;
  const ingestC = await watchIngest(extC);
  await extC.setSettings({ serverBase: refC.url, ingestSecret: h.SECRET, project: PROJECT, ...SETTINGS });
  const tabC = await h.openPage(chromeC.browser, site.url('/blank'));
  const tabIdC = await extC.tabIdOf(tabC);
  const idC = (await extC.startCapture({ label: 'oversized-known', project: PROJECT })).state.captureId;
  await extC.waitForAttached([tabIdC]);
  const tokC = h.token('kn');
  await tabC.goto(site.url(heavyPage(tokC, false)));
  await h.pageDone(tabC, { timeout: 30_000 });
  const pageC = await tabC.evaluate(() => window.__ov);
  t.check(
    'the page loaded the 600 KB body, a 12-frame socket and the small requests',
    pageC.big === BIG && pageC.one.length === 2 * FRAMES && pageC.oneClose === 1000,
    `body ${pageC.big}, socket ${pageC.one.length} frames`,
  );
  await extC.waitForEntries(2 + SOCKET_ENTRIES + SMALL + 1);
  const pushesC = await pushUntilEmpty(t, extC, { max: 3, tag: 'C' });
  await ingestC.settled();
  t.check(
    'one Push now uploads everything, the oversized entries cut before they are sent, and nothing is refused',
    pushesC.length === 1 &&
      pushesC[0].pending === 0 &&
      pushesC[0].lastError == null &&
      ingestC.rows.length > 0 &&
      ingestC.rows.every((r) => r.status === 200),
    `${pushesC.length} pushes; ${ingestC.rows.map((r) => `${r.op}${r.seq ? ` #${r.seq}` : ''} ${r.status ?? r.failed}`).join(', ')}`,
  );
  const sC = (await extC.stopCapture()).state;
  await ingestC.settled();
  await ingestC.detach();
  const harC = await h.cliGetHar(idC, { url: refC.url });
  const entriesC = harC.log.entries;
  const chunksC = await serverChunks(refC.dataDir, idC);
  const urlsC = entriesC.map(entryKey);
  t.check(
    'the server holds every request once, in chunks within its limit, and refused nothing',
    entriesC.length === sC.entries &&
      sC.pending === 0 &&
      new Set(urlsC).size === urlsC.length &&
      chunksC.every((c) => chunkBytes(idC, c) <= LIMIT) &&
      ingestC.rows.every((r) => r.status === 200),
    `${entriesC.length} on the server, ${sC.entries} recorded; largest chunk ${Math.max(...chunksC.map((c) => chunkBytes(idC, c)))} bytes; ` +
      `${ingestC.rows.filter((r) => r.status !== 200).length} requests not answered 200`,
  );
  const bigC = entriesC.find((e) => e.request.url.includes(`/random?bytes=${BIG}&token=${tokC}`));
  t.check(
    'the 600 KB response arrives without its body, marked too-large-for-server',
    bigC?.response.status === 200 &&
      bigC.response.content._bodySkipped === 'too-large-for-server' &&
      bigC.response.content.text == null &&
      bigC.response.content.size >= BIG,
    JSON.stringify(bigC?.response.content ?? null).slice(0, 200),
  );
  const oneC = entriesC.filter((e) => e.request.url.includes(`token=${tokC}-one`));
  const cutC = checkCutSocket(t, 'the socket (cut before the send)', oneC, pageC.one);
  checkRoom(t, "the socket keeps as many frames as the server's limit has room for", cutC, chunksC, idC);
  const smallC = [...Array(SMALL).keys()].map((i) => `${tokC}-after-${i}`);
  const missingC = smallC.filter(
    (tok) => !entriesC.find((x) => x.request.url.includes(`token=${tok}`) && x.response.content.text?.includes(tok)),
  );
  t.check('the requests after the oversized entries are uploaded with their bodies', missingC.length === 0, `${smallC.length - missingC.length}/${smallC.length}`);
  await chromeC.close();
});
