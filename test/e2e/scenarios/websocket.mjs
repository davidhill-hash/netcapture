// WebSocket entries in a real recording: their start, duration and frame
// times.
//
//   node test/e2e/scenarios/websocket.mjs
//
// 1. A page opens a WebSocket to the fixture site's echo endpoint, sends a
//    frame every 400 ms (6 frames, about 2 s), waits for every echo and
//    closes the socket. The socket is a handshake entry and segments of its
//    frames, which cli/lib/normalise.mjs joins into one: it must start at the
//    handshake, have a numeric `time` and timings, and every
//    `_webSocketMessages[].time` must be seconds since the epoch, between
//    startedDateTime and startedDateTime + time. The default-output scenario
//    checks the segments themselves.
// 2. A page opens a WebSocket to a closed port, which fails before any
//    handshake: one entry, of status 0, whose time must be 0, and any error
//    frame's time epoch seconds.
//
// The extension's numbers are checked against independent clocks: a CDP
// session of the test's own on the same tab, which sees Chrome's handshake
// wallTime and timestamp and its frame and close timestamps; the page's
// Date.now(); and the fixture site's log of the upgrade and of each frame.

import { joinChannel } from '../../../cli/lib/normalise.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const LABEL = 'websocket';
const FRAMES = 6;
const GAP_MS = 400;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isEpochSec = (v) => isNum(v) && v > 1.7e9 && v < 2e9;
const iso = (ms) => (isNum(ms) ? new Date(ms).toISOString() : String(ms));

