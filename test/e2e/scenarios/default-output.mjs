// What a capture records by default, Network only, in a real recording: the
// pages of tabs open at Start and their documents' titles, bodies of every
// type of text, a revalidated 304, and live channels as they happen.
//
//   node test/e2e/scenarios/default-output.mjs
//
// 1. Two tabs are open before Start, one on a page with a title of its own
//    and one on a page whose title is empty. Each gets a page of the capture
//    at once, marked _baseline, titled with its document's title, or its
//    URL, and the first tab's request before it navigates is filed under its
//    page. The pages it then loads are titled with their documents' titles,
//    one that carries a one-time code as a query string does masked as a URL
//    is; an untitled one whose URL carries the code and an escaped space,
//    which Chrome titles with its URL as it shows URLs (no http://, the
//    space decoded), is titled with its URL, masked.
// 2. The tab fetches a JSON body served as application/x-javascript,
//    application/ecmascript, application/problem+json,
//    application/manifest+json, application/x-ndjson, application/atom+xml
//    and application/vnd.example+xml, and one with no Content-Type at all,
//    each kept as text under Text only, also those Chrome hands over as
//    base64 (no type, and NDJSON). Chrome reports the vendor +xml type as it
//    is, and application/atom+xml, a feed, as text/plain, which a recorder
//    took for text before; and a stylesheet twice, the second time revalidated
//    with a 304, which keeps the body Chrome hands over and reads, through
//    cli/lib/normalise.mjs, as a 200.
// 3. A page keeps a WebSocket open that the site pushes 24 messages over,
//    500 ms apart, sends a text frame and a binary frame of 100,000 bytes on
//    it, which the site echoes, and reads an EventSource whose stream it
//    closes after its third event. The socket's handshake entry carries the
//    headers Chrome sent and got; its frames go out in segments while it is
//    open (the large frames fill the first, the pushes a second filed by its
//    10 s timer), each frame at a wall-clock time within its segment, the
//    large ones clipped to 65,536 bytes and marked _truncated, the binary
//    one still base64 of whole bytes; the page then closes it, and its last
//    segment ends at the close. The stream's request is its handshake entry,
//    with its headers and no body, and its three messages follow in
//    segments, the last ending with the page's close. Joined by the shared
//    normaliser, each channel is one entry with every frame or message.
//
// Oracles: the fixture site's log of each request (the handshake's headers)
// and of each frame, and the page's clock for each step.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { joinChannel, normaliseEntry } from '../../../cli/lib/normalise.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const LABEL = 'default-output';
const PUSH = 24;
const INTERVAL = 500;
const FRAME = 100_000;
const FRAME_BYTES = 65_536;
const SSE = 6;
const SSE_INTERVAL = 300;
const SSE_CLOSE = 3;
/** A one-time code a page's URL and title carry. */
const CODE = '482913';
/** The types /typed serves, by its `as` (test/site/server.mjs). */
const TYPED = ['x-javascript', 'ecmascript', 'problem-json', 'manifest-json', 'ndjson', 'atom-xml', 'vnd-xml', 'none'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isEpochSec = (v) => isNum(v) && v > 1.7e9 && v < 2e9;
const header = (list, name) => (list ?? []).find((x) => x.name.toLowerCase() === name)?.value;
const span = (e) => ({ start: Date.parse(e.startedDateTime), end: Date.parse(e.startedDateTime) + e.time });
const utf8 = (text) => Buffer.byteLength(text, 'utf8');

await h.scenario(LABEL, async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });

  const token = h.token('out');
  const untitledUrl = site.url(`/titled?token=${token}-u&untitled=1`);
  const other = await h.openPage(browser, untitledUrl);
  // Opened last: the tab Start takes as the active one.
  const tab = await h.openPage(browser, site.url(`/titled?token=${token}`));
  const [tabId, otherId] = [await ext.tabIdOf(tab), await ext.tabIdOf(other)];

  const started = await ext.startCapture({ label: LABEL, project: PROJECT });
  const captureId = started.state.captureId;
  await ext.waitForAttached([tabId, otherId]);

  // --- 1. the page of a tab open at Start ---------------------------------------
  await tab.evaluate((u) => fetch(u).then((r) => r.text()), `/json?bytes=200&token=${token}-baseline`);
  await ext.waitForRecorded(`token=${token}-baseline`, { server: ref });

  // A page whose title carries a one-time code, as a query string does.
  await tab.goto(site.url(`/titled?token=${token}-v&otp=${CODE}`));
  // An untitled page whose URL carries it, and a space.
  await tab.goto(site.url(`/titled?token=${token}-w&untitled=1&otp=${CODE}&note=a%20b`));
  const shownTitle = await tab.evaluate(() => [document.title, location.href]);
  // The title Chrome gives it, as the extension reads it.
  const tabTitle = await ext.evaluate((id) => chrome.tabs.get(id).then((x) => x.title), tabId);

  // --- 2. bodies of types of text, and a revalidated 304 ---------------------------
  await tab.goto(site.url(`/typed-page?token=${token}`));
  await h.pageDone(tab);

  // --- 3. live channels -------------------------------------------------------------
  await tab.goto(
    site.url(`/live-page?token=${token}&push=${PUSH}&interval=${INTERVAL}&frame=${FRAME}&sse=${SSE}&sseInterval=${SSE_INTERVAL}&sseClose=${SSE_CLOSE}`),
  );
  const live = () => tab.evaluate(() => window.__live);
  // Every push and both echoes, about 12 s, and the event stream closed.
  const exchanged = await h.waitFor(
    async () => {
      const log = await live();
      return log?.sseClosedAt && log.received.length >= PUSH + 2 ? log : null;
    },
    { timeout: 40_000, interval: 250, what: 'the pushes, the echoes and the event stream' },
  );

  // The socket's segments, as they are filed while it is open: in the queue,
  // or already uploaded.
  const wsPart = `/ws?token=${token}&push=`;
  const segmentsNow = async () => {
    const queued = (await ext.queuedEntries()).filter((e) => e.type === 'WebSocket' && e.url?.includes(wsPart)).map((e) => e.segment);
    const har = await h.cliGetHar(captureId, { url: ref.url }).catch(() => null);
    const uploaded = (har?.log.entries ?? []).filter((e) => e._resourceType === 'WebSocket' && e.request.url.includes(wsPart)).map((e) => e._segment);
    return [...new Set([...queued, ...uploaded])].sort((a, b) => a - b);
  };
  // The second segment is filed by its timer, 10 s after its first push.
  const whileOpen = await h
    .waitFor(async () => {
      const seen = await segmentsNow();
      return seen.includes(2) ? seen : null;
    }, { timeout: 20_000, interval: 500, what: 'a segment filed by its timer while the socket is open' })
    .catch(() => segmentsNow());
  const openAtCheck = !(await live()).closedAt;

  await tab.evaluate(() => window.closeLive());
  const closed = await h.waitFor(async () => {
    const log = await live();
    return log?.closedAt ? log : null;
  }, { what: 'the socket closed by the page' });

  const stopped = await ext.stopCapture();
  t.check(
    'Stop uploads everything',
    stopped.state.pending === 0 && stopped.state.lastError == null && stopped.state.uploaded === stopped.state.entries,
    `entries ${stopped.state.entries}, uploaded ${stopped.state.uploaded}, pending ${stopped.state.pending}, lastError ${stopped.state.lastError}`,
  );
  const har = await h.cliGetHar(captureId, { url: ref.url });
  const { entries, pages } = har.log;
  const mine = (part) => entries.filter((e) => e.request.url.includes(part));

  // ===== 1. pages ======================================================================
  t.section('pages');
  // Pages are uploaded without the tab they were of.
  const baselines = pages.filter((p) => p._baseline);
  const baseline = baselines.find((p) => p.title === `Titled ${token}`);
  const otherBaseline = baselines.find((p) => p.title === untitledUrl);
  const [fetched] = mine(`token=${token}-baseline`);
  t.check(
    'a tab open at Start gets a page at once, marked _baseline, titled with its document',
    baseline && /^page_\w+_\d+$/.test(baseline.id) && baseline.pageTimings.onContentLoad === -1,
    JSON.stringify(baselines),
  );
  t.check(
    'and its request before it navigates is filed under that page, which starts before it',
    fetched && fetched.pageref === baseline?.id && Date.parse(baseline.startedDateTime) <= Date.parse(fetched.startedDateTime),
    `request on ${fetched?.pageref} at ${fetched?.startedDateTime}; page ${baseline?.id} from ${baseline?.startedDateTime}`,
  );
  t.check('a tab open at Start on a page with no title has its page titled with its URL', Boolean(otherBaseline), JSON.stringify(baselines.map((p) => p.title)));
  t.check(
    'one baseline page for each tab open at Start, and no other',
    baselines.length === 2 && new Set(baselines.map((p) => p.id)).size === 2,
    baselines.map((p) => `${p.id}: ${p.title}`).join('; '),
  );
  const docOf = (path) => entries.find((e) => e._resourceType === 'Document' && e.request.url.includes(path));
  const pageOf = (entry) => pages.find((p) => p.id === entry?.pageref);
  const typedPage = pageOf(docOf(`/typed-page?token=${token}`));
  const livePage = pageOf(docOf(`/live-page?token=${token}`));
  t.check(
    "the pages it loads after are titled with their documents' titles, as the tab showed them at DOMContentLoaded",
    ['loading', 'done'].includes(typedPage?.title) && livePage?.title === `Live ${token}` && !typedPage._baseline && !livePage._baseline,
    `typed-page "${typedPage?.title}", live-page "${livePage?.title}"`,
  );
  const codedDoc = docOf(`/titled?token=${token}-v&otp=`);
  const coded = pageOf(codedDoc);
  // The document's response body, which is not masked, holds the code as
  // the page wrote it.
  t.check(
    'a title is masked as a URL is, the code in its query string',
    coded?.title === `Verify ${token}-v ?otp=%5Bmasked%3Aone-time-code%5D` &&
      codedDoc.request.url.endsWith('&otp=%5Bmasked%3Aone-time-code%5D') &&
      !JSON.stringify(pages).includes(CODE),
    `"${coded?.title}", URL ${codedDoc?.request.url}; the code ${JSON.stringify(pages).includes(CODE) ? 'is' : 'is not'} in the pages`,
  );
  const untitledDoc = docOf(`/titled?token=${token}-w&untitled=1`);
  const untitledPage = pageOf(untitledDoc);
  t.note(`Chrome's title for the untitled page at ${shownTitle[1]}: ${JSON.stringify(tabTitle)}`);
  t.check(
    'an untitled page whose URL carries the code is titled with its URL, masked, and not with the title Chrome made of it',
    untitledPage?.title === untitledDoc.request.url &&
      untitledDoc.request.url.includes('otp=%5Bmasked%3Aone-time-code%5D&note=a%20b') &&
      shownTitle[0] === '' &&
      tabTitle === shownTitle[1].replace(/^http:\/\//, '').replace('%20', ' '),
    `"${untitledPage?.title}", URL ${untitledDoc?.request.url}; Chrome titled it ${JSON.stringify(tabTitle)}`,
  );
  t.check(
    'and each with its timings',
    [coded, untitledPage, typedPage, livePage].every((p) => p && p.pageTimings.onContentLoad >= 0 && p.pageTimings.onLoad >= 0),
    JSON.stringify([coded?.pageTimings, untitledPage?.pageTimings, typedPage?.pageTimings, livePage?.pageTimings]),
  );

  // ===== 2. bodies ======================================================================
  t.section('bodies');
  const typed = TYPED.map((as) => ({ as, entry: mine(`/typed?as=${as}&token=${token}`)[0] }));
  t.check(
    'under Text only, a body of each type of text is kept as text, and one of no type at all',
    typed.every(({ as, entry }) => entry?.response.content.text === JSON.stringify({ as, token }) && !entry.response.content._bodySkipped && !entry.response.content.encoding),
    typed.map(({ as, entry }) => `${as}: ${entry?.response.content.mimeType || '(no type)'} ${entry?.response.content.text ? 'kept' : entry?.response.content._bodySkipped ?? 'missing'}`).join('; '),
  );
  const typeOf = (as) => typed.find((x) => x.as === as)?.entry?.response.content.mimeType;
  // What keeps a +xml body under Text only is its suffix, not a type of
  // text Chrome put in its place: it reports a feed's type as text/plain.
  t.check(
    'Chrome reports a vendor +xml type as it is, which is kept for its suffix',
    typeOf('vnd-xml') === 'application/vnd.example+xml',
    `application/vnd.example+xml is reported as "${typeOf('vnd-xml')}"`,
  );
  t.note(`Chrome's mimeType for application/atom+xml: "${typeOf('atom-xml')}"`);
  t.note(`the mimeType recorded for a response with no Content-Type, for the empty one Chrome reports: "${typeOf('none')}"`);
  const [fresh, revalidated] = mine(`/etag-asset?token=${token}`);
  const css = `/* ${token} */ body { color: teal; }`;
  // Chrome reports the revalidation as the 200 it serves from its cache, and
  // the 304 the server sent in the response's ExtraInfo.
  t.check(
    'a stylesheet revalidated with a 304 is the 304 the server sent, with the body Chrome hands over, its mimeType, and no Content-Type',
    fresh?.response.status === 200 &&
      revalidated?.response.status === 304 &&
      revalidated.response.content.text === css &&
      revalidated.response.content.mimeType === 'text/css' &&
      header(revalidated.response.headers, 'content-type') === undefined,
    `${fresh?.response.status} then ${revalidated?.response.status} "${revalidated?.response.content.text}" (${revalidated?.response.content.mimeType}), ` +
      `Content-Type ${header(revalidated?.response.headers, 'content-type')}`,
  );
  const read = revalidated && normaliseEntry(revalidated);
  t.check(
    'which the shared normaliser reads as a 200, with a Content-Type from its mimeType',
    read?.response.status === 200 && read._revalidated === true && header(read.response.headers, 'content-type') === 'text/css; charset=utf-8' && read.response.content.text === css,
    `${read?.response.status} _revalidated ${read?._revalidated}, Content-Type ${header(read?.response.headers, 'content-type')}`,
  );

  // ===== 3. the WebSocket ================================================================
  t.section('websocket');
  const socket = mine(wsPart).filter((e) => e._resourceType === 'WebSocket').sort((a, b) => a._segment - b._segment);
  const [shake, ...segments] = socket;
  t.check(
    'a handshake entry and segments numbered from 1, each once',
    socket.length >= 3 && socket.every((e, i) => e._segment === i) && socket.every((e) => e._requestId === shake._requestId && e._tabId === tabId),
    socket.map((e) => `${e._segment}:${e._requestId}`).join(' '),
  );
  if (!shake || !segments.length) throw new Error('cannot go on without the socket');
  const upgrade = site.requests.find((r) => r.upgrade && r.path.includes(wsPart));
  const key = upgrade?.headers['sec-websocket-key'];
  const accept = key && createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  t.check(
    'the handshake entry has the request headers Chrome sent, as the site got them',
    shake.response.status === 101 &&
      header(shake.request.headers, 'sec-websocket-key') === key &&
      /websocket/i.test(header(shake.request.headers, 'upgrade') ?? '') &&
      header(shake.request.headers, 'sec-websocket-version') === '13' &&
      header(shake.request.headers, 'origin') === site.origin('blog'),
    `status ${shake.response.status}; request headers ${shake.request.headers.map((x) => x.name).join(', ')}`,
  );
  t.check(
    'and the response headers it got, the accept key among them',
    header(shake.response.headers, 'sec-websocket-accept') === accept && /websocket/i.test(header(shake.response.headers, 'upgrade') ?? '') && shake.response.statusText,
    `response headers ${shake.response.headers.map((x) => `${x.name}: ${x.value}`).join('; ')}`,
  );
  t.check(
    'it starts at the handshake, carries no frames, and lasts the handshake',
    Math.abs(Date.parse(shake.startedDateTime) - upgrade.at) <= 250 && !shake._webSocketMessages && shake.time >= 0 && shake.time < 5000,
    `startedDateTime ${shake.startedDateTime}, the site saw the upgrade ${upgrade.at - Date.parse(shake.startedDateTime)} ms after; time ${shake.time}`,
  );
  t.check(
    'segments repeat the URL, method and status, with no headers',
    segments.every((e) => e.request.url === shake.request.url && e.request.method === 'GET' && e.response.status === 101 && !e.request.headers.length && !e.response.headers.length),
    segments.map((e) => `${e._segment}: ${e.response.status} ${e.request.headers.length}/${e.response.headers.length} headers`).join('; '),
  );
  t.check(
    'each segment starts where the one before ended, the first where the handshake did',
    socket.slice(1).every((e, i) => Math.abs(Date.parse(e.startedDateTime) - span(socket[i]).end) <= 1),
    socket.map((e) => `${e._segment}: ${e.startedDateTime} +${e.time.toFixed(1)}ms`).join('; '),
  );
  const outside = segments.flatMap((e) =>
    (e._webSocketMessages ?? []).filter((m) => !(isEpochSec(m.time) && m.time * 1000 >= span(e).start - 1.1 && m.time * 1000 <= span(e).end + 1.1)).map((m) => [e._segment, m.type, m.time]),
  );
  t.check('every frame is at a wall-clock time within its segment', outside.length === 0, outside.length ? JSON.stringify(outside.slice(0, 5)) : 'all within');
  t.check(
    'segments were filed while the socket was open: one filled by the large frames, then one by its timer',
    openAtCheck && whileOpen.includes(1) && whileOpen.includes(2),
    `segments seen before the page closed the socket: ${whileOpen.join(', ') || 'none'}`,
  );
  const second = segments[1]?._webSocketMessages ?? [];
  t.check(
    'the one filed by its timer holds the frames of less than 10 s',
    second.length > 0 && second.at(-1).time - second[0].time < 10,
    `${second.length} frames over ${second.length ? (second.at(-1).time - second[0].time).toFixed(3) : '?'} s`,
  );
  const last = segments.at(-1);
  t.check(
    'the last segment ends when the page closed the socket',
    Math.abs(span(last).end - closed.closedAt) <= 250,
    `ends ${new Date(span(last).end).toISOString()}, the page saw the close ${closed.closedAt - span(last).end} ms after`,
  );

  const joined = joinChannel(socket);
  const frames = joined?._webSocketMessages ?? [];
  const sends = frames.filter((m) => m.type === 'send');
  const receives = frames.filter((m) => m.type === 'receive');
  const pushes = receives.filter((m) => m.opcode === 1 && m.data.startsWith('{')).map((m) => JSON.parse(m.data).seq);
  t.check(
    'joined by the shared normaliser, it is one entry with every frame, in order',
    joined?._segments === socket.length &&
      joined._segmentsMissing === undefined &&
      sends.length === 2 &&
      receives.length === PUSH + 2 &&
      pushes.join() === Array.from({ length: PUSH }, (_, i) => i).join() &&
      frames.every((m, i) => i === 0 || m.time >= frames[i - 1].time),
    `${joined?._segments} entries joined; ${sends.length} sent, ${receives.length} received; pushes ${pushes.join(',')}`,
  );
  t.check(
    'which lasts from the handshake to the close',
    joined && Math.abs(Date.parse(joined.startedDateTime) + joined.time - closed.closedAt) <= 250 && joined.startedDateTime === shake.startedDateTime,
    `time ${joined?.time.toFixed(1)} ms; the page saw the close ${closed.closedAt - (Date.parse(joined?.startedDateTime) + joined?.time)} ms after its end`,
  );

  const sentText = sends.find((m) => m.opcode === 1);
  const sentBinary = sends.find((m) => m.opcode === 2);
  const echoText = receives.find((m) => m.opcode === 1 && m.data.startsWith('echo:'));
  const echoBinary = receives.find((m) => m.opcode === 2);
  const textLength = token.length + 1 + FRAME;
  t.check(
    'a text frame over 65,536 bytes is clipped to them, marked _truncated with its length, and nothing appended',
    sentText?._truncated === true &&
      sentText._bytes === textLength &&
      utf8(sentText.data) === FRAME_BYTES &&
      sentText.data === `${token}-${'x'.repeat(FRAME_BYTES - token.length - 1)}` &&
      echoText?._truncated === true &&
      echoText._bytes === textLength + 5 &&
      utf8(echoText.data) === FRAME_BYTES,
    `sent ${utf8(sentText?.data ?? '')} bytes of ${sentText?._bytes} (_truncated ${sentText?._truncated}); echo ${utf8(echoText?.data ?? '')} of ${echoText?._bytes}`,
  );
  const decoded = sentBinary ? Buffer.from(sentBinary.data, 'base64') : Buffer.alloc(0);
  const expected = Buffer.from(Array.from({ length: decoded.length }, (_, i) => i % 251));
  t.check(
    'a binary frame over 65,536 bytes is clipped at whole bytes, so that its base64 still decodes to what was sent',
    sentBinary?._truncated === true &&
      sentBinary._bytes === FRAME &&
      decoded.length === Math.floor(FRAME_BYTES / 3) * 3 &&
      decoded.toString('base64') === sentBinary.data &&
      decoded.equals(expected) &&
      echoBinary?._truncated === true &&
      echoBinary.data === sentBinary.data,
    `${decoded.length} bytes decoded of ${sentBinary?._bytes} (_truncated ${sentBinary?._truncated}); the echo the same: ${echoBinary?.data === sentBinary?.data}`,
  );

  // The site's clock: a pushed frame leaves the site just before Chrome gets it.
  const socketLog = site.sockets.find((s) => s.path.includes(wsPart));
  const lags = pushes.map((seq) => {
    const out = socketLog?.frames.find((f) => f.dir === 'out' && !f.binary && f.data.startsWith('{') && JSON.parse(f.data).seq === seq);
    const got = receives.find((m) => m.opcode === 1 && m.data.startsWith('{') && JSON.parse(m.data).seq === seq);
    return out && got ? got.time * 1000 - out.at : Infinity;
  });
  t.check("frame times agree with the fixture site's clock", lags.length === PUSH && lags.every((d) => Math.abs(d) <= 100), `ms: ${lags.map((d) => d.toFixed(1)).join(' ')}`);

  // ===== 4. the event stream =============================================================
  t.section('event stream');
  const ssePart = `/sse?n=${SSE}&interval=${SSE_INTERVAL}&token=${token}`;
  const stream = mine(ssePart).sort((a, b) => a._segment - b._segment);
  const [opened, ...rest] = stream;
  t.check(
    "an EventSource's request is its handshake entry, with the headers on the wire and no body",
    opened?._segment === 0 &&
      opened._resourceType === 'EventSource' &&
      opened.response.status === 200 &&
      /^text\/event-stream/.test(header(opened.response.headers, 'content-type') ?? '') &&
      header(opened.request.headers, 'accept') === 'text/event-stream' &&
      opened.response.content.text === undefined &&
      !opened.response.content._bodySkipped,
    `segment ${opened?._segment}, ${opened?._resourceType} ${opened?.response.status}, Content-Type ${header(opened?.response.headers, 'content-type')}, ` +
      `Accept ${header(opened?.request.headers, 'accept')}, body ${JSON.stringify(opened?.response.content)}`,
  );
  t.check(
    'its segments follow, numbered from 1, with the same request id',
    rest.length >= 1 && stream.every((e, i) => e._segment === i && e._requestId === opened._requestId && e._resourceType === 'EventSource'),
    stream.map((e) => `${e._segment}: ${e._eventSourceMessages?.length ?? '-'} messages`).join('; '),
  );
  const joinedStream = joinChannel(stream);
  const messages = joinedStream?._eventSourceMessages ?? [];
  t.check(
    'its messages are recorded, with their names, ids and data, as the page got them',
    messages.length === SSE_CLOSE &&
      messages.every((m, i) => m.eventName === 'tick' && m.eventId === String(i) && m.data === JSON.stringify({ i, token }) && m.data === exchanged.sse[i]?.data),
    JSON.stringify(messages.map((m) => [m.eventName, m.eventId, m.data])),
  );
  t.check(
    "each at a wall-clock time, a moment before the page's listener ran",
    messages.every((m, i) => isEpochSec(m.time) && exchanged.sse[i].at - m.time * 1000 >= -5 && exchanged.sse[i].at - m.time * 1000 <= 250),
    messages.map((m, i) => `${(exchanged.sse[i]?.at - m.time * 1000).toFixed(1)} ms`).join(', '),
  );
  t.check(
    'its last segment ends when the page closed the stream, with the error Chrome gives',
    rest.at(-1)?._error === 'net::ERR_ABORTED' && Math.abs(span(rest.at(-1)).end - exchanged.sseClosedAt) <= 250,
    `_error ${rest.at(-1)?._error}; ends ${span(rest.at(-1) ?? { startedDateTime: 0, time: 0 }).end - exchanged.sseClosedAt} ms from the page's close`,
  );

  // ===== the CLI prints entries as they are stored ========================================
  t.section('cli');
  const index = h.parseIndex(await h.cli(['index', captureId], { url: ref.url }));
  const rows = index.filter((r) => r.url.includes(wsPart));
  t.check(
    'index lists the handshake entry and each segment, a row each',
    rows.length === socket.length && rows.every((r) => r.status === '101' && r.method === 'GET') && index.length === entries.length,
    `${rows.length} rows for ${socket.length} entries; ${index.length} rows in all for ${entries.length} entries`,
  );
});