await h.scenario('websocket', async (t) => {
  const closedPort = await h.freePort();
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const tab = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(tab);

  // The oracle: Chrome's own WebSocket events on this tab, on a CDP session
  // of the test's, independent of the extension's chrome.debugger session.
  const oracle = [];
  const cdp = await tab.createCDPSession();
  for (const event of [
    'webSocketCreated',
    'webSocketWillSendHandshakeRequest',
    'webSocketHandshakeResponseReceived',
    'webSocketFrameSent',
    'webSocketFrameReceived',
    'webSocketFrameError',
    'webSocketClosed',
  ]) {
    cdp.on(`Network.${event}`, (params) => oracle.push({ method: event, params }));
  }
  await cdp.send('Network.enable');
  const oracleFor = (urlPart) => {
    const created = oracle.find((o) => o.method === 'webSocketCreated' && o.params.url.includes(urlPart));
    if (!created) return null;
    const events = oracle.filter((o) => o.params.requestId === created.params.requestId);
    return {
      created,
      handshake: events.find((o) => o.method === 'webSocketWillSendHandshakeRequest') ?? null,
      frames: events.filter((o) => ['webSocketFrameSent', 'webSocketFrameReceived', 'webSocketFrameError'].includes(o.method)),
      closed: events.find((o) => o.method === 'webSocketClosed') ?? null,
    };
  };

  const started = await ext.startCapture({ label: LABEL, project: PROJECT });
  const captureId = started.state.captureId;
  await ext.waitForAttached([tabId]);

  // --- 1. a socket that lives about 2 s and closes cleanly --------------------
  const token = h.token('ws');
  const opened = Date.now();
  await tab.goto(site.url(`/ws-timed?token=${token}&frames=${FRAMES}&gap=${GAP_MS}`));
  await h.pageDone(tab, { timeout: 20_000 });
  const pageLog = await tab.evaluate(() => window.__ws);
  t.check(
    'the page exchanged its frames over about 2 s and closed the socket cleanly',
    pageLog.sent.length === FRAMES &&
      pageLog.received.length === FRAMES &&
      pageLog.received.every((r, i) => r.data === `echo:${token}-${i}`) &&
      pageLog.code === 1000 &&
      pageLog.clean === true &&
      pageLog.sent[FRAMES - 1].at - pageLog.sent[0].at >= (FRAMES - 1) * GAP_MS - 20,
    `${pageLog.sent.length} sent, ${pageLog.received.length} echoed, first to last send ${pageLog.sent[FRAMES - 1].at - pageLog.sent[0].at} ms, ` +
      `close ${pageLog.code} clean ${pageLog.clean}, ${pageLog.createdAt - opened} ms from navigation to new WebSocket()`,
  );
  // A socket closed while recording is filed at its close, before Stop.
  await ext.waitForRecorded(`token=${token}`, { server: ref });

  // --- 2. a socket refused before its handshake -------------------------------
  const refusedToken = h.token('refused');
  await tab.goto(site.url(`/ws-refused?token=${refusedToken}&port=${closedPort}`));
  await h.pageDone(tab, { timeout: 20_000 });
  const refusedLog = await tab.evaluate(() => window.__ws);
  t.check(
    'the refused socket failed without opening',
    refusedLog.openAt == null && isNum(refusedLog.errorAt) && refusedLog.code === 1006,
    `onopen ${refusedLog.openAt ?? 'never fired'}, onerror after ${refusedLog.errorAt - refusedLog.createdAt} ms, close code ${refusedLog.code}`,
  );
  await ext.waitForRecorded(`token=${refusedToken}`, { server: ref });

  const stopped = await ext.stopCapture();
  t.check(
    'Stop uploads everything',
    stopped.state.pending === 0 && stopped.state.lastError == null && stopped.state.uploaded === stopped.state.entries,
    `entries ${stopped.state.entries}, uploaded ${stopped.state.uploaded}, pending ${stopped.state.pending}, lastError ${stopped.state.lastError}`,
  );
  await cdp.detach().catch(() => {});

  const har = await h.cliGetHar(captureId, { url: ref.url });
  const sockets = har.log.entries.filter((e) => e._resourceType === 'WebSocket' || e.request.url.startsWith('ws://'));

  // ===== 1. the timed socket ===================================================
  t.section('timed');
  const timedHits = sockets.filter((e) => e.request.url.includes(`token=${token}`)).sort((a, b) => a._segment - b._segment);
  // Its handshake entry and segments, read as one, as every reader reads them.
  const timed = joinChannel(timedHits);
  const o = oracleFor(`token=${token}`);
  t.check(
    'a handshake entry and its segments, each of status 101, joined into one WebSocket entry',
    timedHits.length >= 2 &&
      timedHits.every((e, i) => e._segment === i && e._resourceType === 'WebSocket' && e.response.status === 101 && e._requestId === timedHits[0]._requestId) &&
      timed?._segments === timedHits.length &&
      timed._segmentsMissing === undefined,
    `${timedHits.length} entries (segments ${timedHits.map((e) => e._segment).join(', ')}); _resourceType ${timed?._resourceType}, status ${timed?.response?.status}`,
  );
  if (!timed || !o?.handshake || !o?.closed)
    throw new Error(`cannot go on: entry ${Boolean(timed)}, oracle handshake ${Boolean(o?.handshake)}, close ${Boolean(o?.closed)}`);

  const startedMs = Date.parse(timed.startedDateTime);
  const handshakeMs = o.handshake.params.wallTime * 1000;
  const upgrade = site.requests.find((r) => r.upgrade && r.path.includes(`token=${token}`));
  // ISO strings carry whole milliseconds (truncated), and Chrome stamps the
  // handshake per DevTools session, microseconds apart: for the same
  // handshake the oracle's wall time is 0 to 1 ms after startedDateTime.
  t.check(
    'startedDateTime is the handshake time',
    handshakeMs - startedMs >= -0.05 && handshakeMs - startedMs < 1.05,
    `startedDateTime ${timed.startedDateTime}, CDP handshake wallTime ${iso(handshakeMs)} (${(startedMs - handshakeMs).toFixed(3)} ms apart)`,
  );
  t.check(
    "startedDateTime is close to the page's and the server's clocks",
    startedMs >= pageLog.createdAt - 50 && startedMs <= pageLog.openAt + 50 && Math.abs(startedMs - upgrade.at) <= 250,
    `new WebSocket() ${startedMs - pageLog.createdAt} ms before it, onopen ${pageLog.openAt - startedMs} ms after, ` +
      `the server saw the upgrade ${upgrade?.at - startedMs} ms after`,
  );

  const expectTime = (o.closed.params.timestamp - o.handshake.params.timestamp) * 1000;
  const pageSpan = pageLog.closedAt - pageLog.createdAt;
  t.check(
    'time is a number, the handshake its wait and the frames after it its receive',
    isNum(timed.time) && timed.time > 0 && timed.timings?.wait === timedHits[0].time && Math.abs(timed.timings.wait + timed.timings.receive - timed.time) < 1e-6,
    `time ${JSON.stringify(timed.time)}, timings.wait ${JSON.stringify(timed.timings?.wait)}, timings.receive ${JSON.stringify(timed.timings?.receive)}`,
  );
  t.check(
    'every timings field is a number (HAR 1.2)',
    timed.timings && ['blocked', 'dns', 'connect', 'send', 'wait', 'receive', 'ssl'].every((k) => isNum(timed.timings[k])),
    JSON.stringify(timed.timings),
  );
  // Each segment's startedDateTime carries whole milliseconds, so the time
  // joined from them can be up to 1 ms off.
  t.check(
    'time is the handshake-to-close duration',
    Math.abs(timed.time - expectTime) < 1.5 && timed.time >= (FRAMES - 1) * GAP_MS && Math.abs(timed.time - pageSpan) <= 250,
    `time ${timed.time.toFixed(3)} ms, CDP handshake to close ${expectTime.toFixed(3)} ms, page new WebSocket() to onclose ${pageSpan} ms`,
  );

  const frames = timed._webSocketMessages || [];
  const sends = frames.filter((f) => f.type === 'send');
  const receives = frames.filter((f) => f.type === 'receive');
  t.check(
    'every frame is recorded, in both directions',
    sends.length === FRAMES &&
      receives.length === FRAMES &&
      sends.every((f, i) => f.data === `${token}-${i}`) &&
      receives.every((f, i) => f.data === `echo:${token}-${i}`) &&
      !timed._webSocketMessagesDropped,
    `${frames.length} frames: ${sends.length} sent, ${receives.length} received, dropped ${timed._webSocketMessagesDropped ?? 0}`,
  );
  t.check(
    'every frame time is seconds since the epoch',
    frames.length > 0 && frames.every((f) => isEpochSec(f.time)),
    frames.map((f) => f.time).join(', '),
  );

  const startSec = startedMs / 1000;
  const endSec = startSec + timed.time / 1000;
  // startedDateTime is truncated to the millisecond, so the window computed
  // from it can sit up to 1 ms early.
  const SLACK = 0.0011;
  const outside = frames.filter((f) => !(f.time >= startSec - SLACK && f.time <= endSec + SLACK));
  t.check(
    'every frame time lies between startedDateTime and its end',
    frames.length > 0 && outside.length === 0,
    `window ${startSec.toFixed(4)}..${endSec.toFixed(4)} s; outside: ${outside.length ? JSON.stringify(outside.map((f) => [f.type, f.time])) : 'none'}`,
  );
  const ordered = frames.every((f, i) => i === 0 || f.time >= frames[i - 1].time);
  const spread = sends.length ? sends.at(-1).time - sends[0].time : NaN;
  t.check(
    'frames are in order and keep their spacing',
    ordered && spread >= ((FRAMES - 1) * GAP_MS - 20) / 1000 && spread <= ((FRAMES - 1) * GAP_MS + 500) / 1000,
    `ordered ${ordered}, first to last send ${(spread * 1000).toFixed(1)} ms (page: ${pageLog.sent.at(-1).at - pageLog.sent[0].at} ms)`,
  );

  // Each frame is Chrome's monotonic timestamp moved onto the handshake's
  // wall time. Chrome stamps some events per DevTools session, so the
  // extension's session and this one differ by microseconds.
  const oFrames = o.frames.map((f) => ({
    type: f.method === 'webSocketFrameSent' ? 'send' : f.method === 'webSocketFrameReceived' ? 'receive' : 'error',
    time: o.handshake.params.wallTime + (f.params.timestamp - o.handshake.params.timestamp),
  }));
  const FRAME_TOLERANCE = 0.0005;
  const diffs = frames.map((f, i) => (oFrames[i]?.type === f.type ? Math.abs(oFrames[i].time - f.time) : Infinity));
  const mismatches = diffs.filter((d) => !(d <= FRAME_TOLERANCE)).length;
  t.check(
    "frame times are Chrome's frame timestamps on the handshake's wall time",
    frames.length === oFrames.length && mismatches === 0,
    `${frames.length} HAR frames, ${oFrames.length} CDP frames; largest difference ${(Math.max(...diffs) * 1e6).toFixed(1)} µs; ${mismatches} mismatches`,
  );

  // The fixture site's clock: a sent frame leaves Chrome just before the
  // site reads it, and an echo is sent by the site just before Chrome gets it.
  const socketLog = site.sockets.find((s) => s.path.includes(`token=${token}`));
  const deltas = [];
  for (let i = 0; i < FRAMES; i++) {
    const arrived = socketLog?.frames.find((f) => f.dir === 'in' && f.data === `${token}-${i}`);
    const echoed = socketLog?.frames.find((f) => f.dir === 'out' && f.data === `echo:${token}-${i}`);
    if (sends[i] && receives[i] && arrived && echoed)
      deltas.push({ sendLead: arrived.at - sends[i].time * 1000, echoLag: receives[i].time * 1000 - echoed.at });
  }
  const worst = Math.max(...deltas.flatMap((d) => [Math.abs(d.sendLead), Math.abs(d.echoLag)]));
  t.check(
    "frame times agree with the fixture site's clock",
    deltas.length === FRAMES && worst <= 100,
    `per frame, site arrival minus HAR send / HAR receive minus site echo, ` +
      `ms: ${deltas.map((d) => `${d.sendLead.toFixed(1)}/${d.echoLag.toFixed(1)}`).join(' ')}`,
  );

  // ===== 2. the refused socket ==================================================
  t.section('refused');
  const refusedHits = sockets.filter((e) => e.request.url.includes(`token=${refusedToken}`));
  const refused = refusedHits[0];
  const ro = oracleFor(`token=${refusedToken}`);
  t.check(
    'exactly one WebSocket entry, of status 0 with the error Chrome gave, and Chrome sent no handshake for it',
    refusedHits.length === 1 &&
      refused._resourceType === 'WebSocket' &&
      refused._segment === 0 &&
      refused.response.status === 0 &&
      typeof refused._error === 'string' &&
      ro?.handshake == null &&
      ro?.closed != null,
    `${refusedHits.length} entries, status ${refused?.response.status}, _error ${refused?._error}; CDP events ${
      ro
        ? [ro.created, ro.handshake, ...ro.frames, ro.closed]
            .filter(Boolean)
            .map((e) => e.method)
            .join(' > ')
        : 'none'
    }`,
  );
  if (refused) {
    t.check(
      'time is 0, a number',
      refused.time === 0 && refused.timings?.receive === 0,
      `time ${JSON.stringify(refused.time)}, timings.receive ${JSON.stringify(refused.timings?.receive)}`,
    );
    const refusedStart = Date.parse(refused.startedDateTime);
    t.check(
      "startedDateTime is close to the page's clock",
      refusedStart >= refusedLog.createdAt - 50 && refusedStart <= refusedLog.closedAt + 1000,
      `startedDateTime ${refused.startedDateTime}, ${refusedStart - refusedLog.createdAt} ms after new WebSocket()`,
    );
    const rFrames = refused._webSocketMessages || [];
    const errors = rFrames.filter((f) => f.type === 'error');
    const lo = (refusedLog.createdAt - 1000) / 1000;
    const hi = (refusedLog.closedAt + 5000) / 1000;
    t.check(
      'every error frame time is seconds since the epoch, near the failure',
      rFrames.length === errors.length && errors.every((f) => isEpochSec(f.time) && f.time >= lo && f.time <= hi),
      `${errors.length} error frame(s): ${errors.map((f) => `${iso(f.time * 1000)} "${f.data}"`).join('; ') || 'none'}; ` +
        `other frames ${rFrames.length - errors.length}`,
    );
  }

  // ===== the CLI's view agrees ===================================================
  // index prints entries as they are stored: a row for the handshake entry
  // and for each segment. entry prints any of them as the whole socket, as
  // the shared normaliser joins it.
  t.section('cli');
  const index = h.parseIndex(await h.cli(['index', captureId], { url: ref.url }));
  const timedRows = index.filter((r) => r.url.startsWith('ws://') && r.url.includes(`token=${token}`));
  const refusedRow = index.find((r) => r.url.startsWith('ws://') && r.url.includes(`token=${refusedToken}`));
  const shakeCli = timedRows[0] ? JSON.parse(await h.cli(['entry', captureId, String(timedRows[0].n)], { url: ref.url })) : null;
  const lastCli = timedRows.at(-1) ? JSON.parse(await h.cli(['entry', captureId, String(timedRows.at(-1).n)], { url: ref.url })) : null;
  t.check(
    'index shows each of its entries with the same times, and entry any of them as the whole socket',
    timedRows.length === timedHits.length &&
      timedRows.every((r, i) => r.status === '101' && r.ms === Math.round(timedHits[i].time)) &&
      refusedRow?.status === '0' &&
      refusedRow.ms === 0 &&
      h.canonical(shakeCli) === h.canonical(timed) &&
      h.canonical(lastCli) === h.canonical(timed),
    `index: timed ${timedRows.map((r) => `${r.status} ${r.ms}ms`).join(', ')}, refused ${refusedRow?.status} ${refusedRow?.ms}ms; ` +
      `entry: the handshake's row ${shakeCli?._segments} entries joined, the last segment's ${lastCli?._segments}, of ${timedHits.length}`,
  );
});
