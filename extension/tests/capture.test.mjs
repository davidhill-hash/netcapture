// Replays recorded CDP event sequences through capture.js and checks the HAR
// entries that come out. capture.js takes its only Chrome dependency
// (sendCommand) as an argument, so the translation layer runs in Node with no
// browser.
//
//   node extension/tests/capture.test.mjs

import assert from 'node:assert/strict';

import { BODIES_IN_FLIGHT, BodyBudget, Capture, PROBE_REQUEST_ID, fitEntry } from '../capture.js';
import { documentTitle, maskTitle } from '../title.js';
import { DEFAULTS } from '../config.js';
import { ValueLinker } from '../links.js';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the events, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the events before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

/**
 * A Capture with a stand-in for Chrome. `options` are more of its
 * constructor's, such as `tabInfo`; `tabs`, by id, are what chrome.tabs.get
 * says of a tab ({url, title}) unless `options` has a tabInfo of its own.
 */
function makeCapture(overrides = {}, bodies = {}, options = {}) {
  const entries = [];
  const pages = [];
  const tabs = new Map();
  const capture = new Capture({
    config: { ...DEFAULTS, ...overrides },
    matches: overrides.matches ?? (() => true),
    onEntry: (e) => entries.push(e),
    onPage: (p) => pages.push(p),
    tabInfo: async (tabId) => tabs.get(tabId) ?? null,
    ...options,
    send: async (_target, method, params) => {
      if (method === 'Network.getResponseBody') {
        const body = bodies[params.requestId];
        if (body === undefined) throw new Error('No resource with given identifier found');
        return { body, base64Encoded: false };
      }
      if (method === 'Network.getRequestPostData') return { postData: '{"late":true}' };
      return {};
    },
  });
  return { capture, entries, pages, tabs };
}

const TAB = { tabId: 7 };

const requestExtraInfo = (capture, id) =>
  capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', {
    requestId: id,
    headers: { 'content-type': 'application/json', cookie: 'session=abc123; csrf=zz' },
  });
const responseExtraInfo = (capture, id) =>
  capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', {
    requestId: id,
    statusCode: 200,
    headers: { 'content-type': 'application/json', 'set-cookie': 'session=next; Path=/; HttpOnly' },
  });

/**
 * A POST, as Chrome reports it. `extraInfo` is when the two ExtraInfo events
 * arrive: 'inline' (each after its partner), 'early' (the request's before
 * requestWillBeSent) or 'none' (not before loadingFinished).
 */
async function xhr(capture, { id = '100.1', url = 'https://api.example.com/v1/orders?open=1', extraInfo = 'inline' } = {}) {
  if (extraInfo === 'early') await requestExtraInfo(capture, id);
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: id,
    frameId: 'F1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'XHR',
    initiator: { type: 'script' },
    request: {
      url,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'session=abc123' },
      postData: '{"order":"412"}',
      hasPostData: true,
    },
  });
  if (extraInfo === 'inline') await requestExtraInfo(capture, id);
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: id,
    type: 'XHR',
    hasExtraInfo: true,
    response: {
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
      protocol: 'h2',
      remoteIPAddress: '203.0.113.9',
      connectionId: 42,
      headers: { 'content-type': 'application/json' },
      timing: {
        requestTime: 1000,
        dnsStart: 1,
        dnsEnd: 6,
        connectStart: 6,
        connectEnd: 26,
        sslStart: 10,
        sslEnd: 25,
        sendStart: 26,
        sendEnd: 27,
        receiveHeadersEnd: 120,
      },
    },
  });
  if (extraInfo !== 'none') await responseExtraInfo(capture, id);
  await capture.handleEvent(TAB, 'Network.dataReceived', { requestId: id, dataLength: 34, encodedDataLength: 30 });
  await capture.handleEvent(TAB, 'Network.loadingFinished', {
    requestId: id,
    timestamp: 1000.15,
    encodedDataLength: 30,
  });
}

/** Longer than a finished request waits for its ExtraInfo events. */
const pastExtraInfoWait = () => new Promise((resolve) => setTimeout(resolve, 600));

/** The frames of a live channel across its segments, in order, as a reader concatenates them. */
const framesOf = (entries, requestId, key = '_webSocketMessages') =>
  entries
    .filter((e) => e._requestId === requestId && e._segment > 0)
    .sort((a, b) => a._segment - b._segment)
    .flatMap((e) => e[key] ?? []);
const segmentsOf = (entries, requestId) => entries.filter((e) => e._requestId === requestId);

// --- a plain XHR ------------------------------------------------------------
{
  const { capture, entries } = makeCapture({}, { '100.1': '{"orders":[{"id":9}]}' });
  await xhr(capture);
  const [entry] = entries;

  check('one entry per request', () => assert.equal(entries.length, 1));
  check('method and url survive', () => {
    assert.equal(entry.request.method, 'POST');
    assert.equal(entry.request.url, 'https://api.example.com/v1/orders?open=1');
  });
  check('query string is parsed', () =>
    assert.deepEqual(entry.request.queryString, [{ name: 'open', value: '1' }]));
  check('wire headers win over the pre-flight ones', () => {
    const cookie = entry.request.headers.find((h) => h.name === 'cookie');
    assert.equal(cookie.value, 'session=abc123; csrf=zz');
  });
  check('request cookies are split out', () =>
    assert.deepEqual(entry.request.cookies, [
      { name: 'session', value: 'abc123' },
      { name: 'csrf', value: 'zz' },
    ]));
  check('set-cookie is parsed with its attributes', () => {
    assert.equal(entry.response.cookies[0].name, 'session');
    assert.equal(entry.response.cookies[0].httpOnly, true);
    assert.equal(entry.response.cookies[0].path, '/');
  });
  check('post data is kept', () => assert.equal(entry.request.postData.text, '{"order":"412"}'));
  check('response body is fetched', () =>
    assert.equal(entry.response.content.text, '{"orders":[{"id":9}]}'));
  check('status comes through', () => assert.equal(entry.response.status, 200));
  check('timings are filled in', () => {
    assert.equal(entry.timings.dns, 5);
    assert.equal(entry.timings.connect, 20);
    assert.equal(entry.timings.ssl, 15);
    assert.equal(entry.timings.send, 1);
    assert.equal(entry.timings.wait, 93);
    assert.equal(Math.round(entry.timings.receive), 30);
  });
  check('startedDateTime is the wall clock, not the monotonic one', () =>
    assert.equal(entry.startedDateTime, new Date(1_756_000_000_000).toISOString()));
  check('additional fields are present', () => {
    assert.equal(entry._resourceType, 'XHR');
    assert.equal(entry._tabId, 7);
    assert.equal(entry._initiator.type, 'script');
    assert.equal(entry.serverIPAddress, '203.0.113.9');
  });
}

// --- redirects: one requestId, one entry per hop ----------------------------
{
  const { capture, entries } = makeCapture({}, { '200.1': 'landed' });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: '200.1',
    wallTime: 1_756_000_100,
    timestamp: 2000,
    type: 'Document',
    request: { url: 'https://shop.example.test/old', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: '200.1',
    wallTime: 1_756_000_101,
    timestamp: 2000.2,
    type: 'Document',
    request: { url: 'https://shop.example.test/new', method: 'GET', headers: {} },
    redirectResponse: {
      status: 302,
      statusText: 'Found',
      headers: { Location: 'https://shop.example.test/new' },
      mimeType: 'text/html',
    },
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: '200.1',
    response: { status: 200, statusText: 'OK', mimeType: 'text/html', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: '200.1', timestamp: 2000.4 });

  check('a redirect makes two entries', () => assert.equal(entries.length, 2));
  check('the hop keeps its 302 and its Location', () => {
    assert.equal(entries[0].response.status, 302);
    assert.equal(entries[0].response.redirectURL, 'https://shop.example.test/new');
    assert.equal(entries[0]._redirect, true);
  });
  check('the destination is its own entry', () => {
    assert.equal(entries[1].request.url, 'https://shop.example.test/new');
    assert.equal(entries[1].response.status, 200);
  });
}

// --- request and loader ids -------------------------------------------------
{
  // A page's document and a fetch it makes, a redirected image, and a fetch
  // from a dedicated worker, with the ids Chrome reports for each. A
  // navigation's request id is its loader id; a worker's requests belong to
  // no document load, and Chrome reports an empty loader id for them.
  const { capture, entries } = makeCapture({}, { D1: '<p>doc</p>', '910.1': '{}', '910.2': 'img', '910.3': '{}' });
  const WORKER = { tabId: 7, sessionId: 'W1' };
  const request = (source, requestId, loaderId, url, extra = {}) =>
    capture.handleEvent(source, 'Network.requestWillBeSent', {
      requestId,
      loaderId,
      wallTime: 1_756_000_900,
      timestamp: 9000,
      type: 'Fetch',
      request: { url, method: 'GET', headers: {} },
      ...extra,
    });
  const finish = async (source, requestId) => {
    await capture.handleEvent(source, 'Network.responseReceived', {
      requestId,
      response: { status: 200, mimeType: 'text/plain', headers: {} },
    });
    await capture.handleEvent(source, 'Network.loadingFinished', { requestId, timestamp: 9000.1 });
  };
  await request(TAB, 'D1', 'D1', 'https://app.example.test/', { type: 'Document' });
  await finish(TAB, 'D1');
  await request(TAB, '910.1', 'D1', 'https://app.example.test/api/items');
  await finish(TAB, '910.1');
  await request(TAB, '910.2', 'D1', 'https://app.example.test/old.png', { type: 'Image' });
  await request(TAB, '910.2', 'D1', 'https://cdn.example.test/new.png', {
    type: 'Image',
    redirectResponse: { status: 301, headers: { Location: 'https://cdn.example.test/new.png' }, mimeType: 'text/html' },
  });
  await finish(TAB, '910.2');
  await request(WORKER, '910.3', '', 'https://app.example.test/api/sync');
  await finish(WORKER, '910.3');
  const byUrl = (part) => entries.find((e) => e.request.url.includes(part));

  check('every entry carries the request id Chrome gave it', () =>
    assert.deepEqual(
      entries.map((e) => e._requestId),
      ['D1', '910.1', '910.2', '910.2', '910.3'],
    ));
  check('the hops of a redirect share it, and _redirect tells them apart', () => {
    assert.equal(byUrl('old.png')._redirect, true);
    assert.equal(byUrl('new.png')._redirect, undefined);
  });
  check("a document's loader id is its own request id, and its subresources carry it", () => {
    assert.equal(byUrl('test/')._loaderId, 'D1');
    assert.equal(byUrl('/api/items')._loaderId, 'D1');
    assert.equal(byUrl('new.png')._loaderId, 'D1');
  });
  check("a request of no document load, as a worker's, has no _loaderId", () =>
    assert.equal(byUrl('/api/sync')._loaderId, undefined));
}

// --- out-of-process frames and workers --------------------------------------
{
  // Chrome auto-attaches each out-of-process frame and worker on a session of
  // its own, and reports their requests on it. It attaches a frame before the
  // frame has loaded anything, with no URL, and reports the URL with
  // Target.targetInfoChanged once the frame's document commits.
  const ids = ['page', 'frame', 'worker', 'sw', 'nested', 'early', 'moved', 'gone'];
  const { capture, entries } = makeCapture({}, Object.fromEntries(ids.map((id) => [id, '{}'])));
  const FRAME = { tabId: 7, sessionId: 'S-frame' };
  const WORKER = { tabId: 7, sessionId: 'S-worker' };
  const SW = { tabId: 7, sessionId: 'S-sw' };
  const NESTED = { tabId: 7, sessionId: 'S-nested' };
  const attach = (source, sessionId, targetInfo) =>
    capture.handleEvent(source, 'Target.attachedToTarget', { sessionId, targetInfo, waitingForDebugger: false });
  const changed = (source, targetInfo) => capture.handleEvent(source, 'Target.targetInfoChanged', { targetInfo });
  const start = (source, id) =>
    capture.handleEvent(source, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_001_000,
      timestamp: 10_000,
      type: 'Fetch',
      request: { url: `https://app.example.test/api/${id}`, method: 'GET', headers: {} },
    });
  const end = async (source, id) => {
    await capture.handleEvent(source, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    await capture.handleEvent(source, 'Network.loadingFinished', { requestId: id, timestamp: 10_000.1 });
  };
  const fetch = async (source, id) => {
    await start(source, id);
    await end(source, id);
  };

  await attach(TAB, 'S-frame', { targetId: 'T-frame', type: 'iframe', url: '' });
  await changed(TAB, { targetId: 'T-frame', type: 'iframe', url: 'https://pay.example.test/checkout' });
  await attach(TAB, 'S-worker', { targetId: 'T-worker', type: 'worker', url: 'https://app.example.test/worker.js' });
  await attach(TAB, 'S-sw', { targetId: 'T-sw', type: 'service_worker', url: 'https://app.example.test/sw.js' });
  // A worker of the frame, attached through the frame's session.
  await attach(FRAME, 'S-nested', { targetId: 'T-nested', type: 'shared_worker', url: 'https://pay.example.test/shared.js' });
  await fetch(TAB, 'page');
  await fetch(FRAME, 'frame');
  await fetch(WORKER, 'worker');
  await fetch(SW, 'sw');
  await fetch(NESTED, 'nested');

  // A frame whose request starts before Chrome has reported its URL.
  await attach(TAB, 'S-early', { targetId: 'T-early', type: 'iframe', url: '' });
  await start({ tabId: 7, sessionId: 'S-early' }, 'early');
  await changed(TAB, { targetId: 'T-early', type: 'iframe', url: 'https://cdn.example.test/widget' });
  await end({ tabId: 7, sessionId: 'S-early' }, 'early');
  // A frame that navigates elsewhere while its request is in flight.
  await start(FRAME, 'moved');
  await changed(TAB, { targetId: 'T-frame', type: 'iframe', url: 'https://pay.example.test/done' });
  await end(FRAME, 'moved');
  // A worker that goes away while its request is in flight.
  await start(WORKER, 'gone');
  await capture.handleEvent(TAB, 'Target.detachedFromTarget', { sessionId: 'S-worker', targetId: 'T-worker' });
  const targetsAfterDetach = [...capture.targets.keys()];
  await capture.drain();
  const target = (id) => entries.find((e) => e.request.url.endsWith(`/api/${id}`))?._target;

  check("an out-of-process frame's request names the frame", () =>
    assert.deepEqual(target('frame'), { type: 'iframe', url: 'https://pay.example.test/checkout' }));
  check("a worker's request names the worker, whatever its kind", () => {
    assert.deepEqual(target('worker'), { type: 'worker', url: 'https://app.example.test/worker.js' });
    assert.deepEqual(target('sw'), { type: 'service_worker', url: 'https://app.example.test/sw.js' });
  });
  check("so does that of a worker attached through a frame's session", () =>
    assert.deepEqual(target('nested'), { type: 'shared_worker', url: 'https://pay.example.test/shared.js' }));
  check("the tab's own page's requests carry no _target", () => assert.equal(target('page'), undefined));
  check('a frame named before Chrome reported its URL gets the URL reported later', () =>
    assert.deepEqual(target('early'), { type: 'iframe', url: 'https://cdn.example.test/widget' }));
  check('a frame that navigates keeps the URL it had when the request started', () =>
    assert.deepEqual(target('moved'), { type: 'iframe', url: 'https://pay.example.test/checkout' }));
  check('a request of a target that went away keeps its _target', () =>
    assert.deepEqual(target('gone'), { type: 'worker', url: 'https://app.example.test/worker.js' }));
  check('a target is forgotten once it is detached', () => assert.ok(!targetsAfterDetach.includes('7:S-worker'), targetsAfterDetach.join()));

  await attach({ tabId: 8 }, 'S-other', { targetId: 'T-other', type: 'iframe', url: 'https://blog.example.test/' });
  capture.forgetTab(7);
  check("forgetting a tab drops its targets and no other tab's", () => assert.deepEqual([...capture.targets.keys()], ['8:S-other']));
}

{
  // A worker restarted mid-capture resumes it with a new Capture. Chrome does
  // not report again the frames and workers it attached for the old one, and
  // their sessions go on reporting requests. Each such session is looked up,
  // with Target.getTargetInfo sent to it, when its first event comes.
  const infos = {
    'S-frame': { targetId: 'T-frame', type: 'iframe', url: 'https://pay.example.test/checkout' },
    'S-worker': { targetId: 'T-worker', type: 'worker', url: 'https://app.example.test/worker.js' },
    'S-pre': { targetId: 'T-pre', type: 'page', subtype: 'prerender', url: 'https://blog.example.test/next' },
  };
  const asked = [];
  let held = []; // answers Chrome has not given yet
  const entries = [];
  const pages = [];
  const capture = new Capture({
    config: DEFAULTS,
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: (p) => pages.push(p),
    send: async (target, method, params) => {
      if (method === 'Network.getResponseBody') return { body: '{}', base64Encoded: false };
      if (method !== 'Target.getTargetInfo') return {};
      asked.push({ ...target, params });
      // A session that went away with the old worker's page.
      if (target.sessionId === 'S-gone') throw new Error('No session with given id');
      return new Promise((resolve) => held.push(() => resolve({ targetInfo: infos[target.sessionId] })));
    },
  });
  const answer = async () => {
    for (const give of held) give();
    held = [];
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const on = (sessionId) => ({ tabId: 7, sessionId });
  const start = (source, id, type = 'Fetch') =>
    capture.handleEvent(source, 'Network.requestWillBeSent', {
      requestId: id,
      loaderId: type === 'Document' ? id : undefined,
      wallTime: 1_756_001_050,
      timestamp: 10_500,
      type,
      request: { url: `https://app.example.test/api/${id}`, method: 'GET', headers: {} },
    });
  const end = async (source, id) => {
    await capture.handleEvent(source, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    await capture.handleEvent(source, 'Network.loadingFinished', { requestId: id, timestamp: 10_500.1 });
  };

  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', url: 'https://app.example.test/' } });
  const shown = pages.at(-1).id;
  // Requests that start before Chrome has answered.
  await start(on('S-frame'), 'frame-early');
  await start(on('S-worker'), 'worker-early');
  await start(on('S-pre'), 'pre-doc', 'Document');
  const navigated = capture.handleEvent(on('S-pre'), 'Page.frameNavigated', {
    frame: { id: 'F-pre', loaderId: 'pre-doc', url: 'https://blog.example.test/next' },
  });
  await start(on('S-gone'), 'gone');
  await answer();
  await navigated;
  for (const [sessionId, id] of [['S-frame', 'frame-early'], ['S-worker', 'worker-early'], ['S-pre', 'pre-doc'], ['S-gone', 'gone']]) {
    await end(on(sessionId), id);
  }
  // And one after.
  await start(on('S-worker'), 'worker-later');
  await end(on('S-worker'), 'worker-later');
  const entry = (id) => entries.find((e) => e.request.url.endsWith(`/api/${id}`));

  check('a session the capture never saw attach is looked up once, on itself', () =>
    assert.deepEqual(
      asked.map((a) => `${a.tabId}:${a.sessionId}:${JSON.stringify(a.params ?? {})}`).sort(),
      ['7:S-frame:{}', '7:S-gone:{}', '7:S-pre:{}', '7:S-worker:{}'],
    ));
  check("its requests name the frame or worker, those that started before Chrome answered too", () => {
    assert.deepEqual(entry('frame-early')._target, { type: 'iframe', url: 'https://pay.example.test/checkout' });
    assert.deepEqual(entry('worker-early')._target, { type: 'worker', url: 'https://app.example.test/worker.js' });
    assert.deepEqual(entry('worker-later')._target, { type: 'worker', url: 'https://app.example.test/worker.js' });
  });
  check("a prerendering page's are marked _prerender, and it opens no HAR page", () => {
    assert.equal(entry('pre-doc')._prerender, true);
    assert.equal(entry('pre-doc')._target, undefined);
    assert.deepEqual([...new Set(pages.map((p) => p.id))], [shown]);
    assert.equal(entry('pre-doc').pageref, shown);
  });
  check('a session Chrome cannot describe leaves its requests as they were', () => {
    assert.equal(entry('gone')._target, undefined);
    assert.equal(entry('gone')._prerender, undefined);
  });
}

// --- prerendering pages -----------------------------------------------------
{
  // Speculation rules can have Chrome prerender a page, in a target of its
  // own: a page of subtype 'prerender', auto-attached like a frame. What it
  // loads is real traffic, but it is not the tab's page until it is shown,
  // which Chrome reports by dropping the subtype (activation).
  const ids = ['pre-doc', 'pre-api', 'pre-slow', 'page-api', 'after-api'];
  const { capture, entries, pages } = makeCapture({}, Object.fromEntries(ids.map((id) => [id, '{}'])));
  const PRE = { tabId: 7, sessionId: 'S-pre' };
  const start = (source, id, type = 'Fetch') =>
    capture.handleEvent(source, 'Network.requestWillBeSent', {
      requestId: id,
      loaderId: id === 'pre-doc' ? 'pre-doc' : undefined,
      wallTime: 1_756_001_100,
      timestamp: 11_000,
      type,
      request: { url: `https://blog.example.test/${id}`, method: 'GET', headers: {} },
    });
  const end = async (source, id) => {
    await capture.handleEvent(source, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    await capture.handleEvent(source, 'Network.loadingFinished', { requestId: id, timestamp: 11_000.1 });
  };

  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', url: 'https://blog.example.test/' } });
  const shown = pages.at(-1).id;
  await capture.handleEvent(TAB, 'Target.attachedToTarget', {
    sessionId: 'S-pre',
    targetInfo: { targetId: 'T-pre', type: 'page', subtype: 'prerender', url: 'https://blog.example.test/pre-doc' },
    waitingForDebugger: false,
  });
  await start(PRE, 'pre-doc', 'Document');
  await capture.handleEvent(PRE, 'Page.frameNavigated', { frame: { id: 'F-pre', loaderId: 'pre-doc', url: 'https://blog.example.test/pre-doc' } });
  await end(PRE, 'pre-doc');
  await start(PRE, 'pre-api');
  await end(PRE, 'pre-api');
  await start(TAB, 'page-api');
  await end(TAB, 'page-api');
  await start(PRE, 'pre-slow');
  // Shown: the subtype is gone.
  await capture.handleEvent(TAB, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'T-pre', type: 'page', url: 'https://blog.example.test/pre-doc' },
  });
  await end(PRE, 'pre-slow');
  await start(PRE, 'after-api');
  await end(PRE, 'after-api');
  const entry = (id) => entries.find((e) => e.request.url.endsWith(`/${id}`));

  check("a prerendering page's requests are marked _prerender", () => {
    assert.equal(entry('pre-doc')._prerender, true);
    assert.equal(entry('pre-api')._prerender, true);
  });
  check('and so is one it started before it was shown and finished after', () => assert.equal(entry('pre-slow')._prerender, true));
  check('its requests after it was shown are not', () => assert.equal(entry('after-api')._prerender, undefined));
  check("nor are the shown page's own requests meanwhile", () => assert.equal(entry('page-api')._prerender, undefined));
  check('a prerendering page is no frame or worker: no _target', () => assert.equal(entry('pre-api')._target, undefined));
  check('it opens no HAR page while prerendering, and is filed under the page shown', () => {
    assert.deepEqual([...new Set(pages.map((p) => p.id))], [shown]);
    assert.deepEqual(
      ['pre-doc', 'pre-api', 'page-api'].map((id) => entry(id).pageref),
      [shown, shown, shown],
    );
  });
}

{
  // A prerendering page runs workers and out-of-process frames of its own,
  // and Chrome attaches them through its session, as a worker or a frame
  // with no subtype. What they load before the page is shown is its
  // traffic too.
  const { capture, entries } = makeCapture();
  const on = (sessionId) => ({ tabId: 7, sessionId });
  const attach = (source, sessionId, targetInfo) =>
    capture.handleEvent(source, 'Target.attachedToTarget', { sessionId, targetInfo, waitingForDebugger: false });
  const fetch = async (source, id) => {
    await capture.handleEvent(source, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_001_150,
      timestamp: 11_500,
      type: 'Fetch',
      request: { url: `https://blog.example.test/api/${id}`, method: 'GET', headers: {} },
    });
    await capture.handleEvent(source, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    await capture.handleEvent(source, 'Network.loadingFinished', { requestId: id, timestamp: 11_500.1 });
  };
  await attach(TAB, 'S-pre', { targetId: 'T-pre', type: 'page', subtype: 'prerender', url: 'https://blog.example.test/next' });
  await attach(on('S-pre'), 'S-feed', { targetId: 'T-feed', type: 'worker', url: 'https://blog.example.test/feed.js' });
  await attach(on('S-pre'), 'S-ad', { targetId: 'T-ad', type: 'iframe', url: 'https://cdn.example.test/ad' });
  // A worker of that frame, two sessions down.
  await attach(on('S-ad'), 'S-ad-worker', { targetId: 'T-ad-worker', type: 'worker', url: 'https://cdn.example.test/w.js' });
  // And a worker of the page shown, for contrast.
  await attach(TAB, 'S-own', { targetId: 'T-own', type: 'worker', url: 'https://blog.example.test/own.js' });
  await fetch(on('S-feed'), 'feed-before');
  await fetch(on('S-ad'), 'ad-before');
  await fetch(on('S-ad-worker'), 'ad-worker-before');
  await fetch(on('S-own'), 'own-before');
  await capture.handleEvent(on('S-feed'), 'Network.webSocketCreated', { requestId: 'ws-feed', url: 'wss://blog.example.test/ws-feed' });
  await capture.handleEvent(on('S-feed'), 'Network.webSocketClosed', { requestId: 'ws-feed', timestamp: 11_501 });
  // Shown.
  await capture.handleEvent(TAB, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'T-pre', type: 'page', url: 'https://blog.example.test/next' },
  });
  await fetch(on('S-feed'), 'feed-after');
  await fetch(on('S-ad-worker'), 'ad-worker-after');
  const entry = (id) => entries.find((e) => e.request.url.endsWith(`/${id}`));

  check("a prerendering page's workers and frames, and theirs, mark what they load _prerender", () => {
    assert.deepEqual(
      ['feed-before', 'ad-before', 'ad-worker-before', 'ws-feed'].map((id) => [id, entry(id)?._prerender]),
      [['feed-before', true], ['ad-before', true], ['ad-worker-before', true], ['ws-feed', true]],
    );
  });
  check('and still name themselves', () => {
    assert.deepEqual(entry('feed-before')._target, { type: 'worker', url: 'https://blog.example.test/feed.js' });
    assert.deepEqual(entry('ad-worker-before')._target, { type: 'worker', url: 'https://cdn.example.test/w.js' });
  });
  check('not once the page is shown, nor the shown page\'s own worker', () => {
    assert.deepEqual(
      ['feed-after', 'ad-worker-after', 'own-before'].map((id) => [id, entry(id)?._prerender]),
      [['feed-after', undefined], ['ad-worker-after', undefined], ['own-before', undefined]],
    );
  });
}

{
  // A prerendering page and an out-of-process frame fire DOMContentLoaded and
  // load of their own, on their own sessions. The page shown keeps its own.
  const { capture, pages } = makeCapture();
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', url: 'https://blog.example.test/' } });
  await capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 13_000 });
  await capture.handleEvent(TAB, 'Page.loadEventFired', { timestamp: 13_000.2 });
  const shown = pages.at(-1);
  const timings = { ...shown.pageTimings };
  const emitted = pages.length;
  await capture.handleEvent(TAB, 'Target.attachedToTarget', {
    sessionId: 'S-pre',
    targetInfo: { targetId: 'T-pre', type: 'page', subtype: 'prerender', url: 'https://blog.example.test/next' },
  });
  await capture.handleEvent(TAB, 'Target.attachedToTarget', {
    sessionId: 'S-frame',
    targetInfo: { targetId: 'T-frame', type: 'iframe', url: 'https://pay.example.test/checkout' },
  });
  for (const sessionId of ['S-pre', 'S-frame']) {
    const source = { tabId: 7, sessionId };
    await capture.handleEvent(source, 'Page.domContentEventFired', { timestamp: 13_002.8 });
    await capture.handleEvent(source, 'Page.loadEventFired', { timestamp: 13_003.6 });
  }
  check("a prerendering page's and a frame's load events leave the shown page's timings alone", () => {
    assert.deepEqual(pages.at(-1).pageTimings, timings);
    assert.equal(Math.round(timings.onLoad), 200);
    assert.equal(pages.length, emitted, 'the shown page was emitted again');
  });
}

{
  // A WebSocket opened by a worker, and one opened by a prerendering page.
  const { capture, entries } = makeCapture();
  await capture.handleEvent(TAB, 'Target.attachedToTarget', {
    sessionId: 'S-w',
    targetInfo: { targetId: 'T-w', type: 'worker', url: 'https://app.example.test/live.js' },
  });
  await capture.handleEvent(TAB, 'Target.attachedToTarget', {
    sessionId: 'S-p',
    targetInfo: { targetId: 'T-p', type: 'page', subtype: 'prerender', url: 'https://app.example.test/next' },
  });
  for (const [sessionId, id] of [['S-w', 'ws-w'], ['S-p', 'ws-p']]) {
    const source = { tabId: 7, sessionId };
    await capture.handleEvent(source, 'Network.webSocketCreated', { requestId: id, url: `wss://app.example.test/${id}` });
    await capture.handleEvent(source, 'Network.webSocketClosed', { requestId: id, timestamp: 12_000 });
  }
  const socket = (id) => entries.find((e) => e.request.url.endsWith(`/${id}`));
  check("a worker's WebSocket names the worker", () =>
    assert.deepEqual(socket('ws-w')._target, { type: 'worker', url: 'https://app.example.test/live.js' }));
  check("a prerendering page's WebSocket is marked _prerender", () => {
    assert.equal(socket('ws-p')._prerender, true);
    assert.equal(socket('ws-w')._prerender, undefined);
  });
}

// --- operation names --------------------------------------------------------
{
  // GraphQL and JSON-RPC send every operation to one URL, so the operation
  // is read from the body, or for GraphQL over GET, from the query string.
  const cases = [];
  const op = (name, { url = 'https://api.example.test/graphql', method = 'POST', body = null, type = 'application/json' } = {}) =>
    cases.push({ name, url, method, body: body == null ? null : typeof body === 'string' ? body : JSON.stringify(body), type });
  const q = (doc, extra = {}) => ({ query: doc, ...extra });
  const hash = '3f9a1c2e5b7d9f00112233445566778899aabbccddeeff00112233445566778a';
  const persisted = { persistedQuery: { version: 1, sha256Hash: hash } };

  op('operationName', { body: q('query SearchPosts($q: String) { posts(q: $q) { id } }', { operationName: 'SearchPosts', variables: { q: 'x' } }) });
  op('inline name', { body: q('mutation CreatePost { createPost { id } }') });
  op('fragment before the operation', { body: q('fragment F on Post { id } query FeedPage { feed { ...F } }') });
  op('a fragment with a directive before the operation', { body: q('fragment F on Post { id @include(if: $full) } query Posts { posts { ...F } }') });
  op('a fragment with a variable before the operation', { body: q('fragment F on Post { comments(first: $n) { id } } query Posts($n: Int) { posts { ...F } }') });
  op('a directive on a fragment before the operation', { body: q('fragment F on Post @skip(if: $lite) { id } query Posts { posts { ...F } }') });
  op('application/graphql, fragment first', {
    body: 'fragment F on Post { id @include(if: $full) } query Posts { posts { ...F } }',
    type: 'application/graphql',
  });
  op('GraphQL over GET, fragment first', {
    method: 'GET',
    url: `https://api.example.test/graphql?query=${encodeURIComponent('fragment F on Post { comments(first: $n) { id } } query Posts($n: Int) { posts { ...F } }')}`,
  });
  op('a field called query', { body: q('{ search { query name } }') });
  op('comments and strings', { body: q('# query Fake\nquery Real { a(s: "query Nope", t: """query Nope2""") }') });
  op('anonymous', { body: q('{ me { id } }') });
  op('a byte order mark', { body: q('\uFEFF# first\nquery Bom { a }') });
  op('subscription', { body: q('subscription OnPost { postAdded { id } }') });
  op('batch of five', { body: ['A', 'B', 'C', 'D', 'E'].map((n) => q(`query ${n} { a }`, { operationName: n })) });
  op('batch of two, one anonymous', { body: [q('query A { a }'), q('{ b }')] });
  op('persisted query over GET', {
    method: 'GET',
    url: `https://api.example.test/graphql?extensions=${encodeURIComponent(JSON.stringify(persisted))}&variables=%7B%7D`,
  });
  op('persisted query with a name', { body: { operationName: 'Feed', variables: {}, extensions: persisted } });
  op('persisted query over POST', { body: { extensions: persisted } });
  op('GraphQL over GET', { method: 'GET', url: `https://api.example.test/graphql?query=${encodeURIComponent('query Me { me { id } }')}` });
  op('GET with operationName', {
    method: 'GET',
    url: `https://api.example.test/graphql?operationName=Viewer&query=${encodeURIComponent('query Viewer { viewer { id } }')}`,
  });
  op('application/graphql', { body: 'query Raw { a }', type: 'application/graphql; charset=utf-8' });
  op('text/plain JSON', { body: q('query Plain { a }'), type: 'text/plain;charset=UTF-8' });
  op('JSON-RPC', { url: 'https://api.example.test/rpc', body: { jsonrpc: '2.0', method: 'cart.update', params: { qty: 2 }, id: 1 } });
  op('JSON-RPC notification', { url: 'https://api.example.test/rpc', body: { jsonrpc: '2.0', method: 'log.write' } });
  op('JSON-RPC batch', {
    url: 'https://api.example.test/rpc',
    body: ['cart.get', 'user.get', 'prices.list', 'stock.get'].map((method, id) => ({ jsonrpc: '2.0', method, id })),
  });
  op('long name', { body: q('query X { a }', { operationName: 'N'.repeat(300) }) });
  // Not operations.
  op('a search box', { url: 'https://api.example.test/search', body: { query: 'red shoes' } });
  op('a search over GET', { method: 'GET', url: 'https://api.example.test/search?query=red+shoes&operationName=' });
  op('a search for a keyword', { url: 'https://api.example.test/search', body: { query: 'query builder' } });
  op('a keyword search over GET', { method: 'GET', url: 'https://api.example.test/search?query=mutation+testing' });
  op('a JSON query parameter', { method: 'GET', url: `https://api.example.test/search?query=${encodeURIComponent('{"match":{"title":"x"}}')}` });
  op('JSON in a query field', { url: 'https://api.example.test/search', body: { query: '{ "match": {} }' } });
  op('a form', { url: 'https://api.example.test/search', body: 'query=query+Me+%7B+a+%7D', type: 'application/x-www-form-urlencoded' });
  op('JSON-RPC 1.0', { url: 'https://api.example.test/rpc', body: { jsonrpc: '1.0', method: 'cart.update' } });
  op('a method field alone', { url: 'https://api.example.test/rpc', body: { method: 'cart.update' } });
  op('a JSON-RPC response', { url: 'https://api.example.test/rpc', body: { jsonrpc: '2.0', result: 1, id: 1 } });
  op('a mixed batch', { body: [q('query A { a }'), { jsonrpc: '2.0', method: 'x' }] });
  op('an empty batch', { body: [] });
  op('malformed JSON', { body: '{"query":"query Broken { a }"' });
  op('a plain GET', { method: 'GET', url: 'https://api.example.test/posts?page=2' });

  const bodies = {};
  const { capture, entries } = makeCapture({}, bodies);
  for (const [i, c] of cases.entries()) {
    const id = `op.${i}`;
    bodies[id] = '{}';
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_001_200,
      timestamp: 12_000,
      type: 'Fetch',
      request: {
        url: c.url,
        method: c.method,
        headers: c.body == null ? {} : { 'Content-Type': c.type },
        ...(c.body == null ? {} : { postData: c.body, hasPostData: true }),
      },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 12_000.1 });
  }
  const got = Object.fromEntries(cases.map((c, i) => [c.name, entries.find((e) => e._requestId === `op.${i}`)?._operation]));

  check('GraphQL: operationName names the operation', () => assert.equal(got.operationName, 'graphql:SearchPosts'));
  check('GraphQL: otherwise the name in the query', () => {
    assert.equal(got['inline name'], 'graphql:CreatePost');
    assert.equal(got.subscription, 'graphql:OnPost');
    assert.equal(got['fragment before the operation'], 'graphql:FeedPage');
  });
  check("GraphQL: a fragment's variables and directives do not hide the operation after it", () => {
    assert.equal(got['a fragment with a directive before the operation'], 'graphql:Posts');
    assert.equal(got['a fragment with a variable before the operation'], 'graphql:Posts');
    assert.equal(got['a directive on a fragment before the operation'], 'graphql:Posts');
    assert.equal(got['application/graphql, fragment first'], 'graphql:Posts');
    assert.equal(got['GraphQL over GET, fragment first'], 'graphql:Posts');
  });
  check("GraphQL: a name is read only where an operation's is, not from fields, comments or strings", () => {
    assert.equal(got['a field called query'], 'graphql:anonymous');
    assert.equal(got['comments and strings'], 'graphql:Real');
    assert.equal(got['a byte order mark'], 'graphql:Bom');
  });
  check('GraphQL: an operation with no name is anonymous', () => assert.equal(got.anonymous, 'graphql:anonymous'));
  check('GraphQL: a batch names its first three operations and counts the rest', () => {
    assert.equal(got['batch of five'], 'graphql:A,B,C(+2)');
    assert.equal(got['batch of two, one anonymous'], 'graphql:A,anonymous');
  });
  check('GraphQL: a persisted query with no name is its hash prefix', () => {
    assert.equal(got['persisted query over GET'], 'graphql:#3f9a1c2e');
    assert.equal(got['persisted query over POST'], 'graphql:#3f9a1c2e');
    assert.equal(got['persisted query with a name'], 'graphql:Feed');
  });
  check('GraphQL over GET is read from the query string', () => {
    assert.equal(got['GraphQL over GET'], 'graphql:Me');
    assert.equal(got['GET with operationName'], 'graphql:Viewer');
  });
  check('GraphQL: an application/graphql body is the query itself', () => assert.equal(got['application/graphql'], 'graphql:Raw'));
  check('a JSON body is read whatever its declared type', () => assert.equal(got['text/plain JSON'], 'graphql:Plain'));
  check('JSON-RPC: the method names the operation, and a batch joins them', () => {
    assert.equal(got['JSON-RPC'], 'jsonrpc:cart.update');
    assert.equal(got['JSON-RPC notification'], 'jsonrpc:log.write');
    assert.equal(got['JSON-RPC batch'], 'jsonrpc:cart.get,user.get,prices.list(+1)');
  });
  check('a name is clipped to 100 characters', () => assert.equal(got['long name'], `graphql:${'N'.repeat(100)}`));
  check('requests that are neither get no _operation', () => {
    const none = ['a search box', 'a search over GET', 'a search for a keyword', 'a keyword search over GET', 'a JSON query parameter', 'JSON in a query field', 'a form', 'JSON-RPC 1.0', 'a method field alone', 'a JSON-RPC response', 'a mixed batch', 'an empty batch', 'malformed JSON', 'a plain GET'];
    assert.deepEqual(
      none.filter((name) => got[name] !== undefined).map((name) => `${name}: ${got[name]}`),
      [],
    );
  });
}

// --- method overrides -------------------------------------------------------
{
  // Server-rendered apps send PATCH and DELETE as a POST that names the
  // method in a _method form field, and some APIs in X-HTTP-Method-Override.
  const multipart = (fields) =>
    `${fields.map(([name, value, file]) => `--XyZ\r\nContent-Disposition: form-data; name="${name}"${file ? `; filename="${file}"\r\nContent-Type: image/png` : ''}\r\n\r\n${value}\r\n`).join('')}--XyZ--\r\n`;
  const cases = {
    form: { body: '_method=PATCH&title=Hello', type: 'application/x-www-form-urlencoded' },
    'form, lower case': { body: 'title=Hello&_method=delete', type: 'application/x-www-form-urlencoded; charset=UTF-8' },
    header: { headers: { 'X-HTTP-Method-Override': 'DELETE' } },
    'header, lower case name': { headers: { 'x-http-method-override': 'put' } },
    'header over form': { headers: { 'X-HTTP-Method-Override': 'PUT' }, body: '_method=PATCH', type: 'application/x-www-form-urlencoded' },
    multipart: { body: multipart([['authenticity_token', 'abc'], ['_method', 'PATCH'], ['cover', 'PNGDATA', 'a.png']]), type: 'multipart/form-data; boundary=XyZ' },
    'multipart, quoted boundary': { body: multipart([['_method', 'PUT']]), type: 'multipart/form-data; boundary="XyZ"' },
    'a file called _method': { body: multipart([['_method', 'PATCH', '_method.txt']]), type: 'multipart/form-data; boundary=XyZ' },
    'the same method': { body: '_method=POST', type: 'application/x-www-form-urlencoded' },
    'not a method': { body: '_method=PATCH%3Brm', type: 'application/x-www-form-urlencoded' },
    'JSON field': { body: '{"_method":"PATCH"}', type: 'application/json' },
    'query string': { url: 'https://blog.example.test/admin/posts/7?_method=DELETE' },
    none: {},
  };
  const bodies = {};
  const { capture, entries } = makeCapture({}, bodies);
  for (const [name, c] of Object.entries(cases)) {
    bodies[name] = 'ok';
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: name,
      wallTime: 1_756_001_300,
      timestamp: 13_000,
      type: 'Document',
      request: {
        url: c.url ?? 'https://blog.example.test/admin/posts/7',
        method: 'POST',
        headers: { ...(c.type ? { 'Content-Type': c.type } : {}), ...c.headers },
        ...(c.body ? { postData: c.body, hasPostData: true } : {}),
      },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: name,
      response: { status: 303, mimeType: 'text/html', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: name, timestamp: 13_000.1 });
  }
  const got = Object.fromEntries(entries.map((e) => [e._requestId, e._methodOverride]));

  check('a _method form field is the method the POST asks for', () => {
    assert.equal(got.form, 'PATCH');
    assert.equal(got['form, lower case'], 'DELETE');
  });
  check('so is X-HTTP-Method-Override, in any letter case, and it wins over a form field', () => {
    assert.equal(got.header, 'DELETE');
    assert.equal(got['header, lower case name'], 'PUT');
    assert.equal(got['header over form'], 'PUT');
  });
  check('a _method field of a multipart form counts, a file of that name does not', () => {
    assert.equal(got.multipart, 'PATCH');
    assert.equal(got['multipart, quoted boundary'], 'PUT');
    assert.equal(got['a file called _method'], undefined);
  });
  check('no override when it names the method sent, or is no method name', () => {
    assert.equal(got['the same method'], undefined);
    assert.equal(got['not a method'], undefined);
  });
  check('a _method anywhere but a form field or the header is not one', () => {
    assert.equal(got['JSON field'], undefined);
    assert.equal(got['query string'], undefined);
    assert.equal(got.none, undefined);
  });
}

// --- binary request bodies --------------------------------------------------
{
  // Chrome hands a request body over in requestWillBeSent twice: as postData,
  // a string in which a body that is not UTF-8 has one character per byte,
  // and as postDataEntries, the bytes in base64. A body it did not hand over
  // there is read with getRequestPostData, which says whether its answer is
  // base64 (base64Encoded; older Chrome versions do not say).
  const binary = Buffer.from([0, 1, 2, 255, 254, 128, 10, 13]);
  const utf8Text = 'héllo ✓ {"a":1}';
  const later = {
    'later, base64': { postData: binary.toString('base64'), base64Encoded: true },
    'later, text': { postData: utf8Text, base64Encoded: false },
    'later, older Chrome': { postData: 'plain text' },
  };
  const multipartBytes = Buffer.concat([
    Buffer.from('--XyZ\r\nContent-Disposition: form-data; name="_method"\r\n\r\nPATCH\r\n--XyZ\r\nContent-Disposition: form-data; name="cover"; filename="c.bin"\r\n\r\n'),
    binary,
    Buffer.from('\r\n--XyZ--\r\n'),
  ]);
  later['later, multipart with a file'] = { postData: multipartBytes.toString('base64'), base64Encoded: true };
  const graphqlBytes = Buffer.from(JSON.stringify({ query: 'query Hidden { a }' }));
  later['later, base64 JSON'] = { postData: graphqlBytes.toString('base64'), base64Encoded: true };
  const inline = {
    'inline binary': { postData: binary.toString('latin1'), postDataEntries: [{ bytes: binary.toString('base64') }] },
    'inline binary, two parts': {
      postData: binary.toString('latin1'),
      postDataEntries: [{ bytes: binary.subarray(0, 4).toString('base64') }, { bytes: binary.subarray(4).toString('base64') }],
    },
    'inline UTF-8': { postData: utf8Text, postDataEntries: [{ bytes: Buffer.from(utf8Text).toString('base64') }] },
    'inline ASCII': { postData: 'a=1&b=2', postDataEntries: [{ bytes: Buffer.from('a=1&b=2').toString('base64') }] },
    'inline, older Chrome': { postData: binary.toString('latin1') },
    // A form a page in windows-1252 submits: Chrome's string drops each byte
    // that is not UTF-8 with the bytes after it a sequence would take, and
    // what is left can be ASCII. Only the entries keep every byte.
    'inline, lost in the string': { postData: 'k=pw-x', postDataEntries: [{ bytes: Buffer.from('k=p\xe4ssw\xf6rd-x', 'latin1').toString('base64') }] },
  };
  const types = { 'later, multipart with a file': 'multipart/form-data; boundary=XyZ', 'later, base64 JSON': 'application/json' };

  const entries = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async (_target, method, params) => {
      if (method === 'Network.getRequestPostData') return later[params.requestId];
      return { body: 'ok', base64Encoded: false };
    },
  });
  for (const [id, request] of Object.entries({ ...inline, ...later })) {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_001_400,
      timestamp: 14_000,
      type: 'Fetch',
      request: {
        url: 'https://app.example.test/api/upload',
        method: 'POST',
        headers: { 'Content-Type': types[id] ?? 'application/octet-stream' },
        hasPostData: true,
        ...(id in inline ? request : {}),
      },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType: 'text/plain', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 14_000.1 });
  }
  const entry = (id) => entries.find((e) => e._requestId === id);
  const post = (id) => entry(id).request.postData;

  check('a binary body handed over inline is stored as base64, marked _encoding', () => {
    assert.deepEqual(post('inline binary'), { mimeType: 'application/octet-stream', text: binary.toString('base64'), _encoding: 'base64' });
    assert.equal(post('inline binary, two parts').text, binary.toString('base64'));
    assert.equal(post('inline binary, two parts')._encoding, 'base64');
  });
  check('with its size in bytes', () => assert.equal(entry('inline binary').request.bodySize, 8));
  check('a UTF-8 or ASCII body handed over inline stays text', () => {
    assert.equal(post('inline UTF-8').text, utf8Text);
    assert.equal(post('inline UTF-8')._encoding, undefined);
    assert.equal(post('inline ASCII').text, 'a=1&b=2');
    assert.equal(post('inline ASCII')._encoding, undefined);
  });
  check('a body read later is marked when Chrome says it is base64', () => {
    assert.equal(post('later, base64').text, binary.toString('base64'));
    assert.equal(post('later, base64')._encoding, 'base64');
    assert.equal(entry('later, base64').request.bodySize, 8);
    assert.equal(post('later, text').text, utf8Text);
    assert.equal(post('later, text')._encoding, undefined);
  });
  check('a body whose string lost bytes the entries keep is stored from the entries, as base64, even when what is left is ASCII', () => {
    assert.deepEqual(post('inline, lost in the string'), { mimeType: 'application/octet-stream', text: Buffer.from('k=p\xe4ssw\xf6rd-x', 'latin1').toString('base64'), _encoding: 'base64' });
    assert.equal(entry('inline, lost in the string').request.bodySize, 12);
  });
  check('without a word from Chrome, a body is kept as it came, as before', () => {
    assert.equal(post('inline, older Chrome').text, binary.toString('latin1'));
    assert.equal(post('inline, older Chrome')._encoding, undefined);
    assert.equal(post('later, older Chrome').text, 'plain text');
    assert.equal(post('later, older Chrome')._encoding, undefined);
  });
  check("a multipart form with a binary file is base64, and its _method still counts", () => {
    assert.equal(post('later, multipart with a file')._encoding, 'base64');
    assert.equal(entry('later, multipart with a file')._methodOverride, 'PATCH');
  });
  check('a base64 body is not read for an operation', () => assert.equal(entry('later, base64 JSON')._operation, undefined));
  check('cutting an entry down drops the marking with the body', () => {
    const cut = fitEntry(entry('inline binary'), 200);
    assert.equal(cut.request.postData.text, '');
    assert.equal(cut.request.postData._encoding, undefined);
    assert.equal(cut.request.postData._bodySkipped, 'too-large');
  });
}

// --- failed requests --------------------------------------------------------
{
  const { capture, entries } = makeCapture();
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: '300.1',
    wallTime: 1_756_000_200,
    timestamp: 3000,
    request: { url: 'https://blocked.example/tracker.js', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.loadingFailed', {
    requestId: '300.1',
    timestamp: 3000.05,
    errorText: 'net::ERR_BLOCKED_BY_CLIENT',
    blockedReason: 'inspector',
  });
  check('a failed request is kept, with its reason', () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0]._error, 'net::ERR_BLOCKED_BY_CLIENT');
    assert.equal(entries[0]._blockedReason, 'inspector');
  });
}

// --- an evicted response body -----------------------------------------------
{
  const { capture, entries } = makeCapture(); // no bodies registered: send throws
  await xhr(capture, { id: '400.1' });
  check('a body Chrome already dropped is noted, not fatal', () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].response.content._bodyUnavailable, true);
    assert.equal(entries[0].response.status, 200);
  });
}

// --- body policy ------------------------------------------------------------
{
  const { capture, entries } = makeCapture({ bodies: 'text' }, { '500.1': 'PNGDATA' });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: '500.1',
    wallTime: 1_756_000_300,
    timestamp: 4000,
    request: { url: 'https://cdn.example/logo.png', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: '500.1',
    response: { status: 200, mimeType: 'image/png', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: '500.1', timestamp: 4000.1 });
  check('bodies:text skips binary but keeps the entry', () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].response.content.text, undefined);
    assert.equal(entries[0].response.content._bodySkipped, 'binary');
  });
}

{
  // Which types count as text under bodies: 'text'. Each response is read
  // as Chrome hands it over: `base64` says whether Chrome gave its body as
  // base64, which it does for a body that is not text.
  const responses = [
    // type, body size in bytes, base64, status
    ['text/javascript', 30],
    ['application/javascript', 30],
    ['application/x-javascript', 30],
    ['application/ecmascript', 30],
    ['application/json', 30],
    ['application/problem+json', 30],
    ['application/vnd.api+json', 30],
    ['application/manifest+json', 30],
    ['application/x-ndjson', 30],
    ['application/atom+xml', 30],
    ['application/rss+xml', 30],
    ['image/svg+xml', 30],
    ['text/event-stream', 30],
    ['image/png', 30, true],
    ['font/woff2', 30, true],
    ['application/octet-stream', 30, true],
    ['application/pdf', 30, true],
    ['application/json-seq', 30],
    ['', 30],
    ['', 30, true],
    ['', 70_000],
    // As Chrome hands over a body of no type: as base64, whatever it holds.
    ['', 30, 'text'],
    ['', 30, 'latin1'],
    // Chrome hands over newline-delimited JSON as base64 too.
    ['application/x-ndjson', 30, 'text'],
  ];
  const id = (i) => `textual.${i}`;
  const entries = [];
  const fetched = [];
  const capture = new Capture({
    config: { ...DEFAULTS, bodies: 'text' },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async (_target, method, params) => {
      if (method !== 'Network.getResponseBody') return {};
      fetched.push(params.requestId);
      const i = Number(params.requestId.split('.')[1]);
      const as = responses[i][2];
      if (as === 'text') return { body: Buffer.from(`{"body": ${i}, "é": "✓"}`).toString('base64'), base64Encoded: true };
      if (as === 'latin1') return { body: Buffer.from('caf\xe9', 'latin1').toString('base64'), base64Encoded: true };
      return as ? { body: 'AAEC', base64Encoded: true } : { body: `body ${i}`, base64Encoded: false };
    },
  });
  for (const [i, [mimeType, size]] of responses.entries()) {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id(i),
      wallTime: 1_756_000_300,
      timestamp: 4000,
      request: { url: `https://cdn.example/file-${i}`, method: 'GET', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: id(i), response: { status: 200, mimeType, headers: {} } });
    await capture.handleEvent(TAB, 'Network.dataReceived', { requestId: id(i), dataLength: size, encodedDataLength: size });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id(i), timestamp: 4000.1 });
  }
  const of = (mime, i = responses.findIndex(([m]) => m === mime)) => entries.find((e) => e._requestId === id(i))?.response.content;
  const kept = (mime) => of(mime)?.text === `body ${responses.findIndex(([m]) => m === mime)}`;
  check('bodies:text keeps scripts of every JavaScript type, x-javascript and ecmascript among them', () => {
    for (const mime of ['text/javascript', 'application/javascript', 'application/x-javascript', 'application/ecmascript']) assert.ok(kept(mime), mime);
  });
  check('and every +json and +xml type, newline-delimited JSON and web app manifests', () => {
    for (const mime of ['application/problem+json', 'application/vnd.api+json', 'application/manifest+json', 'application/x-ndjson', 'application/atom+xml', 'application/rss+xml', 'image/svg+xml']) {
      assert.ok(kept(mime), mime);
    }
  });
  check('and JSON, JSON text sequences and event streams, as before', () => assert.ok(kept('application/json') && kept('application/json-seq') && kept('text/event-stream')));
  check('binary types are skipped as binary, unread', () => {
    for (const mime of ['image/png', 'font/woff2', 'application/octet-stream', 'application/pdf']) {
      assert.equal(of(mime)?._bodySkipped, 'binary', mime);
      assert.ok(!fetched.includes(id(responses.findIndex(([m]) => m === mime))), `${mime} was read`);
    }
  });
  check('a small body with no type at all is kept when Chrome hands it over as text', () => assert.equal(of('', 18)?.text, 'body 18'));
  check('and kept as text when Chrome hands it over as base64 of UTF-8 text, as it does every body of no type', () => {
    assert.equal(of('', 21)?.text, '{"body": 21, "é": "✓"}');
    assert.equal(of('', 21)?.encoding, undefined);
  });
  check('so is a body of a type of text that Chrome hands over as base64', () => {
    assert.equal(of('application/x-ndjson', 23)?.text, '{"body": 23, "é": "✓"}');
    assert.equal(of('application/x-ndjson', 23)?.encoding, undefined);
  });
  check('and skipped as binary when its bytes are not text: a NUL among them, or bytes that are not UTF-8', () => {
    for (const i of [19, 22]) {
      assert.equal(of('', i)?._bodySkipped, 'binary', String(i));
      assert.equal(of('', i)?.text, undefined, String(i));
    }
  });
  check('a large one with no type is skipped as binary, unread', () => {
    assert.equal(of('', 20)?._bodySkipped, 'binary');
    assert.ok(!fetched.includes(id(20)));
  });
}

{
  // A response that revalidated a cached one: Chrome reports the 304 with no
  // Content-Type, its mimeType from the cached resource, and hands over the
  // cached body.
  const { capture, entries } = makeCapture({ bodies: 'text' }, { 'reval.1': 'body { color: teal }' });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'reval.1',
    wallTime: 1_756_000_310,
    timestamp: 4010,
    type: 'Stylesheet',
    request: { url: 'https://cdn.example/site.css', method: 'GET', headers: { 'If-None-Match': '"v1"' } },
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: 'reval.1',
    type: 'Stylesheet',
    response: { status: 304, statusText: 'Not Modified', mimeType: 'text/css', headers: { etag: '"v1"' } },
  });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'reval.1', timestamp: 4010.05, encodedDataLength: 120 });
  const [entry] = entries;
  check('a revalidated 304 keeps its status, the body Chrome hands over and its mimeType', () => {
    assert.equal(entry.response.status, 304);
    assert.equal(entry.response.content.text, 'body { color: teal }');
    assert.equal(entry.response.content.mimeType, 'text/css');
    assert.equal(entry.response.headers.some((h) => h.name.toLowerCase() === 'content-type'), false);
  });
}

{
  // As Chrome 155 reports a revalidation: a 200, served from its cache with
  // the 304's headers and the body it kept, and the 304 itself only in the
  // response's ExtraInfo, which is what the server sent.
  const { capture, entries } = makeCapture({ bodies: 'text' }, { 'reval.2': 'body { color: navy }' });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'reval.2',
    wallTime: 1_756_000_320,
    timestamp: 4020,
    type: 'Fetch',
    request: { url: 'https://cdn.example/next.css', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', { requestId: 'reval.2', headers: { 'if-none-match': '"v2"' } });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: 'reval.2',
    type: 'Fetch',
    hasExtraInfo: true,
    response: { status: 200, statusText: 'OK', mimeType: 'text/css', headers: { etag: '"v2"', 'cache-control': 'no-cache' } },
  });
  await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', { requestId: 'reval.2', statusCode: 304, headers: { etag: '"v2"', 'cache-control': 'no-cache' } });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'reval.2', timestamp: 4020.05, encodedDataLength: 90 });
  const [entry] = entries;
  check('a revalidation Chrome reports as a 200 with its 304 in ExtraInfo is the 304 that was on the wire, with the body', () => {
    assert.deepEqual([entry.response.status, entry.response.statusText], [304, 'Not Modified']);
    assert.equal(entry.response.content.text, 'body { color: navy }');
    assert.equal(entry.response.content.mimeType, 'text/css');
  });
}

{
  const big = 'x'.repeat(100);
  const { capture, entries } = makeCapture({ maxBodyBytes: 10 }, { '600.1': big });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: '600.1',
    wallTime: 1_756_000_400,
    timestamp: 5000,
    request: { url: 'https://api.example.com/huge.json', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: '600.1',
    response: { status: 200, mimeType: 'application/json', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.dataReceived', {
    requestId: '600.1',
    dataLength: 100,
    encodedDataLength: 100,
  });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: '600.1', timestamp: 5000.1 });
  check('an over-cap body is skipped and says why', () =>
    assert.equal(entries[0].response.content._bodySkipped, 'too-large'));
}

// --- redaction --------------------------------------------------------------
{
  const { capture, entries } = makeCapture({ redactSecrets: true }, { '100.1': '{}' });
  await xhr(capture);
  check('redaction hides cookies both ways', () => {
    assert.equal(entries[0].request.headers.find((h) => h.name === 'cookie').value, '[redacted]');
    assert.equal(entries[0].response.headers.find((h) => h.name === 'set-cookie').value, '[redacted]');
    assert.deepEqual(entries[0].request.cookies, []);
  });
}

// --- netcapture's own secret ------------------------------------------------
//
// A recorded page can send the server's secret: the server's web UI does,
// with every request. Its value never reaches a capture, whatever the
// redaction setting says.
{
  const SECRET = 'nc-secret-0123456789';
  for (const redactSecrets of [false, true]) {
    const { capture, entries } = makeCapture({ redactSecrets }, { '910.1': '{"ok":true}', '910.2': '{}' });
    const sent = { 'X-Netcapture-Secret': SECRET, 'x-netcapture-secret-previous': SECRET, Accept: 'application/json' };
    // A redirect, so the secret also crosses a redirect response, then the
    // request it led to, with the wire headers from both ExtraInfo events.
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: '910.1',
      wallTime: 1_756_000_000,
      timestamp: 9000,
      type: 'Fetch',
      request: { url: 'https://captures.example.test/api/captures', method: 'GET', headers: sent },
    });
    await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', {
      requestId: '910.1',
      headers: { 'x-netcapture-secret': SECRET, accept: 'application/json' },
    });
    await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', {
      requestId: '910.1',
      statusCode: 307,
      headers: { location: '/api/captures/', 'X-Netcapture-Secret': SECRET },
    });
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: '910.1',
      wallTime: 1_756_000_000.1,
      timestamp: 9000.1,
      type: 'Fetch',
      redirectHasExtraInfo: true,
      redirectResponse: {
        status: 307,
        statusText: 'Temporary Redirect',
        mimeType: 'text/plain',
        headers: { Location: '/api/captures/', 'X-Netcapture-Secret': SECRET },
      },
      request: { url: 'https://captures.example.test/api/captures/', method: 'GET', headers: sent },
    });
    await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', {
      requestId: '910.1',
      headers: { 'X-NETCAPTURE-SECRET': SECRET },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: '910.1',
      type: 'Fetch',
      hasExtraInfo: true,
      response: {
        status: 200,
        mimeType: 'application/json',
        headers: { 'content-type': 'application/json', 'x-netcapture-secret-echo': SECRET },
      },
    });
    await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', {
      requestId: '910.1',
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'x-netcapture-secret-echo': SECRET },
    });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: '910.1', timestamp: 9000.2 });
    // And a request with no ExtraInfo at all, whose headers are the ones
    // Chrome reports before sending.
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: '910.2',
      wallTime: 1_756_000_001,
      timestamp: 9001,
      type: 'Fetch',
      request: { url: 'https://captures.example.test/api/captures?view=projects', method: 'GET', headers: sent },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: '910.2',
      type: 'Fetch',
      hasExtraInfo: false,
      response: { status: 200, mimeType: 'application/json', headers: { 'X-Netcapture-Secret': SECRET } },
    });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: '910.2', timestamp: 9001.1 });
    await capture.drain();

    const headers = entries.flatMap((e) => [...e.request.headers, ...e.response.headers]);
    const named = headers.filter((h) => h.name.toLowerCase().includes('x-netcapture-secret'));
    check(`the x-netcapture-secret header is redacted with redaction ${redactSecrets ? 'on' : 'off'}`, () => {
      assert.equal(entries.length, 3);
      // Every place it was sent: both hops' requests and responses (from
      // their ExtraInfo), and the request without ExtraInfo, which has two,
      // and its response.
      assert.equal(named.length, 7, `${named.length} headers named after it`);
      for (const h of named) assert.equal(h.value, '[redacted]', h.name);
    });
    check(`its value appears nowhere in the entries with redaction ${redactSecrets ? 'on' : 'off'}`, () =>
      assert.ok(!JSON.stringify(entries).includes(SECRET)));
    check(`other headers are kept as they were with redaction ${redactSecrets ? 'on' : 'off'}`, () => {
      assert.equal(entries[0].response.redirectURL, '/api/captures/');
      assert.ok(headers.some((h) => h.name.toLowerCase() === 'accept' && h.value === 'application/json'));
    });
  }
}

// --- credential masking -----------------------------------------------------
//
// mask.js has its own tests. These check that the capture applies it to what
// it files, everywhere a login form sent with GET leaves the password, and
// that Mask credentials off records the values as they were sent.

/** One request from requestWillBeSent to loadingFinished, with its wire headers, as Chrome reports it over HTTP/2. */
async function exchange(capture, { id, url, method = 'GET', type = 'Fetch', headers = {}, wire = {}, postData, initiator = { type: 'other' }, loaderId }) {
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: id,
    loaderId,
    frameId: 'F1',
    wallTime: 1_756_000_000,
    timestamp: 2000,
    type,
    initiator,
    request: { url, method, headers, postData, hasPostData: postData != null },
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', { requestId: id, headers: wire });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: id,
    type,
    hasExtraInfo: true,
    response: { status: 200, statusText: 'OK', mimeType: 'text/html', protocol: 'h2', headers: { 'content-type': 'text/html' } },
  });
  await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', { requestId: id, statusCode: 200, headers: { 'content-type': 'text/html' } });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 2000.1, encodedDataLength: 10 });
}

{
  const PASSWORD = 'hunter2-masking';
  const MASKED = '%5Bmasked%3Apassword%5D';
  const welcome = (pw) => `https://blog.example.test/welcome?user=ada&password=${pw}`;
  const form = (pw) => `csrf=c5rf-t0ken&user=ada&password=${pw}&amount=1.50`;
  for (const maskCredentials of [undefined, false]) {
    const { capture, entries, pages } = makeCapture({ maskCredentials }, { 'doc.1': '<p>welcome</p>', 'img.1': 'x', 'post.1': 'ok' });
    // A login form sent with POST, then one sent with GET, whose page loads an image.
    await exchange(capture, {
      id: 'post.1',
      url: 'https://blog.example.test/login',
      method: 'POST',
      type: 'Document',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      wire: {
        ':method': 'POST',
        ':path': '/login',
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(form(PASSWORD).length),
        referer: 'https://blog.example.test/login',
      },
      postData: form(PASSWORD),
    });
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: 'doc.1',
      loaderId: 'doc.1',
      frameId: 'F1',
      wallTime: 1_756_000_001,
      timestamp: 2001,
      type: 'Document',
      initiator: { type: 'other' },
      request: { url: welcome(PASSWORD), method: 'GET', headers: { Referer: 'https://blog.example.test/login' } },
    });
    await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'doc.1', url: welcome(PASSWORD) } });
    await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'doc.1',
      headers: { ':method': 'GET', ':path': `/welcome?user=ada&password=${PASSWORD}`, referer: 'https://blog.example.test/login' },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: 'doc.1',
      type: 'Document',
      hasExtraInfo: true,
      response: { status: 200, statusText: 'OK', mimeType: 'text/html', protocol: 'h2', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', { requestId: 'doc.1', statusCode: 200, headers: { 'content-type': 'text/html' } });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'doc.1', timestamp: 2001.1, encodedDataLength: 14 });
    await exchange(capture, {
      id: 'img.1',
      url: 'https://blog.example.test/image.png',
      type: 'Image',
      headers: { Referer: welcome(PASSWORD) },
      wire: { ':method': 'GET', ':path': '/image.png', referer: welcome(PASSWORD) },
      initiator: { type: 'parser', url: welcome(PASSWORD) },
    });
    const [post, doc, img] = entries;
    const header = (entry, name) => entry.request.headers.find((h) => h.name === name)?.value;
    const label = maskCredentials === false ? 'Mask credentials off' : 'by default';
    if (maskCredentials === false) {
      check(`${label}, the password is recorded as it was sent, and no entry says _masked`, () => {
        assert.equal(post.request.postData.text, form(PASSWORD));
        assert.equal(doc.request.url, welcome(PASSWORD));
        assert.equal(header(doc, ':path'), `/welcome?user=ada&password=${PASSWORD}`);
        assert.equal(header(img, 'referer'), welcome(PASSWORD));
        assert.equal(img._initiator.url, welcome(PASSWORD));
        assert.equal(pages[0].title, welcome(PASSWORD));
        assert.ok(entries.every((e) => !('_masked' in e)));
      });
      continue;
    }
    check(`${label}, the password is nowhere in what the capture files: entries and pages`, () =>
      assert.equal(JSON.stringify({ entries, pages }).includes(PASSWORD), false));
    check(`${label}, the POSTed form is masked in place: its text, params, bodySize and Content-Length`, () => {
      assert.equal(post.request.postData.text, form(MASKED));
      assert.deepEqual(post.request.postData.params.find((p) => p.name === 'password'), { name: 'password', value: '[masked:password]' });
      assert.equal(post.request.bodySize, form(MASKED).length);
      assert.equal(header(post, 'content-length'), String(form(MASKED).length));
      assert.deepEqual(JSON.parse(JSON.stringify(post._masked)), [
        { at: 'body:password', reason: 'password' },
        { at: 'header:content-length', reason: 'length' },
      ]);
    });
    check(`${label}, the GET login is masked in its URL, query string, :path and page title`, () => {
      assert.equal(doc.request.url, welcome(MASKED));
      assert.equal(doc.request.queryString.find((q) => q.name === 'password').value, '[masked:password]');
      assert.equal(header(doc, ':path'), `/welcome?user=ada&password=${MASKED}`);
      assert.equal(pages[0].title, welcome(MASKED));
    });
    check(`${label}, and in the Referer and the initiator of what its page loads`, () => {
      assert.equal(header(img, 'referer'), welcome(MASKED));
      assert.equal(img._initiator.url, welcome(MASKED));
    });
  }
}

{
  // jQuery sends a JSON string as application/x-www-form-urlencoded unless
  // told otherwise, so the params the capture builds hold the whole body as
  // one name.
  const { capture, entries } = makeCapture({}, { 'jq.1': 'ok' });
  const body = '{"username":"ada","password":"hunter2-jq"}';
  const type = 'application/x-www-form-urlencoded; charset=UTF-8';
  await exchange(capture, {
    id: 'jq.1',
    url: 'https://blog.example.test/api/login',
    method: 'POST',
    type: 'XHR',
    headers: { 'Content-Type': type },
    wire: { ':method': 'POST', ':path': '/api/login', 'content-type': type, 'content-length': String(body.length) },
    postData: body,
  });
  const post = entries[0].request.postData;
  const out = '{"username":"ada","password":"[masked:password]"}';
  check('a JSON body sent as urlencoded is masked in its text and in its params, whose name was the body', () => {
    assert.equal(post.text, out);
    assert.deepEqual(JSON.parse(JSON.stringify(post.params)), [{ name: out, value: '' }]);
    assert.equal(JSON.stringify(entries).includes('hunter2-jq'), false);
  });
}

{
  const { capture, entries } = makeCapture();
  const sent = (ts, payloadData, opcode = 1) =>
    capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'mws.1', timestamp: ts, response: { opcode, payloadData } });
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'mws.1', url: 'wss://app.example.test/socket?otp=123456' });
  await capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'mws.1', timestamp: 7000, wallTime: 1_756_000_600, request: { headers: {} } });
  await sent(7001, '{"type":"auth","password":"hunter2-ws","n":12345678901234567890}');
  await capture.handleEvent(TAB, 'Network.webSocketFrameReceived', { requestId: 'mws.1', timestamp: 7002, response: { opcode: 1, payloadData: 'echo:{"password":"hunter2-ws"}' } });
  // Longer than a frame is kept: masked whole, then clipped.
  await sent(7003, JSON.stringify({ pin: '9876', pad: 'x'.repeat(70_000) }));
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'mws.1', timestamp: 7004 });
  const kept = framesOf(entries, 'mws.1');
  const frames = kept.map((m) => m.data);
  check('a frame the page sends is masked as it arrives, its other bytes as they were', () =>
    assert.equal(frames[0], '{"type":"auth","password":"[masked:password]","n":12345678901234567890}'));
  check('frames received are not masked', () => assert.equal(frames[1], 'echo:{"password":"hunter2-ws"}'));
  check('a frame too long to keep is masked whole before it is clipped', () => {
    assert.ok(frames[2].startsWith('{"pin":"[masked:pin]","pad":"xxx'));
    assert.equal(kept[2]._truncated, true);
  });
  check("the socket's segment lists each frame it masked, and its URL; its handshake entry, its URL", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(entries[1]._masked)), [
      { at: 'frame:0:$.password', reason: 'password' },
      { at: 'frame:2:$.pin', reason: 'pin' },
      { at: 'url:otp', reason: 'one-time-code' },
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(entries[0]._masked)), [{ at: 'url:otp', reason: 'one-time-code' }]);
  });
  check("and its URL and query string are masked", () => {
    for (const entry of entries) {
      assert.equal(entry.request.url, 'wss://app.example.test/socket?otp=%5Bmasked%3Aone-time-code%5D');
      assert.deepEqual(entry.request.queryString, [{ name: 'otp', value: '[masked:one-time-code]' }]);
    }
  });
}

// --- value links --------------------------------------------------------------
//
// With Actions on, value links (links.js) are handed every entry, and every
// text frame a page sends, as they were sent, with where masking replaced
// values in them: what a person typed into a credential field is linked to
// where a request sent it, and there only.

{
  const seen = [];
  const links = {
    entry: (entry, places) => seen.push({ kind: 'entry', entry: JSON.parse(JSON.stringify(entry)), places }),
    frame: (frame) => seen.push({ kind: 'frame', ...frame }),
  };
  const entries = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'ok', base64Encoded: false } : {}),
    links,
  });
  await exchange(capture, {
    id: 'ln.1',
    url: 'https://blog.example.test/api/session?password=hunter2-links',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    wire: {},
    postData: '{"user":"ada","password":"hunter2-links"}',
  });
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'lnws.1', url: 'wss://app.example.test/socket?pin=4321' });
  await capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'lnws.1', timestamp: 7000, wallTime: 1_756_000_600, request: { headers: {} } });
  await capture.handleEvent(TAB, 'Network.webSocketFrameReceived', { requestId: 'lnws.1', timestamp: 7000.5, response: { opcode: 1, payloadData: '{"hello":true}' } });
  await capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'lnws.1', timestamp: 7001.25, response: { opcode: 1, payloadData: '{"password":"hunter2-ws-link"}' } });
  await capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'lnws.1', timestamp: 7001.5, response: { opcode: 2, payloadData: 'AAEC' } });
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'lnws.1', timestamp: 7002 });
  check('value links are handed each entry as it was sent, with its request id and tab', () => {
    const [first] = seen;
    assert.equal(first.kind, 'entry');
    assert.equal(first.entry.request.postData.text, '{"user":"ada","password":"hunter2-links"}');
    assert.equal(first.entry.request.url, 'https://blog.example.test/api/session?password=hunter2-links');
    assert.equal(first.entry._requestId, 'ln.1');
    assert.equal(first.entry._tabId, 7);
    assert.equal(entries[0].request.postData.text, '{"user":"ada","password":"[masked:password]"}');
  });
  check('and each text frame the page sends, unmasked, with its index among the frames and when it was sent', () => {
    const frames = seen.filter((s) => s.kind === 'frame');
    assert.deepEqual(frames, [{ kind: 'frame', tabId: 7, req: 'lnws.1', index: 1, text: '{"password":"hunter2-ws-link"}', t: 1_756_000_601_250, places: ['frame:1:$.password'] }]);
    assert.equal(framesOf(entries, 'lnws.1')[1].data, '{"password":"[masked:password]"}');
  });
  check("and the socket's handshake entry, for its URL, once, and none of its segments", () => {
    const sockets = seen.filter((s) => s.kind === 'entry' && s.entry._requestId === 'lnws.1');
    assert.deepEqual(sockets.map((s) => s.entry.request.url), ['wss://app.example.test/socket?pin=4321']);
  });
  check('each with where it was masked: an entry by its _masked places, a frame by its own', () => {
    assert.deepEqual(
      seen.map((s) => [s.kind, s.kind === 'entry' ? s.entry._requestId : s.index, s.places]),
      [
        ['entry', 'ln.1', ['url:password', 'body:$.password']],
        // The first frame says the socket is open: its handshake entry goes out then.
        ['entry', 'lnws.1', ['url:pin']],
        ['frame', 1, ['frame:1:$.password']],
      ],
    );
  });

  const broken = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async () => ({}),
    links: {
      entry: () => {
        throw new Error('links failed');
      },
      frame: () => {
        throw new Error('links failed');
      },
    },
  });
  const warn = console.warn;
  console.warn = () => {};
  await exchange(broken, { id: 'ln.2', url: 'https://blog.example.test/a', wire: {} });
  console.warn = warn;
  check('a failure in value links costs the links, never the entry', () => assert.equal(entries.at(-1)._requestId, 'ln.2'));
}

{
  // The password summer2024 committed, then a search typed as "summer2024
  // vacation photos", whose typeahead asks for summer2024, which the
  // live-value rule masks in its URL: the password links there, masked, and
  // the search, in clear, does not, which would say what the password is.
  const T = 1_756_000_000_000;
  const events = [];
  const linker = new ValueLinker({ emit: (fields) => (events.push(fields), fields), now: () => T + 500 });
  const entries = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'ok', base64Encoded: false } : {}),
    secrets: () => [{ value: 'summer2024', reason: 'password' }],
    links: linker,
  });
  linker.commit({ tab: 7, e: 'pw', t: T - 5000, editAt: T - 6000, field: 'pw', masked: 'password', values: [{ value: 'summer2024', match: 'exact' }] });
  linker.edited(7, 'q', T - 500);
  await exchange(capture, { id: 'ta.1', url: 'https://blog.example.test/api/lookup?q=summer2024' });
  linker.commit({ tab: 7, e: 'search', t: T + 400, editAt: T - 500, field: 'q', values: [{ value: 'summer2024 vacation photos', match: 'exact' }], typed: [{ value: 'summer2024', at: T - 100 }] });
  check('a place the live-value rule masked links the masked value there, never one typed in clear', () => {
    assert.equal(entries[0].request.url, 'https://blog.example.test/api/lookup?q=%5Bmasked%3Apassword%5D');
    assert.deepEqual(events.filter((e) => e.kind === 'link').map((l) => `${l.e} ${l.req} ${l.at} ${l.match} ${l.masked}`), ['pw ta.1 query:q exact password']);
  });
}

// --- the live-value rule -------------------------------------------------------
//
// The values the page agent reported for fields whose value is a credential
// (see page.js), which the capture asks for through `secrets`, are masked
// wherever a request sends them. Those that masked a document's URL are kept
// for the rest of the capture, since what that page loads carries its URL
// as a Referer long after the field's value would be forgotten.

{
  const OTP = '834291';
  const OTP_URL = '%5Bmasked%3Aone-time-code%5D';
  let secrets = [{ value: OTP, reason: 'one-time-code' }];
  const asked = [];
  const make = (overrides = {}) => {
    const entries = [];
    const pages = [];
    const capture = new Capture({
      config: { ...DEFAULTS, ...overrides },
      matches: () => true,
      onEntry: (e) => entries.push(e),
      onPage: (p) => pages.push(p),
      send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'ok', base64Encoded: false } : {}),
      secrets: () => {
        asked.push(secrets);
        return secrets;
      },
    });
    return { capture, entries, pages };
  };
  const { capture, entries, pages } = make();
  await exchange(capture, {
    id: 'v.1',
    url: 'https://blog.example.test/api/verify',
    method: 'POST',
    type: 'Fetch',
    headers: { 'Content-Type': 'application/json', 'X-Verify': OTP },
    wire: { ':method': 'POST', ':path': '/api/verify', 'content-type': 'application/json', 'x-verify': OTP, 'content-length': '18' },
    postData: `{"code":"${OTP}"}`,
  });
  // A GET form whose field name says nothing of the code: the next page's URL holds it.
  const done = `https://blog.example.test/done?c=${OTP}`;
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'd.1',
    loaderId: 'd.1',
    frameId: 'F1',
    wallTime: 1_756_000_002,
    timestamp: 2002,
    type: 'Document',
    initiator: { type: 'other' },
    request: { url: done, method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'd.1', url: done } });
  await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: 'd.1', type: 'Document', response: { status: 200, statusText: 'OK', mimeType: 'text/html', headers: {} } });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'd.1', timestamp: 2002.1, encodedDataLength: 5 });
  const maskedNow = capture.maskUrl(done);
  // The field's value is forgotten: what the page loads after still has its URL.
  secrets = [];
  await exchange(capture, { id: 'i.1', url: 'https://blog.example.test/image.png', type: 'Image', headers: { Referer: done }, wire: { ':method': 'GET', ':path': '/image.png', referer: done }, initiator: { type: 'parser', url: done } });
  const maskedLater = capture.maskUrl(done);
  const [verify, doc, img] = entries;
  const header = (entry, name) => entry.request.headers.find((h) => h.name.toLowerCase() === name)?.value;
  check('a value the page agent reported for a credential field is masked in a body and a header, whatever their names', () => {
    assert.equal(verify.request.postData.text, '{"code":"[masked:one-time-code]"}');
    assert.equal(header(verify, 'x-verify'), '[masked:one-time-code]');
    assert.deepEqual(JSON.parse(JSON.stringify(verify._masked)).map((m) => m.at), ['header:x-verify', 'body:$.code', 'header:content-length']);
  });
  check("in a document's URL and its page's title", () => {
    assert.equal(doc.request.url, `https://blog.example.test/done?c=${OTP_URL}`);
    assert.equal(pages.at(-1).title, `https://blog.example.test/done?c=${OTP_URL}`);
    assert.equal(maskedNow, `https://blog.example.test/done?c=${OTP_URL}`);
  });
  check("and, once it masked a document's URL, in what that page loads after the field is forgotten", () => {
    assert.equal(header(img, 'referer'), `https://blog.example.test/done?c=${OTP_URL}`);
    assert.equal(img._initiator.url, `https://blog.example.test/done?c=${OTP_URL}`);
    assert.equal(maskedLater, `https://blog.example.test/done?c=${OTP_URL}`);
    assert.equal(JSON.stringify({ entries, pages }).includes(OTP), false);
  });
  check('the capture asks for the values when it masks', () => assert.ok(asked.length >= 3, String(asked.length)));

  // A value that masked only a body is not kept.
  secrets = [{ value: 'Tr0ub4dor&3', reason: 'password' }];
  await exchange(capture, { id: 'p.1', url: 'https://blog.example.test/api/session', method: 'POST', headers: { 'Content-Type': 'application/json' }, wire: {}, postData: '{"p":"Tr0ub4dor&3"}' });
  secrets = [];
  await exchange(capture, { id: 'p.2', url: 'https://blog.example.test/api/session', method: 'POST', headers: { 'Content-Type': 'application/json' }, wire: {}, postData: '{"p":"Tr0ub4dor&3"}' });
  check('a value that masked only a body is not kept once it is forgotten', () =>
    assert.deepEqual(entries.slice(-2).map((e) => e.request.postData.text), ['{"p":"[masked:password]"}', '{"p":"Tr0ub4dor&3"}']));

  // A frame the page sends, masked as it arrives, with no page agent to wait for.
  secrets = [{ value: OTP, reason: 'one-time-code' }];
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'lws.1', url: 'wss://app.example.test/socket' });
  await capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'lws.1', timestamp: 7000, wallTime: 1_756_000_600, request: { headers: {} } });
  await capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'lws.1', timestamp: 7001, response: { opcode: 1, payloadData: `{"verify":"${OTP}"}` } });
  secrets = [];
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'lws.1', timestamp: 7002 });
  check('with no page agent to wait for, a frame the page sends is masked by the values known when it arrives', () => {
    const socket = entries.at(-1);
    assert.equal(socket._webSocketMessages[0].data, '{"verify":"[masked:one-time-code]"}');
    assert.deepEqual(JSON.parse(JSON.stringify(socket._masked)), [{ at: 'frame:0:$.verify', reason: 'one-time-code' }]);
  });

  // With Mask credentials off, nothing is masked, nor asked for.
  secrets = [{ value: OTP, reason: 'one-time-code' }];
  const before = asked.length;
  const off = make({ maskCredentials: false });
  await exchange(off.capture, { id: 'o.1', url: `https://blog.example.test/done?c=${OTP}`, method: 'POST', headers: { 'Content-Type': 'application/json' }, wire: { 'x-verify': OTP }, postData: `{"code":"${OTP}"}` });
  check('with Mask credentials off, the values are recorded as sent, and never asked for', () => {
    const [entry] = off.entries;
    assert.equal(entry.request.url, `https://blog.example.test/done?c=${OTP}`);
    assert.equal(entry.request.postData.text, `{"code":"${OTP}"}`);
    assert.equal(asked.length, before);
  });
}

{
  // A password typed into a field cut inside an emoji: half of it, a lone
  // surrogate, which the page sends as U+FFFD, as every browser API writes
  // one. Masking it used to throw: every entry, page and frame the capture
  // masked while the value was live was lost, and so was Stop's drain.
  const TYPED = 'hunter\ud83d2-pw';
  const SENT = encodeURIComponent(TYPED.toWellFormed());
  const PW_URL = '%5Bmasked%3Apassword%5D';
  let secrets = [{ value: TYPED, reason: 'password' }];
  const { capture, entries, pages } = makeCapture({}, { 'ls.1': 'ok', 'ls.2': '<p>done</p>', 'ls.3': 'x' }, { secrets: () => secrets });
  const failed = [];
  const step = (promise) => promise.catch((err) => failed.push(String(err)));
  const warned = [];
  const warn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  await step(exchange(capture, { id: 'ls.1', url: 'https://blog.example.test/api/session', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, wire: {}, postData: `user=ada&k=${SENT}` }));
  // A login form sent with GET: the next page's URL holds it.
  const done = `https://blog.example.test/done?k=${SENT}`;
  await step(capture.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'ls.2', loaderId: 'ls.2', frameId: 'F1', wallTime: 1_756_000_002, timestamp: 2002, type: 'Document', initiator: { type: 'other' }, request: { url: done, method: 'GET', headers: {} } }));
  await step(capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'ls.2', url: done } }));
  await step(capture.handleEvent(TAB, 'Network.responseReceived', { requestId: 'ls.2', type: 'Document', response: { status: 200, statusText: 'OK', mimeType: 'text/html', headers: {} } }));
  await step(capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'ls.2', timestamp: 2002.1, encodedDataLength: 11 }));
  // A frame the page sends over a socket.
  await step(capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'ls.ws', url: 'wss://app.example.test/socket' }));
  await step(capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'ls.ws', timestamp: 7000, wallTime: 1_756_000_600, request: { headers: {} } }));
  await step(capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'ls.ws', timestamp: 7001, response: { opcode: 1, payloadData: JSON.stringify({ k: TYPED.toWellFormed() }) } }));
  await step(capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'ls.ws', timestamp: 7002 }));
  // The field's value is forgotten: what the page loads after still has its URL.
  secrets = [];
  await step(exchange(capture, { id: 'ls.3', url: 'https://blog.example.test/image.png', type: 'Image', headers: { Referer: done }, wire: { referer: done }, initiator: { type: 'parser', url: done } }));
  // Typed again, and sent by a request still in flight at Stop.
  secrets = [{ value: TYPED, reason: 'password' }];
  await step(capture.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'ls.4', frameId: 'F1', wallTime: 1_756_000_004, timestamp: 2004, type: 'Fetch', initiator: { type: 'script' }, request: { url: `https://blog.example.test/api/slow?k=${SENT}`, method: 'GET', headers: {} } }));
  await step(capture.drain());
  console.warn = warn;
  const byId = (id) => entries.find((e) => e._requestId === id);
  const header = (entry, name) => entry?.request.headers.find((h) => h.name.toLowerCase() === name)?.value;
  check('a typed value with a lone surrogate: nothing the capture masks throws, and nothing is lost', () => {
    assert.deepEqual([failed, warned], [[], []]);
    assert.deepEqual(entries.map((e) => e._requestId).sort(), ['ls.1', 'ls.2', 'ls.3', 'ls.4', 'ls.ws', 'ls.ws']);
  });
  check('it is masked where the page sends it as U+FFFD: a body, a document and its page, a frame, and a request still in flight at Stop', () => {
    assert.equal(byId('ls.1')?.request.postData.text, `user=ada&k=${PW_URL}`);
    assert.equal(byId('ls.2')?.request.url, `https://blog.example.test/done?k=${PW_URL}`);
    assert.deepEqual(pages.map((p) => p.title), [`https://blog.example.test/done?k=${PW_URL}`]);
    assert.deepEqual(framesOf(entries, 'ls.ws').map((m) => m.data), ['{"k":"[masked:password]"}']);
    assert.equal(byId('ls.4')?.request.url, `https://blog.example.test/api/slow?k=${PW_URL}`);
  });
  check("and, once it masked the document's URL, in what that page loads after the field is forgotten", () => {
    assert.equal(header(byId('ls.3'), 'referer'), `https://blog.example.test/done?k=${PW_URL}`);
    assert.equal(byId('ls.3')?._initiator.url, `https://blog.example.test/done?k=${PW_URL}`);
    assert.equal(JSON.stringify({ entries, pages }).includes(SENT), false);
  });
}

// --- whichever reaches the worker first ----------------------------------------
//
// The page agent sends a credential's value over its port before the page's
// own listeners can send it, but the debugger reports what the page sends on
// a channel of its own, which can reach the worker first. A frame the page
// sent, a request and a WebSocket's URL are masked once `synced` has
// settled, which background.js settles once the agents have handed over
// every value they sent before it was asked for.

{
  const CODE = '831758';
  const MASKED = '{"code":"[masked:one-time-code]"}';
  let secrets = [];
  // The syncs asked and not answered yet, and whether the agents answer at
  // once, as they do but while their port holds back what they sent.
  const syncs = [];
  let answering = false;
  const entries = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'ok', base64Encoded: false } : {}),
    secrets: () => secrets,
    synced: () => (answering ? Promise.resolve() : new Promise((resolve) => syncs.push(resolve))),
  });
  // What the agent's port delivers: the value, then its answer to the syncs asked, and to those to come.
  const valueArrives = () => {
    secrets = [{ value: CODE, reason: 'one-time-code' }];
    answer();
  };
  const answer = () => {
    answering = true;
    for (const resolve of syncs.splice(0)) resolve();
  };
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
  const socket = async (id, frames) => {
    await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: id, url: 'wss://app.example.test/socket' });
    await capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: id, timestamp: 8000, wallTime: 1_756_000_800, request: { headers: {} } });
    for (const [i, [type, payloadData]] of frames.entries()) {
      const method = type === 'send' ? 'Network.webSocketFrameSent' : 'Network.webSocketFrameReceived';
      await capture.handleEvent(TAB, method, { requestId: id, timestamp: 8001 + i, response: { opcode: 1, payloadData } });
    }
    return capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: id, timestamp: 8010 });
  };
  // Ends once the sync it waits for is answered.
  const post = async (id) => {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      frameId: 'F1',
      wallTime: 1_756_000_800,
      timestamp: 8001,
      type: 'Fetch',
      initiator: { type: 'script' },
      request: { url: 'https://app.example.test/api/sink', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: `{"code":"${CODE}"}`, hasPostData: true },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} } });
    return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 8001.5, encodedDataLength: 2 });
  };
  const long = JSON.stringify({ v: CODE, pad: 'x'.repeat(70_000) });

  // The frame and the request first, then the value.
  const closed = socket('race.1', [['send', `{"code":"${CODE}"}`], ['receive', 'ok'], ['send', long]]);
  const finished = post('race.2');
  await turn();
  const held = entries.length;
  const asked = syncs.length;
  valueArrives();
  await Promise.all([closed, finished]);
  const [segment, request] = [entries.find((e) => e._requestId === 'race.1' && e._segment === 1), entries.find((e) => e._resourceType === 'Fetch')];
  check('a frame and a request that arrive before the value they carry wait for the agents, and leave nothing meanwhile', () => {
    assert.equal(held, 0);
    // The socket's handshake entry, each frame sent, and the request.
    assert.equal(asked, 4);
  });
  check('then the frame is masked by it, the long one whole before it is clipped, each in its place', () => {
    const kept = framesOf(entries, 'race.1');
    const data = kept.map((m) => m.data);
    assert.equal(data[0], MASKED);
    assert.equal(data[1], 'ok');
    assert.ok(data[2].startsWith(`{"v":"[masked:one-time-code]","pad":"xxx`), data[2].slice(0, 40));
    assert.equal(kept[2]._truncated, true);
    assert.deepEqual(JSON.parse(JSON.stringify(segment._masked)), [
      { at: 'frame:0:$.code', reason: 'one-time-code' },
      { at: 'frame:2:$.v', reason: 'one-time-code' },
    ]);
  });
  check('and the request, which ended before it came', () => {
    assert.equal(request.request.postData.text, MASKED);
    assert.equal(JSON.stringify(entries).includes(CODE), false);
  });

  // The value first, then the frame and the request.
  entries.length = 0;
  answering = false;
  secrets = [{ value: CODE, reason: 'one-time-code' }];
  const closedAfter = socket('race.3', [['send', `{"code":"${CODE}"}`]]);
  const finishedAfter = post('race.4');
  await turn();
  answer();
  await Promise.all([closedAfter, finishedAfter]);
  check('a value that arrives first masks them as well', () => {
    assert.equal(framesOf(entries, 'race.3')[0].data, MASKED);
    assert.equal(entries.find((e) => e._resourceType === 'Fetch').request.postData.text, MASKED);
  });

  // A socket opened with the code in its URL and refused at once: it sends
  // no frame, and is closed before the value arrives.
  entries.length = 0;
  answering = false;
  secrets = [];
  const refused = (async () => {
    await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'race.5', url: `wss://app.example.test/verify?code=${CODE}` });
    await capture.handleEvent(TAB, 'Network.webSocketFrameError', { requestId: 'race.5', timestamp: 8020, errorMessage: 'Connection refused' });
    return capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'race.5', timestamp: 8020.1 });
  })();
  await turn();
  const heldRefused = entries.length;
  const askedRefused = syncs.length;
  valueArrives();
  await refused;
  const refusedEntry = entries.find((e) => e._resourceType === 'WebSocket');
  check('a socket that sent no frame, closed before the value its URL carries arrives, waits for the agents too, and its URL is masked by it', () => {
    assert.deepEqual([heldRefused, askedRefused], [0, 1]);
    assert.equal(refusedEntry.request.url, 'wss://app.example.test/verify?code=%5Bmasked%3Aone-time-code%5D');
    assert.equal(JSON.stringify(refusedEntry).includes(CODE), false);
  });

  // With no agent armed in the tab there is nothing to wait for.
  entries.length = 0;
  const now = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async () => ({}),
    secrets: () => secrets,
    synced: () => null,
  });
  await now.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'now.1', url: 'wss://app.example.test/socket' });
  await now.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'now.1', timestamp: 9001, response: { opcode: 1, payloadData: `{"code":"${CODE}"}` } });
  check('with no agent armed in the tab, a frame is masked as it arrives', () =>
    assert.equal(now.sockets.get(now.key(TAB, 'now.1')).seg.messages[0].data, MASKED));
}

// --- value links, once the agents have synced -----------------------------------
//
// What a page sends waits for the agents' sync before it is masked, and value
// links are handed it then, as it was sent, with where masking replaced
// values, by the value the sync brought too. A one-time
// code a page sends the moment its last digit is typed, under names that say
// nothing, before the agent's port delivers it, is linked where it is masked
// once it is committed, and nothing unmasked is filed meanwhile.

{
  const CODE = '518204';
  const FIELD = 'k2m9ax:1';
  const T = 1_756_001_000_000;
  let secrets = [];
  const syncs = [];
  let answering = false;
  const entries = [];
  const seen = [];
  const events = [];
  const linker = new ValueLinker({ emit: (fields) => (events.push(fields), fields), now: () => T + 1000 });
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: () => {},
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'ok', base64Encoded: false } : {}),
    secrets: () => secrets,
    synced: () => (answering ? Promise.resolve() : new Promise((resolve) => syncs.push(resolve))),
    // What capture.js hands the linker, noted on the way: whether it holds the code in clear.
    links: {
      entry: (entry, places) => {
        seen.push(['entry', entry._requestId, JSON.stringify(entry.request).includes(CODE), places]);
        linker.entry(entry, places);
      },
      frame: (frame) => {
        seen.push(['frame', frame.req, frame.index, frame.text.includes(CODE), frame.places]);
        linker.frame(frame);
      },
    },
  });
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

  const socket = (async () => {
    await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'vls.1', url: 'wss://app.example.test/socket' });
    await capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'vls.1', timestamp: 9000, wallTime: T / 1000, request: { headers: {} } });
    await capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'vls.1', timestamp: 9000.5, response: { opcode: 1, payloadData: `{"n":"${CODE}"}` } });
    return capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'vls.1', timestamp: 9002 });
  })();
  const request = (async () => {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: 'vls.2',
      frameId: 'F1',
      wallTime: (T + 600) / 1000,
      timestamp: 9000.6,
      type: 'Fetch',
      initiator: { type: 'script' },
      request: { url: 'https://app.example.test/api/check', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: `{"n":"${CODE}"}`, hasPostData: true },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: 'vls.2', type: 'Fetch', response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} } });
    return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'vls.2', timestamp: 9000.7, encodedDataLength: 2 });
  })();
  await turn();
  const before = { seen: seen.length, entries: entries.length };

  // The agent's port delivers the code typed, which begins its edit, then its answer.
  secrets = [{ value: CODE, reason: 'one-time-code' }];
  linker.edited(7, FIELD, T);
  answering = true;
  for (const resolve of syncs.splice(0)) resolve();
  await Promise.all([socket, request]);

  check('value links are handed nothing a page sent until the agents have synced, as nothing is masked or filed', () =>
    assert.deepEqual(before, { seen: 0, entries: 0 }));
  check('then the frame and the request, each unmasked, with where it was masked, by the value the sync brought', () => {
    const of = (req) => seen.filter((s) => s[1] === req);
    // The socket's handshake entry, for its URL, and its frame.
    assert.deepEqual(of('vls.1').filter((s) => s[0] === 'frame'), [['frame', 'vls.1', 0, true, ['frame:0:$.n']]]);
    assert.deepEqual(of('vls.1').filter((s) => s[0] === 'entry'), [['entry', 'vls.1', false, []]]);
    assert.deepEqual(of('vls.2'), [['entry', 'vls.2', true, ['body:$.n']]]);
  });
  check('and nothing unmasked was filed', () => {
    // The socket's handshake entry and its segment, and the request.
    assert.equal(entries.length, 3);
    assert.equal(JSON.stringify(entries).includes(CODE), false);
  });

  // The code committed, as the agent commits an edit after its last input.
  linker.commit({ tab: 7, e: 'e1', t: T + 900, editAt: T, field: FIELD, values: [{ value: CODE, match: 'exact' }], masked: 'one-time-code' });
  check('a code committed after is linked where each was masked, and no link holds it', () => {
    const made = events.filter((e) => e.kind === 'link').map((l) => [l.req, l.at, l.match, l.masked]);
    assert.deepEqual(made.sort(), [
      ['vls.1', 'ws:0:$.n', 'exact', 'one-time-code'],
      ['vls.2', 'body:$.n', 'exact', 'one-time-code'],
    ]);
    assert.equal(JSON.stringify(events).includes(CODE), false);
  });
}

// --- netcapture's own server ------------------------------------------------
//
// Nothing on the origin of the server the capture uploads to is recorded: not
// its pages, which send the secret with every request (and the application's
// /api/reveal returns it in a body), not a frame of it in another page, and
// not a request another page makes to it. Header redaction cannot reach a
// body, so these are dropped whole.
{
  const SERVER = 'https://captures.example.test';
  const { capture, entries, pages } = makeCapture(
    // Settings keep the address as typed; an address with a path still names
    // the server by its origin.
    { serverBase: `${SERVER}/netcapture` },
    { S1: '<p>captures</p>', S2: '{"projects":[]}', P1: '<p>shop</p>', P2: '{"ok":true}', P5: 'body{}' },
  );
  const request = (id, url, { type = 'Fetch', documentURL = url, frameId = 'F1' } = {}) =>
    capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      loaderId: type === 'Document' ? id : undefined,
      frameId,
      documentURL,
      wallTime: 1_756_000_900,
      timestamp: 9100,
      type,
      request: { url, method: 'GET', headers: { 'x-netcapture-secret': 'nc-secret-0123456789' } },
    });
  const finish = async (id, mimeType = 'application/json') => {
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: id,
      response: { status: 200, mimeType, headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 9100.1 });
  };

  // A recorded page, which then embeds the server's page in a frame, sends a
  // request to the server's API, and opens a WebSocket to it.
  await request('P1', 'https://shop.example.test/', { type: 'Document' });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'P1', url: 'https://shop.example.test/' } });
  await finish('P1', 'text/html');
  await capture.handleEvent(TAB, 'Page.loadEventFired', { timestamp: 9100.5 });
  await request('P2', 'https://shop.example.test/api/cart');
  await finish('P2');
  await request('P3', `${SERVER}/captures`, { type: 'Document', frameId: 'F2' });
  await finish('P3', 'text/html');
  // What the server's frame loads from elsewhere is its own too.
  await request('P4', 'https://cdn.example.test/ui.js', { type: 'Script', documentURL: `${SERVER}/captures`, frameId: 'F2' });
  await finish('P4', 'text/javascript');
  await request('P5', 'https://shop.example.test/app.css', { type: 'Stylesheet' });
  await finish('P5', 'text/css');
  await request('P6', `${SERVER}/api/ingest`, { documentURL: 'https://shop.example.test/' });
  await finish('P6');
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'P7', url: 'wss://captures.example.test/socket' });
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'P7', timestamp: 9101 });
  // The same host on another port or scheme is another origin, and recorded.
  await request('P8', 'https://captures.example.test:8443/api/other');
  await finish('P8');
  const shopTimings = structuredClone(pages.at(-1).pageTimings);

  // Then the tab goes to the server, and the server's page calls its API.
  await request('S1', `${SERVER}/captures`, { type: 'Document' });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'S1', url: `${SERVER}/captures` } });
  await finish('S1', 'text/html');
  await capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 9102 });
  await capture.handleEvent(TAB, 'Page.loadEventFired', { timestamp: 9103 });
  await request('S2', `${SERVER}/api/captures?view=projects`);
  await finish('S2');
  await capture.drain();

  const urls = entries.map((e) => e.request.url);
  check("a request to the server's origin is not recorded, from any page", () =>
    assert.deepEqual(urls.filter((u) => u.startsWith(SERVER + '/')), []));
  check("nor is anything a frame from the server's origin loads", () =>
    assert.ok(!urls.includes('https://cdn.example.test/ui.js')));
  check("nor a WebSocket to the server's origin", () => assert.ok(!urls.some((u) => u.startsWith('wss:'))));
  check('the page around them is recorded as before', () =>
    assert.deepEqual(urls, [
      'https://shop.example.test/',
      'https://shop.example.test/api/cart',
      'https://shop.example.test/app.css',
      'https://captures.example.test:8443/api/other',
    ]));
  check("a navigation to the server's origin opens no page", () =>
    assert.deepEqual([...new Set(pages.map((p) => p.title))], ['https://shop.example.test/']));
  check("and the server's page timings do not land on the page before it", () =>
    assert.deepEqual(pages.at(-1).pageTimings, shopTimings));
  check('the dropped requests are counted as filtered', () => assert.equal(capture.stats.dropped, 5));
}

{
  // The origin the server shows its snapshot viewer from, when it names one
  // (design 4.2): every check above that the server's origin passes holds
  // for it too, once it is added to the capture's origins.
  const SERVER = 'https://captures.example.test';
  const VIEW = 'https://view.example.test:8443';
  const { capture, entries, pages } = makeCapture({ serverBase: SERVER }, { V1: '<p>page</p>', V2: '<p>a snapshot</p>', V5: 'body{}', V6: '{"ok":true}' });
  const before = capture.onServer(`${VIEW}/view/t/s/a`);
  const added = capture.addServerOrigin(VIEW);
  const again = capture.addServerOrigin(VIEW);
  const refused = ['https://view.example.test:8443/', 'https://view.example.test:8443/view', 'https://u:p@other.example.test', 'ftp://other.example.test', 'other.example.test', '', null, undefined, 42, {}].filter((value) => capture.addServerOrigin(value));
  const request = (id, url, { type = 'Fetch', documentURL = url, frameId = 'F1' } = {}) =>
    capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      loaderId: type === 'Document' ? id : undefined,
      frameId,
      documentURL,
      wallTime: 1_756_000_900,
      timestamp: 9100,
      type,
      request: { url, method: 'GET', headers: {} },
    });
  const finish = async (id, mimeType = 'application/json') => {
    await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: id, response: { status: 200, mimeType, headers: {} } });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 9100.1 });
  };
  await request('V1', 'https://shop.example.test/', { type: 'Document' });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'V1', url: 'https://shop.example.test/' } });
  await finish('V1', 'text/html');
  // A frame of the viewer in a recorded page, what it loads, a request to it, and a WebSocket to it.
  await request('V2', `${VIEW}/view/token/s/abc`, { type: 'Document', frameId: 'F2' });
  await finish('V2', 'text/html');
  await request('V3', `${VIEW}/view/token/w/https/shop.example.test/app.css`, { type: 'Stylesheet', documentURL: `${VIEW}/view/token/s/abc`, frameId: 'F2' });
  await finish('V3', 'text/css');
  await request('V4', 'https://cdn.example.test/loaded-by-the-frame.png', { type: 'Image', documentURL: `${VIEW}/view/token/s/abc`, frameId: 'F2' });
  await finish('V4', 'image/png');
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'V7', url: 'wss://view.example.test:8443/socket' });
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'V7', timestamp: 9101 });
  // The same host on another port is another origin, and recorded.
  await request('V6', 'https://view.example.test/api/other');
  await finish('V6');
  await request('V5', 'https://shop.example.test/app.css', { type: 'Stylesheet' });
  await finish('V5', 'text/css');
  // Then the tab goes there.
  await request('V8', `${VIEW}/view/token/s/abc`, { type: 'Document' });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'V8', url: `${VIEW}/view/token/s/abc` } });
  await finish('V8', 'text/html');
  await capture.drain();

  check('a view origin is on the server once it is added, and not before', () => {
    assert.equal(before, false);
    assert.equal(added, true);
    assert.equal(capture.onServer(`${VIEW}/view/t/s/a`), true);
    assert.equal(capture.onServer(`${SERVER}/captures`), true);
    assert.equal(capture.onServer('https://view.example.test/'), false);
    assert.equal(capture.onServer('http://view.example.test:8443/'), false);
    assert.deepEqual([...capture.serverOrigins], [SERVER, VIEW]);
  });
  check('adding one known says it is not new, and what is not an http(s) origin is not added', () => {
    assert.equal(again, false);
    assert.deepEqual(refused, []);
  });
  check("no request, frame, resource or WebSocket of the view origin is recorded, nor what its frame loads from elsewhere, and the page around them is", () =>
    assert.deepEqual(entries.map((e) => e.request.url), ['https://shop.example.test/', 'https://view.example.test/api/other', 'https://shop.example.test/app.css']));
  check('a navigation to the view origin opens no page', () => assert.deepEqual([...new Set(pages.map((p) => p.title))], ['https://shop.example.test/']));
}

{
  // An origin learnt once the capture has been recording: a request under
  // way there, a socket and a page's later timing are not handed on, and the
  // caller can tell which pages it opened.
  const VIEW = 'https://view.example.test';
  const { capture, entries, pages } = makeCapture({ serverBase: 'https://captures.example.test' }, { L1: '<p>a snapshot</p>', L2: '{"a":1}', L3: '{"b":2}' });
  const document = `${VIEW}/view/token/s/abc`;
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'L1', loaderId: 'L1', frameId: 'F1', documentURL: document, wallTime: 1_756_000_900, timestamp: 9100, type: 'Document', request: { url: document, method: 'GET', headers: {} } });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'L1', url: document } });
  const opened = pages.length;
  await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: 'L1', response: { status: 200, mimeType: 'text/html', headers: {} } });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'L2', frameId: 'F1', documentURL: document, wallTime: 1_756_000_900, timestamp: 9100, type: 'Fetch', request: { url: `${VIEW}/view/token/b/x`, method: 'GET', headers: {} } });
  await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: 'L2', response: { status: 200, mimeType: 'application/json', headers: {} } });
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'L4', url: 'wss://view.example.test/socket' });
  const statsBefore = { ...capture.stats };
  const added = capture.addServerOrigin(VIEW);
  const onServer = [...capture.pagesOnServer()];
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'L1', timestamp: 9100.1 });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'L2', timestamp: 9100.1 });
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'L4', timestamp: 9101 });
  await capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 9102 });
  const pagesAfter = pages.length;
  await capture.drain();
  check('a request or a socket under way on an origin added meanwhile is not kept, nor counted, and its body goes back to the budget', () => {
    assert.equal(added, true);
    assert.deepEqual(entries.map((e) => e.request.url), []);
    assert.equal(capture.stats.entries, statsBefore.entries);
    assert.equal(capture.filing.size, 0);
  });
  check('a page opened there says which it was, and files nothing more', () => {
    assert.equal(onServer.length, 1);
    assert.equal(pages.at(-1)?.id, onServer[0]);
    assert.equal(pagesAfter, opened);
  });
}

{
  // No server configured: nothing is taken for one.
  const { capture, entries } = makeCapture({ serverBase: '' });
  await xhr(capture, { id: '920.1', url: 'https://captures.example.test/api/captures' });
  check('without a server address, no origin is left out', () => assert.equal(entries.length, 1));
}

// --- filters ----------------------------------------------------------------
{
  const { capture, entries } = makeCapture({ matches: (url) => url.includes('keepme') });
  await xhr(capture, { id: '700.1', url: 'https://ads.example/pixel' });
  check('a filtered-out request never becomes an entry', () => assert.equal(entries.length, 0));
}

// --- pages ------------------------------------------------------------------
{
  const { capture, entries, pages } = makeCapture({}, { '800.1': 'ok' });
  await capture.handleEvent(TAB, 'Page.frameNavigated', {
    frame: { id: 'F1', url: 'https://app.example.test/orders' },
  });
  await capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6000 });
  await capture.handleEvent(TAB, 'Page.loadEventFired', { timestamp: 6001.2 });
  await xhr(capture, { id: '800.1' });
  check('a top-level navigation opens a page', () => {
    assert.match(pages[0].id, /^page_\w+_1$/);
    assert.equal(pages[0].title, 'https://app.example.test/orders');
  });
  check('page timings land on the re-emitted page', () => {
    const last = pages[pages.length - 1];
    assert.equal(last.id, pages[0].id);
    assert.equal(Math.round(last.pageTimings.onLoad), 1200);
  });
  const before = pages.length;
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F2', parentId: 'F1', url: 'x' } });
  check('sub-frames do not open pages', () => assert.equal(pages.length, before));
  check('entries are tied to the page they happened on', () =>
    assert.equal(entries[0].pageref, pages[0].id));
}

{
  // A navigation: Chrome reports the document's request and response before
  // Page.frameNavigated creates the page it loads. The request id is the
  // navigation's loader id.
  const { capture, entries, pages } = makeCapture({}, { L1: '<p>1</p>', L2: '<p>2</p>' });
  const navigate = async (id, path) => {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      loaderId: id,
      frameId: 'F1',
      wallTime: 1_756_000_800,
      timestamp: 8100,
      type: 'Document',
      request: { url: `https://app.example.test${path}`, method: 'GET', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: id,
      type: 'Document',
      response: { status: 200, mimeType: 'text/html', headers: {} },
    });
    await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: id, url: `https://app.example.test${path}` } });
    await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 8100.2 });
  };
  await navigate('L1', '/first');
  // A request of the first page still in flight when the second navigation commits.
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'c00.1',
    wallTime: 1_756_000_801,
    timestamp: 8101,
    request: { url: 'https://app.example.test/poll', method: 'GET', headers: {} },
  });
  await navigate('L2', '/second');
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'c00.1', timestamp: 8102 });
  const doc = (path) => entries.find((e) => e.request.url.endsWith(path));

  check("a navigation's document is filed under the page it loads, from the first one on", () => {
    assert.equal(pages.length, 2);
    assert.equal(doc('/first').pageref, pages[0].id);
    assert.equal(doc('/second').pageref, pages[1].id);
  });
  check('a request the previous page made stays under that page', () =>
    assert.equal(doc('/poll').pageref, pages[0].id));
}

{
  // The document is requested at 9000 s, answered and committed later, and
  // the page then fires DOMContentLoaded and load.
  const { capture, entries, pages } = makeCapture({}, { L3: '<p>3</p>' });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'L3',
    loaderId: 'L3',
    frameId: 'F1',
    wallTime: 1_756_000_900,
    timestamp: 9000,
    type: 'Document',
    request: { url: 'https://app.example.test/slow', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: 'L3',
    type: 'Document',
    response: { status: 200, mimeType: 'text/html', headers: {} },
  });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'L3', url: 'https://app.example.test/slow' } });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'L3', timestamp: 9000.5 });
  await capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 9000.6 });
  await capture.handleEvent(TAB, 'Page.loadEventFired', { timestamp: 9001 });
  const page = pages.at(-1);

  check("a navigation's page starts when its document was requested, not after its response", () => {
    assert.equal(page.startedDateTime, new Date(1_756_000_900_000).toISOString());
    assert.equal(entries[0].pageref, page.id);
    assert.ok(entries[0].startedDateTime >= page.startedDateTime);
  });
  check('and its load timings count from then', () => {
    assert.equal(Math.round(page.pageTimings.onContentLoad), 600);
    assert.equal(Math.round(page.pageTimings.onLoad), 1000);
  });
}

// --- page ids across a worker restart ---------------------------------------
{
  // A restarted worker resumes the capture with a new Capture, and the server
  // keeps the last page per id, so two of them must not hand out the same id.
  const first = makeCapture();
  const second = makeCapture();
  const nav = { frame: { id: 'F1', url: 'https://app.example.test/orders' } };
  await first.capture.handleEvent(TAB, 'Page.frameNavigated', nav);
  await second.capture.handleEvent(TAB, 'Page.frameNavigated', nav);
  check('a resumed recorder does not reuse page ids', () =>
    assert.notEqual(first.pages[0].id, second.pages[0].id));
}

// --- the pages of tabs open at Start ----------------------------------------
{
  // A tab open when recording starts loaded its page before; it gets a page
  // at once, marked _baseline, with its document's title, and what it
  // requests from then on is filed under it.
  const { capture, entries, pages, tabs } = makeCapture({ serverBase: 'https://captures.example.test' }, { 'base.1': '{}' });
  tabs.set(7, { url: 'https://app.example.test/orders', title: 'Orders – Acme Shop' });
  tabs.set(8, { url: 'https://app.example.test/plain', title: 'https://app.example.test/plain' });
  tabs.set(9, { url: 'https://app.example.test/session?user=jane&password=hunter22', title: '' });
  tabs.set(10, { url: 'about:blank', title: '' });
  tabs.set(11, { url: '', title: '' });
  tabs.set(12, { url: 'https://captures.example.test/captures', title: 'netcapture' });
  const before = Date.now();
  const opened = [];
  for (const tabId of [7, 8, 9, 10, 11, 12, 13]) opened.push(await capture.baseline(tabId));
  await xhr(capture, { id: 'base.1' });
  const byTab = (tabId) => pages.find((p) => p._tabId === tabId);

  check('a tab open at Start gets a page at once, marked _baseline, titled with its document', () => {
    const page = byTab(7);
    assert.match(page.id, /^page_\w+_\d+$/);
    assert.equal(page._baseline, true);
    assert.equal(page.title, 'Orders – Acme Shop');
    assert.ok(Date.parse(page.startedDateTime) >= before - 1 && Date.parse(page.startedDateTime) <= Date.now());
    assert.deepEqual(page.pageTimings, { onContentLoad: -1, onLoad: -1 });
  });
  check('and what it requests after that is filed under it', () => assert.equal(entries[0].pageref, byTab(7).id));
  check('a document with no title of its own is titled with its URL, masked', () => {
    assert.equal(byTab(8).title, 'https://app.example.test/plain');
    assert.equal(byTab(9).title, 'https://app.example.test/session?user=jane&password=%5Bmasked%3Apassword%5D');
  });
  check('an empty tab, a tab on the netcapture server and one that cannot be read get none', () => {
    assert.deepEqual(pages.map((p) => p._tabId), [7, 8, 9]);
    assert.deepEqual(opened.map((p) => p?._tabId ?? null), [7, 8, 9, null, null, null, null]);
  });

  // The debugger reported a navigation before the tab was read: that page is the tab's.
  const raced = makeCapture();
  let answer;
  raced.capture.tabInfo = () => new Promise((resolve) => (answer = resolve));
  const pending = raced.capture.baseline(7);
  await raced.capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', url: 'https://app.example.test/next' } });
  answer({ url: 'https://app.example.test/next', title: 'Next' });
  await pending;
  await raced.capture.baseline(7);
  check('a tab whose navigation opened its page meanwhile gets no other', () =>
    assert.deepEqual(raced.pages.map((p) => [p.title, p._baseline ?? false]), [['https://app.example.test/next', false]]));
}

// --- the URL filters and pages ------------------------------------------------
{
  // Never record URLs matching mail.example.com, with every tab: a webmail
  // tab is open at Start, and navigates on; another tab loads a document
  // the filters let through. A document the exclude filter leaves out has
  // nothing of it in the capture's pages, its URL nor its title: a tab open
  // at Start on one gets no page, and one loaded since an untitled page.
  const never = (url) => url.includes('mail.example.com');
  const { capture, pages, entries, tabs } = makeCapture({ matches: (url) => !never(url) }, { 'cdn.1': '{}' }, { excluded: never });
  tabs.set(7, { url: 'https://mail.example.com/inbox', title: 'Inbox (3) - alice@example.com - Mail' });
  const opened = await capture.baseline(7);
  tabs.set(7, { url: 'https://mail.example.com/msg/42', title: 'Re: your bank PIN reset - Mail' });
  await capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'M1', url: 'https://mail.example.com/msg/42' } });
  await capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 7000 });
  await xhr(capture, { id: 'cdn.1', url: 'https://cdn.example.test/avatar.json' });
  const other = { tabId: 8 };
  tabs.set(8, { url: 'https://app.example.test/orders', title: 'Orders – Acme Shop' });
  await capture.handleEvent(other, 'Page.frameNavigated', { frame: { id: 'G1', loaderId: 'A1', url: 'https://app.example.test/orders' } });
  await capture.handleEvent(other, 'Page.domContentEventFired', { timestamp: 7001 });
  check('a tab open at Start on a URL the exclude filter leaves out gets no page, and nothing of its document is recorded', () => {
    assert.equal(opened, null);
    assert.ok(!/mail\.example\.com|Inbox|alice|PIN/.test(JSON.stringify(pages)), JSON.stringify(pages));
  });
  check('a navigation to one opens an untitled page, which what its tab requests after is filed under', () => {
    const latest = [...new Map(pages.map((p) => [p.id, p])).values()];
    assert.deepEqual(latest.map((p) => [p._tabId, p.title]), [[7, ''], [8, 'Orders – Acme Shop']]);
    assert.equal(entries[0].pageref, latest[0].id);
    assert.ok(latest[0].pageTimings.onContentLoad >= 0);
  });

  // Only record URLs matching acme-shop: the include filter filters
  // requests, so a navigation it leaves out still opens the page its tab's
  // requests are filed under, titled with its URL; nothing of the
  // document's own is read, nor is a page made at Start for a tab it leaves
  // out, whose document the capture would not have recorded.
  const only = (url) => url.includes('acme-shop');
  let reads = 0;
  const narrowed = makeCapture({ matches: only }, {}, { tabInfo: async (tabId) => (reads++, narrowed.tabs.get(tabId) ?? null) });
  narrowed.tabs.set(7, { url: 'https://mail.example.com/inbox', title: 'Inbox (3) - alice@example.com - Mail' });
  narrowed.tabs.set(9, { url: 'https://acme-shop.example.test/cart', title: 'Cart – Acme Shop' });
  const outside = await narrowed.capture.baseline(7);
  const inside = await narrowed.capture.baseline(9);
  const readsAtStart = reads;
  narrowed.tabs.set(7, { url: 'https://mail.example.com/msg/42', title: 'Re: your bank PIN reset - Mail' });
  await narrowed.capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'M2', url: 'https://mail.example.com/msg/42' } });
  await narrowed.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 7100 });
  check('with an include filter, a tab open at Start whose URL it leaves out gets no page, and one whose URL it keeps does', () => {
    assert.equal(outside, null);
    assert.equal(inside?.title, 'Cart – Acme Shop');
  });
  check("a navigation it leaves out opens a page titled with its URL, and its document's title is not read", () => {
    const latest = [...new Map(narrowed.pages.map((p) => [p.id, p])).values()];
    assert.deepEqual(latest.map((p) => [p._tabId, p.title]), [[9, 'Cart – Acme Shop'], [7, 'https://mail.example.com/msg/42']]);
    assert.equal(reads, readsAtStart);
    assert.ok(!/Inbox|alice|PIN/.test(JSON.stringify(narrowed.pages)), JSON.stringify(narrowed.pages));
  });
}

// --- page titles ------------------------------------------------------------
{
  // A page is titled with its document's title once its head has been read,
  // at DOMContentLoaded, as chrome.tabs.get gives it; until then with its URL.
  const navigate = async (capture, url, extra = {}) =>
    capture.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: `L-${url}`, url }, ...extra });
  const last = (pages) => pages.at(-1);

  const titled = makeCapture();
  titled.tabs.set(7, { url: 'https://app.example.test/orders#open', title: 'Orders – Acme Shop' });
  await navigate(titled.capture, 'https://app.example.test/orders');
  const before = structuredClone(titled.pages);
  await titled.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6000 });
  const atContentLoad = structuredClone(last(titled.pages));
  await titled.capture.handleEvent(TAB, 'Page.loadEventFired', { timestamp: 6001.2 });
  check('a page is titled with its URL until its document has been read', () =>
    assert.deepEqual(before.map((p) => p.title), ['https://app.example.test/orders']));
  check("then with its document's title, re-emitted under the same id at DOMContentLoaded", () => {
    assert.equal(atContentLoad.id, before[0].id);
    assert.equal(atContentLoad.title, 'Orders – Acme Shop');
    assert.ok(atContentLoad.pageTimings.onContentLoad >= 0);
  });
  check('which the load timing after it keeps', () => {
    assert.equal(last(titled.pages).title, 'Orders – Acme Shop');
    assert.ok(last(titled.pages).pageTimings.onLoad >= 0);
  });

  // Chrome titles a document without a title with its URL, with or without
  // the scheme: that is no title, and the URL stays.
  const untitled = makeCapture();
  for (const [i, title] of ['https://app.example.test/plain', 'app.example.test/plain', ''].entries()) {
    untitled.tabs.set(7, { url: 'https://app.example.test/plain', title });
    await navigate(untitled.capture, 'https://app.example.test/plain', { frame: { id: 'F1', loaderId: `P${i}`, url: 'https://app.example.test/plain' } });
    await untitled.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6100 + i });
  }
  check('a document with no title of its own leaves its page titled with its URL', () =>
    assert.deepEqual([...new Set(untitled.pages.map((p) => p.title))], ['https://app.example.test/plain']));

  // The tab shows another document by the time it is read.
  const moved = makeCapture();
  moved.tabs.set(7, { url: 'https://app.example.test/next', title: 'Next' });
  await navigate(moved.capture, 'https://app.example.test/first');
  await moved.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6200 });
  check('a title the tab shows for another document is not taken', () => assert.equal(last(moved.pages).title, 'https://app.example.test/first'));

  // Masked as a URL is: the credentials of a query string in it, and
  // nothing else of its text; with masking off, as it is.
  const masked = makeCapture();
  masked.tabs.set(7, { url: 'https://app.example.test/session', title: 'Session ?user=jane&password=hunter22' });
  await navigate(masked.capture, 'https://app.example.test/session');
  await masked.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6300 });
  const clear = makeCapture({ maskCredentials: false });
  clear.tabs.set(7, { url: 'https://app.example.test/session', title: 'Session ?user=jane&password=hunter22' });
  await navigate(clear.capture, 'https://app.example.test/session');
  await clear.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6300 });
  check('a title is masked like a URL', () => {
    assert.equal(last(masked.pages).title, 'Session ?user=jane&password=%5Bmasked%3Apassword%5D');
    assert.ok(!JSON.stringify(masked.pages).includes('hunter22'));
  });
  check('and kept as it is with Mask credentials off', () => assert.equal(last(clear.pages).title, 'Session ?user=jane&password=hunter22'));

  const long = makeCapture();
  long.tabs.set(7, { url: 'https://app.example.test/long', title: 'T'.repeat(5000) });
  await navigate(long.capture, 'https://app.example.test/long');
  await long.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6400 });
  check('a long title is clipped, as a navigate event clips it', () => assert.equal(last(long.pages).title, 'T'.repeat(300)));

  // A page restored from the back/forward cache fires no DOMContentLoaded:
  // it has its title already.
  const restored = makeCapture();
  restored.tabs.set(7, { url: 'https://app.example.test/orders', title: 'Orders – Acme Shop' });
  await navigate(restored.capture, 'https://app.example.test/orders', { type: 'BackForwardCacheRestore' });
  check('a page restored from the back/forward cache is titled at once', () => assert.equal(last(restored.pages).title, 'Orders – Acme Shop'));

  // A read of the tab that is never answered holds nothing up.
  const stuck = makeCapture({}, {}, { tabInfo: () => new Promise(() => {}), tabReadMs: 50 });
  await navigate(stuck.capture, 'https://app.example.test/stuck');
  const t0 = Date.now();
  await stuck.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6500 });
  const waited = Date.now() - t0;
  check('a read of the tab that is never answered is given up, and the page keeps its URL', () => {
    assert.ok(waited < 1000, `${waited} ms`);
    assert.equal(last(stuck.pages).title, 'https://app.example.test/stuck');
    assert.ok(last(stuck.pages).pageTimings.onContentLoad >= 0);
  });

  // Chrome titles an untitled document with its URL as it shows URLs: no
  // http://, no user name and password, its escapes of UTF-8 and of spaces
  // decoded. These are the titles headless Chrome gives untitled pages at
  // these URLs. Each is no title, and the page keeps its URL, masked.
  const shown = [
    ['http://localhost:3000/verify?otp=482913&note=a%20b', 'localhost:3000/verify?otp=482913&note=a b', 'http://localhost:3000/verify?otp=%5Bmasked%3Aone-time-code%5D&note=a%20b'],
    ['http://localhost:3000/login?user=a&password=p%C3%A4ss%21word', 'localhost:3000/login?user=a&password=päss%21word', 'http://localhost:3000/login?user=a&password=%5Bmasked%3Apassword%5D'],
    ['http://localhost:3000/caf%C3%A9/login?password=hunter22', 'localhost:3000/café/login?password=hunter22', 'http://localhost:3000/caf%C3%A9/login?password=%5Bmasked%3Apassword%5D'],
    ['http://jane:pw@app.example.test:8080/session?pin=4321', 'app.example.test:8080/session?pin=4321', 'http://jane:%5Bmasked%3Apassword%5D@app.example.test:8080/session?pin=%5Bmasked%3Apin%5D'],
  ];
  for (const [i, [url, title, masked]] of shown.entries()) {
    const shownAs = makeCapture();
    shownAs.tabs.set(7, { url, title });
    await navigate(shownAs.capture, url, { frame: { id: 'F1', loaderId: `S${i}`, url } });
    await shownAs.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6700 + i });
    const opened = makeCapture();
    opened.tabs.set(7, { url, title });
    await opened.capture.baseline(7);
    check(`an untitled page Chrome titles "${title}" keeps its URL, masked, at a navigation and at Start`, () => {
      assert.deepEqual([...new Set(shownAs.pages.map((p) => p.title))], [masked]);
      assert.equal(opened.pages[0].title, masked);
      // Every field but the id, which holds no URL, only a random tag of 8
      // hex digits: one tag in about 13,000 has 4321 in it.
      const pages = [...shownAs.pages, ...opened.pages];
      assert.ok(pages.every((p) => /^page_[0-9a-f]{8}_\d+$/.test(p.id)), JSON.stringify(pages.map((p) => p.id)));
      assert.ok(!/482913|päss|p%C3%A4ss|hunter22|4321/.test(JSON.stringify(pages.map(({ id, ...page }) => page))));
    });
  }

  // A title of a document's own that begins with a host and a port, which a
  // URL masker would read as a scheme, is masked as a URL is all the same.
  const hosted = makeCapture();
  hosted.tabs.set(7, { url: 'http://localhost:3000/reset?step=2', title: 'localhost:3000/reset?step=2&password=hunter22' });
  await navigate(hosted.capture, 'http://localhost:3000/reset?step=2');
  await hosted.capture.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 6800 });
  check('a title that begins with a host and a port has the credentials of its query masked', () => {
    assert.equal(last(hosted.pages).title, 'localhost:3000/reset?step=2&password=%5Bmasked%3Apassword%5D');
  });

  // An out-of-process frame's DOMContentLoaded is its own, and reads nothing.
  let reads = 0;
  const framed = makeCapture({}, {}, { tabInfo: async () => (reads++, { url: 'https://app.example.test/x', title: 'X' }) });
  await navigate(framed.capture, 'https://app.example.test/x');
  await framed.capture.handleEvent({ tabId: 7, sessionId: 'S-frame' }, 'Page.domContentEventFired', { timestamp: 6600 });
  check("a frame's DOMContentLoaded reads no title", () => assert.equal(reads, 0));
}

// --- titles: a document's own, or its URL as Chrome shows it ------------------
{
  const own = (url, title) => documentTitle({ url, title });
  check('Chrome titles an untitled document with its URL as it shows URLs, which is no title', () => {
    assert.equal(own('https://app.example.test/plain', 'https://app.example.test/plain'), null);
    assert.equal(own('https://app.example.test/plain', 'app.example.test/plain'), null);
    assert.equal(own('https://app.example.test/p?q=%C3%A4#top', 'https://app.example.test/p?q=ä'), null);
    assert.equal(own('http://localhost:3000/', 'localhost:3000'), null);
    assert.equal(own('http://xn--caf-dma.example.test/menu', 'café.example.test/menu'), null);
    assert.equal(own('http://example.test/%D7%A9%D7%9C%D7%95%D7%9D?otp=123456', '\u202aexample.test/שלום?otp=123456\u202c'), null);
    assert.equal(own('https://app.example.test/', ''), null);
  });
  check('a title of its own is one, also one that is a URL other than the tab\'s', () => {
    assert.equal(own('https://app.example.test/orders', 'Orders – Acme Shop'), 'Orders – Acme Shop');
    assert.equal(own('http://localhost:3000/a', 'localhost:3000/b'), 'localhost:3000/b');
    assert.equal(own('https://app.example.test/a', 'Admin'), 'Admin');
  });
  const mask = globalThis.netcaptureMask.maskUrl;
  check('a title is masked as a URL, whatever reads as a scheme at its start', () => {
    assert.equal(maskTitle('Session ?user=jane&password=hunter22', mask), 'Session ?user=jane&password=%5Bmasked%3Apassword%5D');
    assert.equal(maskTitle('https://app.example.test/?password=hunter22', mask), 'https://app.example.test/?password=%5Bmasked%3Apassword%5D');
    assert.equal(maskTitle('app.example.test:8080/x?otp=482913', mask), 'app.example.test:8080/x?otp=%5Bmasked%3Aone-time-code%5D');
    assert.equal(maskTitle('Error: see ?password=hunter22', mask), 'Error: see ?password=%5Bmasked%3Apassword%5D');
    assert.equal(maskTitle('Orders – Acme Shop', mask), 'Orders – Acme Shop');
    assert.equal(maskTitle('localhost:3000/x?password=hunter22', (url) => url), 'localhost:3000/x?password=hunter22');
  });
}

// --- live channels: WebSockets ----------------------------------------------
//
// A WebSocket is recorded as it happens: a handshake entry (_segment 0) when
// its handshake completes, with the headers Chrome reports for it, then
// segments of its frames (_segment 1, 2, ...), each from where the one before
// ended. Readers concatenate them by _requestId (cli/lib/normalise.mjs).


/** A socket's handshake, as Chrome reports it: the request it sends, then the response it got. */
async function handshake(capture, id, { url = 'wss://chat.example.test/socket', ts = 7000, wall = 1_756_000_600, response = true, source = TAB } = {}) {
  await capture.handleEvent(source, 'Network.webSocketCreated', { requestId: id, url });
  await capture.handleEvent(source, 'Network.webSocketWillSendHandshakeRequest', {
    requestId: id,
    timestamp: ts,
    wallTime: wall,
    request: {
      headers: {
        Upgrade: 'websocket',
        Origin: 'https://chat.example.test',
        Cookie: 'session=abc123',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'x-netcapture-secret': 'leaked',
      },
    },
  });
  if (!response) return;
  await capture.handleEvent(source, 'Network.webSocketHandshakeResponseReceived', {
    requestId: id,
    timestamp: ts + 0.04,
    response: {
      status: 101,
      statusText: 'Switching Protocols',
      headers: { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Accept': 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=', 'Set-Cookie': 'seen=1; Path=/' },
    },
  });
}
const frame = (capture, id, type, ts, payloadData, opcode = 1) =>
  capture.handleEvent(TAB, type === 'send' ? 'Network.webSocketFrameSent' : 'Network.webSocketFrameReceived', {
    requestId: id,
    timestamp: ts,
    response: { opcode, payloadData },
  });
const header = (list, name) => list.find((h) => h.name.toLowerCase() === name)?.value;

{
  const { capture, entries } = makeCapture();
  await handshake(capture, '900.1');
  const atHandshake = structuredClone(entries);
  await frame(capture, '900.1', 'send', 7001, 'hello');
  await frame(capture, '900.1', 'receive', 7002, 'hi');
  const beforeClose = entries.length;
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '900.1', timestamp: 7003 });
  const [shake, segment] = entries;

  check("a socket's handshake entry goes out once its handshake completes, before any frame", () => {
    assert.equal(atHandshake.length, 1);
    assert.equal(atHandshake[0]._segment, 0);
    assert.equal(beforeClose, 1);
  });
  check('with status 101 and the headers of the handshake as Chrome reported them', () => {
    assert.equal(shake.response.status, 101);
    assert.equal(shake.response.statusText, 'Switching Protocols');
    assert.equal(header(shake.request.headers, 'sec-websocket-key'), 'dGhlIHNhbXBsZSBub25jZQ==');
    assert.equal(header(shake.request.headers, 'origin'), 'https://chat.example.test');
    assert.equal(header(shake.response.headers, 'sec-websocket-accept'), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
    assert.deepEqual(shake.request.cookies, [{ name: 'session', value: 'abc123' }]);
    assert.equal(shake.response.cookies[0]?.name, 'seen');
  });
  check('the netcapture secret header of a handshake is redacted, whatever the settings', () =>
    assert.equal(header(shake.request.headers, 'x-netcapture-secret'), '[redacted]'));
  check('the handshake entry starts at the handshake and lasts until its response', () => {
    assert.equal(shake.startedDateTime, new Date(1_756_000_600_000).toISOString());
    assert.equal(Math.round(shake.time), 40);
    assert.equal(shake.timings.wait, shake.time);
    assert.equal(shake._webSocketMessages, undefined);
  });
  check('every entry of a socket carries its request id and type', () =>
    assert.deepEqual(entries.map((e) => [e._requestId, e._resourceType, e._segment]), [['900.1', 'WebSocket', 0], ['900.1', 'WebSocket', 1]]));
  check('a segment carries the frames since, from the end of the handshake to the close', () => {
    assert.deepEqual(segment._webSocketMessages.map((m) => [m.type, m.data]), [['send', 'hello'], ['receive', 'hi']]);
    assert.equal(segment.startedDateTime, new Date(1_756_000_600_040).toISOString());
    assert.equal(Math.round(segment.time), 2960);
    assert.equal(segment.timings.receive, segment.time);
  });
  check('a segment repeats the URL, method and status, with no headers', () => {
    assert.deepEqual([segment.request.method, segment.request.url, segment.response.status], ['GET', 'wss://chat.example.test/socket', 101]);
    assert.deepEqual([segment.request.headers, segment.response.headers], [[], []]);
  });
  check('frame times are wall-clock seconds, as in DevTools HAR exports', () =>
    assert.deepEqual(segment._webSocketMessages.map((m) => m.time), [1_756_000_601, 1_756_000_602]));
}

{
  // Redact cookies and auth headers covers the handshake's too.
  const { capture, entries } = makeCapture({ redactSecrets: true });
  await handshake(capture, '900.2');
  check("with redaction on, a handshake's cookies are redacted both ways", () => {
    assert.equal(header(entries[0].request.headers, 'cookie'), '[redacted]');
    assert.equal(header(entries[0].response.headers, 'set-cookie'), '[redacted]');
    assert.deepEqual([entries[0].request.cookies, entries[0].response.cookies], [[], []]);
  });
}

{
  // A segment goes out after so many frames, so many bytes, or so long after
  // its first frame; the limits are small here.
  const segments = { ms: 60, bytes: 100, frames: 3, frameBytes: 65_536 };
  const byCount = makeCapture({}, {}, { segments });
  await handshake(byCount.capture, 'cnt.1');
  for (let i = 0; i < 5; i++) await frame(byCount.capture, 'cnt.1', 'receive', 7001 + i, `f${i}`);
  const afterFive = byCount.entries.length;
  await byCount.capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'cnt.1', timestamp: 7010 });
  check('a segment goes out once it holds as many frames as the limit', () => {
    assert.equal(afterFive, 2);
    assert.deepEqual(segmentsOf(byCount.entries, 'cnt.1').map((e) => (e._webSocketMessages ?? []).map((m) => m.data)), [[], ['f0', 'f1', 'f2'], ['f3', 'f4']]);
  });
  check('and each starts where the one before ended, the last at the close', () => {
    const [shake, first, second] = segmentsOf(byCount.entries, 'cnt.1');
    const end = (e) => Date.parse(e.startedDateTime) + e.time;
    assert.ok(Math.abs(end(shake) - Date.parse(first.startedDateTime)) <= 1);
    assert.ok(Math.abs(end(first) - Date.parse(second.startedDateTime)) <= 1);
    assert.equal(end(first), Date.parse(new Date(1_756_000_603_000).toISOString()));
    assert.ok(Math.abs(end(second) - 1_756_000_610_000) <= 1);
  });
  check('segments are numbered in order', () => assert.deepEqual(segmentsOf(byCount.entries, 'cnt.1').map((e) => e._segment), [0, 1, 2]));

  const bySize = makeCapture({}, {}, { segments });
  await handshake(bySize.capture, 'size.1');
  await frame(bySize.capture, 'size.1', 'receive', 7001, 'x'.repeat(60));
  const one = bySize.entries.length;
  await frame(bySize.capture, 'size.1', 'receive', 7002, 'y'.repeat(60));
  check('or once its frames reach the byte limit', () => {
    assert.equal(one, 1);
    assert.equal(bySize.entries.length, 2);
    assert.equal(bySize.entries[1]._webSocketMessages.length, 2);
  });

  const byTime = makeCapture({}, {}, { segments });
  await handshake(byTime.capture, 'time.1');
  await frame(byTime.capture, 'time.1', 'receive', 7001, 'tick');
  const before = byTime.entries.length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  const after = byTime.entries.length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  check('or so long after its first frame, even with no frame after it', () => {
    assert.equal(before, 1);
    assert.equal(after, 2);
    assert.deepEqual(byTime.entries[1]._webSocketMessages.map((m) => m.data), ['tick']);
  });
  check('ending at its last frame; no segment goes out with nothing in it while the socket is open', () => {
    assert.equal(byTime.entries.length, 2);
    assert.equal(Date.parse(byTime.entries[1].startedDateTime) + byTime.entries[1].time, 1_756_000_601_000);
  });
  await byTime.capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'time.1', timestamp: 7005 });
  check('the close still sends a last segment, empty, which says when the socket closed', () => {
    const last = byTime.entries.at(-1);
    assert.deepEqual([last._segment, last._webSocketMessages], [2, []]);
    assert.equal(Date.parse(last.startedDateTime) + last.time, 1_756_000_605_000);
  });
}

{
  // A frame larger than a frame is kept is clipped, and says so, rather than
  // having text appended to it, which broke a binary frame's base64.
  const { capture, entries } = makeCapture();
  await handshake(capture, 'big.1');
  const binary = Buffer.alloc(100_000, 7).toString('base64');
  await frame(capture, 'big.1', 'receive', 7001, 'x'.repeat(70_000));
  await frame(capture, 'big.1', 'receive', 7002, '中'.repeat(30_000));
  await frame(capture, 'big.1', 'receive', 7003, binary, 2);
  await frame(capture, 'big.1', 'receive', 7004, 'small');
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'big.1', timestamp: 7005 });
  const [ascii, wide, bin, small] = framesOf(entries, 'big.1');
  check('a text frame over 65,536 bytes is clipped to them, marked _truncated with its length in bytes', () => {
    assert.equal(ascii.data, 'x'.repeat(65_536));
    assert.deepEqual([ascii._truncated, ascii._bytes], [true, 70_000]);
    assert.ok(!ascii.data.includes('[truncated]'));
  });
  check('a text frame is clipped between characters, never inside one', () => {
    assert.equal(wide.data, '中'.repeat(21_845));
    assert.ok(Buffer.byteLength(wide.data) <= 65_536);
    assert.deepEqual([wide._truncated, wide._bytes], [true, 90_000]);
  });
  check("a binary frame's base64 is clipped to whole bytes, and still decodes", () => {
    assert.equal(bin.data.length % 4, 0);
    const bytes = Buffer.from(bin.data, 'base64');
    assert.ok(bytes.length <= 65_536 && bytes.length > 65_000, String(bytes.length));
    assert.ok(bytes.every((b) => b === 7));
    assert.equal(bin.data, binary.slice(0, bin.data.length));
    assert.deepEqual([bin._truncated, bin._bytes], [true, 100_000]);
  });
  check('a frame that fits is kept whole, with no mark', () => {
    assert.equal(small.data, 'small');
    assert.equal('_truncated' in small || '_bytes' in small, false);
  });
}

{
  // A socket that never got as far as its handshake (blocked, or failed to
  // connect) has no wall time to anchor it.
  const { capture, entries } = makeCapture();
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: '901.1', url: 'wss://chat.example.test/socket' });
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '901.1', timestamp: 7100 });
  check('a socket closed before its handshake is one entry, of status 0 and a duration of 0', () => {
    assert.equal(entries.length, 1);
    assert.deepEqual([entries[0]._segment, entries[0].response.status, entries[0].time], [0, 0, 0]);
  });
}

{
  // A connection that fails before its handshake is sent: Chrome reports the
  // failure as a frame error, then the close, on the monotonic clock alone.
  const { capture, entries } = makeCapture();
  await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: '902.1', url: 'wss://chat.example.test/socket' });
  const before = Date.now() / 1000;
  await capture.handleEvent(TAB, 'Network.webSocketFrameError', {
    requestId: '902.1',
    timestamp: 84_512.3,
    errorMessage: 'Error in connection establishment: net::ERR_NAME_NOT_RESOLVED',
  });
  const after = Date.now() / 1000;
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '902.1', timestamp: 84_512.4 });
  check('a socket that failed before its handshake is one entry, of status 0, with the error', () => {
    assert.equal(entries.length, 1);
    assert.deepEqual([entries[0]._segment, entries[0].response.status], [0, 0]);
    assert.equal(entries[0]._error, 'Error in connection establishment: net::ERR_NAME_NOT_RESOLVED');
  });
  check('its error frame is at a wall-clock time', () => {
    const [error] = entries[0]._webSocketMessages;
    assert.equal(error.type, 'error');
    assert.ok(error.time >= before && error.time <= after, `${error.time} is not between ${before} and ${after}`);
  });
  check('and it lasts 0', () => assert.equal(entries[0].time, 0));
}

{
  // A handshake Chrome refuses quotes the server's response headers in its
  // error as they were sent: here terminal escapes, which `_error`, Chrome's
  // own words, leaves out, and the error frame keeps.
  const { capture, entries } = makeCapture();
  const quoted =
    "Error during WebSocket handshake: 'Sec-WebSocket-Protocol' header value '\u001b[31mEVIL\u001b]0;pwned\u0007' in response does not match any of sent values";
  await handshake(capture, '903.1', { response: false });
  await capture.handleEvent(TAB, 'Network.webSocketFrameError', { requestId: '903.1', timestamp: 7000.1, errorMessage: quoted });
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '903.1', timestamp: 7000.2 });
  check("a handshake's error is Chrome's message up to the first value it quotes, which the error frame keeps", () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].response.status, 0);
    assert.equal(entries[0]._error, 'Error during WebSocket handshake');
    assert.equal(entries[0]._webSocketMessages[0].data, quoted);
  });

  const unquoted = makeCapture();
  await handshake(unquoted.capture, '903.2', { response: false });
  const said = (message) => unquoted.capture.handleEvent(TAB, 'Network.webSocketFrameError', { requestId: '903.2', timestamp: 7000.1, errorMessage: message });
  await said('Error during WebSocket handshake: Unexpected response code: 403');
  await unquoted.capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '903.2', timestamp: 7000.2 });
  const controls = makeCapture();
  await handshake(controls.capture, '903.3', { response: false });
  await controls.capture.handleEvent(TAB, 'Network.webSocketFrameError', { requestId: '903.3', timestamp: 7000.1, errorMessage: `Error during WebSocket handshake: Invalid status line \u001b]52;c;${'A'.repeat(400)}\u0007` });
  await controls.capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '903.3', timestamp: 7000.2 });
  const long = makeCapture();
  await handshake(long.capture, '903.4', { response: false });
  await long.capture.handleEvent(TAB, 'Network.webSocketFrameError', { requestId: '903.4', timestamp: 7000.1, errorMessage: `Error during WebSocket handshake: ${'x'.repeat(500)}` });
  await long.capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '903.4', timestamp: 7000.2 });
  check('one that quotes nothing is kept whole, up to 200 characters; one with a control character, up to the colon before it', () => {
    assert.equal(unquoted.entries[0]._error, 'Error during WebSocket handshake: Unexpected response code: 403');
    assert.equal(long.entries[0]._error, `Error during WebSocket handshake: ${'x'.repeat(200 - 34)}`);
    assert.equal(controls.entries[0]._error, 'Error during WebSocket handshake');
  });
}

{
  // Chrome reported no handshake response, but frames came: the socket is open.
  const { capture, entries } = makeCapture();
  await handshake(capture, '904.1', { response: false });
  await frame(capture, '904.1', 'receive', 7000.5, 'welcome');
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: '904.1', timestamp: 7001 });
  check('a socket whose frames come before any handshake response gets its handshake entry at the first, as 101', () => {
    assert.deepEqual(entries.map((e) => [e._segment, e.response.status]), [[0, 101], [1, 101]]);
    assert.equal(header(entries[0].request.headers, 'sec-websocket-key'), 'dGhlIHNhbXBsZSBub25jZQ==');
    assert.deepEqual(entries[0].response.headers, []);
    assert.deepEqual(framesOf(entries, '904.1').map((m) => m.data), ['welcome']);
  });
}

{
  // A socket still open when the recording stops: Stop sends its last
  // segment, ending at Stop. Its frames must fall within the time it lasted.
  const open = async (capture) => {
    await handshake(capture, '903.1');
    await frame(capture, '903.1', 'receive', 7000.51, 'tick');
  };
  const span = (entries) => {
    const all = segmentsOf(entries, '903.1');
    const start = Date.parse(all[0].startedDateTime);
    const end = Math.max(...all.map((e) => Date.parse(e.startedDateTime) + e.time));
    return { start, end, frames: framesOf(entries, '903.1') };
  };
  const within = ({ start, end, frames }) => frames.every((m) => m.time * 1000 >= start - 1 && m.time * 1000 <= end + 1);

  const stopped = makeCapture();
  await open(stopped.capture);
  await stopped.capture.drain({ endedAt: 1_756_000_602_000 });
  check('a socket still open at Stop lasts until Stop', () => {
    const { start, end } = span(stopped.entries);
    assert.equal(Math.round(end - start), 2000);
    assert.equal(stopped.entries.at(-1).timings.receive, stopped.entries.at(-1).time);
  });
  check('and its frames fall within that time', () => assert.ok(within(span(stopped.entries))));

  // The wall clock and Chrome's monotonic clock can disagree by a little.
  const skewed = makeCapture();
  await open(skewed.capture);
  await skewed.capture.drain({ endedAt: 1_756_000_600_200 });
  check('a socket open at Stop never ends before its last frame', () => {
    const s = span(skewed.entries);
    assert.equal(Math.round(s.end - s.start), 510);
    assert.ok(within(s));
  });

  const shaking = makeCapture();
  await handshake(shaking.capture, '905.1', { response: false });
  await shaking.capture.drain({ endedAt: 1_756_000_602_000 });
  check('a socket still in its handshake at Stop is one entry, of status 0, still in flight', () => {
    assert.deepEqual(shaking.entries.map((e) => [e._segment, e.response.status, e._error]), [[0, 0, 'still in flight when the recording stopped']]);
  });
}

{
  // A binary frame counts towards its segment's size as it is kept: its
  // base64 clipped at whole bytes, 87,380 characters of 65,536 bytes.
  const { capture, entries } = makeCapture({}, {}, { segments: { ms: 10_000, bytes: 150_000, frames: 500, frameBytes: 65_536 } });
  await handshake(capture, 'bin.1');
  const big = Buffer.alloc(100_000, 7).toString('base64');
  await frame(capture, 'bin.1', 'receive', 7001, big, 2);
  const afterOne = entries.length;
  await frame(capture, 'bin.1', 'receive', 7002, big, 2);
  check('binary frames fill a segment by the size of the base64 they keep', () => {
    assert.equal(afterOne, 1);
    assert.deepEqual(entries.map((e) => [e._segment, e._webSocketMessages?.map((m) => m.data.length)]), [[0, undefined], [1, [87_380, 87_380]]]);
  });
}

{
  // Frames are masked and linked as they arrive; a segment's _masked names
  // its own frames, by their place in it.
  const seen = [];
  const { capture, entries } = makeCapture({}, {}, {
    segments: { ms: 10_000, bytes: 262_144, frames: 2, frameBytes: 65_536 },
    links: { entry: (e, places) => seen.push(['entry', e._requestId, places]), frame: (f) => seen.push(['frame', f.index, f.places]) },
  });
  await handshake(capture, 'm.1', { url: 'wss://chat.example.test/socket?otp=123456' });
  await frame(capture, 'm.1', 'send', 7001, '{"hello":1}');
  await frame(capture, 'm.1', 'receive', 7002, '{"ok":1}');
  await frame(capture, 'm.1', 'send', 7003, '{"password":"hunter2-seg"}');
  await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'm.1', timestamp: 7004 });
  const [, first, second] = entries;
  check("a segment's _masked names the frames by their place in that segment, and its URL", () => {
    assert.deepEqual(JSON.parse(JSON.stringify(second._masked)), [{ at: 'frame:0:$.password', reason: 'password' }, { at: 'url:otp', reason: 'one-time-code' }]);
    assert.equal(second._webSocketMessages[0].data, '{"password":"[masked:password]"}');
    assert.deepEqual(JSON.parse(JSON.stringify(first._masked)), [{ at: 'url:otp', reason: 'one-time-code' }]);
  });
  check("value links are handed the handshake entry once, and each frame by its place among the socket's frames", () =>
    assert.deepEqual(seen, [
      ['entry', 'm.1', ['url:otp']],
      ['frame', 0, []],
      ['frame', 2, ['frame:2:$.password']],
    ]));
  check('every entry of the socket has its URL masked', () => assert.ok(entries.every((e) => e.request.url === 'wss://chat.example.test/socket?otp=%5Bmasked%3Aone-time-code%5D')));
}

// --- live channels: server-sent events ---------------------------------------
//
// An EventSource's stream is a live channel too: its request, with the
// response's headers, is its handshake entry once the response has come,
// and the messages Chrome reports (Network.eventSourceMessageReceived) go
// out in segments, in _eventSourceMessages. 1.0.1 dropped the messages.

/** An EventSource's request and its response, as Chrome reports them; the ExtraInfo `late` comes after the messages. */
async function stream(capture, id, { status = 200, mimeType = 'text/event-stream', late = false } = {}) {
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: id,
    loaderId: 'L-sse',
    frameId: 'F1',
    wallTime: 1_756_000_800,
    timestamp: 8000,
    type: 'EventSource',
    initiator: { type: 'script' },
    request: { url: `https://app.example.test/api/stream?id=${id}`, method: 'GET', headers: { Accept: 'text/event-stream' } },
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', { requestId: id, headers: { accept: 'text/event-stream', cookie: 'session=abc123' } });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: id,
    type: 'EventSource',
    timestamp: 8000.05,
    hasExtraInfo: true,
    response: { status, statusText: status === 200 ? 'OK' : 'Error', mimeType, protocol: 'http/1.1', headers: { 'content-type': mimeType } },
  });
  const extra = () =>
    capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', { requestId: id, statusCode: status, headers: { 'content-type': mimeType, 'cache-control': 'no-store' } });
  if (!late) await extra();
  return extra;
}
const message = (capture, id, ts, i, data = JSON.stringify({ i })) =>
  capture.handleEvent(TAB, 'Network.eventSourceMessageReceived', { requestId: id, timestamp: ts, eventName: 'tick', eventId: String(i), data });

{
  const { capture, entries } = makeCapture({}, { 'sse.1': 'id: 0\ndata: never read\n\n' });
  const reads = [];
  const send = capture.send;
  capture.send = async (target, method, params) => (method === 'Network.getResponseBody' && reads.push(params.requestId), send(target, method, params));
  await stream(capture, 'sse.1');
  const atResponse = entries.length;
  for (let i = 0; i < 3; i++) await message(capture, 'sse.1', 8001 + i, i);
  const beforeClose = entries.length;
  // The page closes it: Chrome reports the request as failed, aborted.
  await capture.handleEvent(TAB, 'Network.loadingFailed', { requestId: 'sse.1', timestamp: 8004, errorText: 'net::ERR_ABORTED', canceled: true });
  const [shake, segment] = entries;

  check("an event stream's request is its handshake entry, filed once the response has come, before any message", () => {
    assert.deepEqual([atResponse, beforeClose], [1, 1]);
    assert.deepEqual([shake._segment, shake._resourceType, shake.response.status], [0, 'EventSource', 200]);
  });
  check('with the headers on the wire, cookies included, and no body, which is in the segments', () => {
    assert.equal(header(shake.request.headers, 'cookie'), 'session=abc123');
    assert.equal(header(shake.response.headers, 'cache-control'), 'no-store');
    assert.equal(shake.response.content.mimeType, 'text/event-stream');
    assert.equal(shake.response.content.text, undefined);
    assert.equal(shake.response.content._bodySkipped, undefined);
    assert.deepEqual(reads, []);
  });
  check('lasting from the request to its response', () => {
    assert.equal(shake.startedDateTime, new Date(1_756_000_800_000).toISOString());
    assert.equal(Math.round(shake.time), 50);
  });
  check('its messages go out in a segment, with their names, ids and data, at wall-clock times', () => {
    assert.deepEqual(segment._eventSourceMessages, [0, 1, 2].map((i) => ({ time: 1_756_000_801 + i, eventName: 'tick', eventId: String(i), data: JSON.stringify({ i }) })));
    assert.equal(segment._webSocketMessages, undefined);
    assert.deepEqual([segment._segment, segment._resourceType, segment._requestId, segment.response.status], [1, 'EventSource', 'sse.1', 200]);
  });
  check('the last ends when the stream did, with why', () => {
    assert.equal(segment.startedDateTime, new Date(1_756_000_800_050).toISOString());
    assert.equal(Math.round(segment.time), 3950);
    assert.equal(segment._error, 'net::ERR_ABORTED');
    assert.equal(entries.length, 2);
  });
}

{
  // The server ends the stream; segments by count; a long message.
  const { capture, entries } = makeCapture({}, {}, { segments: { ms: 10_000, bytes: 262_144, frames: 2, frameBytes: 16 } });
  await stream(capture, 'sse.2');
  for (let i = 0; i < 3; i++) await message(capture, 'sse.2', 8001 + i, i);
  await message(capture, 'sse.2', 8004, 3, 'x'.repeat(40));
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'sse.2', timestamp: 8005, encodedDataLength: 400 });
  check("an event stream's messages go out in segments, as a WebSocket's frames do", () =>
    assert.deepEqual(segmentsOf(entries, 'sse.2').map((e) => [e._segment, (e._eventSourceMessages ?? []).map((m) => m.eventId)]), [[0, []], [1, ['0', '1']], [2, ['2', '3']], [3, []]]));
  check('a stream the server ended has a last segment with no error', () => assert.equal(entries.at(-1)._error, undefined));
  check('a message longer than a frame is kept is clipped, and says so', () => {
    const long = framesOf(entries, 'sse.2', '_eventSourceMessages').at(-1);
    assert.deepEqual([long.data, long._truncated, long._bytes], ['x'.repeat(16), true, 40]);
  });
}

{
  // Messages before the response's ExtraInfo: the handshake entry waits
  // for it, and the messages wait for the handshake entry.
  const { capture, entries } = makeCapture({}, {}, { segments: { ms: 10_000, bytes: 262_144, frames: 2, frameBytes: 65_536 } });
  const extra = await stream(capture, 'sse.3', { late: true });
  for (let i = 0; i < 3; i++) await message(capture, 'sse.3', 8001 + i, i);
  const waiting = entries.length;
  await extra();
  await capture.drain({ endedAt: 1_756_000_810_000 });
  check("a stream's handshake entry waits for its wire headers, and its messages for it", () => {
    assert.equal(waiting, 0);
    assert.deepEqual(entries.map((e) => e._segment), [0, 1, 2]);
    assert.equal(header(entries[0].response.headers, 'cache-control'), 'no-store');
  });
  check('a stream open at Stop has its last segment end at Stop', () => {
    const last = entries.at(-1);
    assert.equal(Date.parse(last.startedDateTime) + last.time, 1_756_000_810_000);
    assert.deepEqual(framesOf(entries, 'sse.3', '_eventSourceMessages').map((m) => m.eventId), ['0', '1', '2']);
  });
}

{
  // An EventSource whose response is no event stream is a request as any other.
  const { capture, entries } = makeCapture({}, { 'sse.4': 'gone' });
  await stream(capture, 'sse.4', { status: 503, mimeType: 'text/plain' });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'sse.4', timestamp: 8000.1, encodedDataLength: 4 });
  check('an EventSource refused by its server is one entry, with its body', () => {
    assert.equal(entries.length, 1);
    assert.deepEqual([entries[0]._segment, entries[0].response.status, entries[0].response.content.text], [undefined, 503, 'gone']);
  });
}

// --- live channels, while the page agents sync -------------------------------
//
// A frame the page sent waits for the agents' sync before it is masked
// (agentsSynced()), and so does the URL of a channel's handshake entry: a
// segment that falls due meanwhile, by its count, its size or its timer,
// goes out once its frames are masked, and every entry of a channel goes out
// in order, its handshake entry first.
{
  const CODE = '274913';
  let secrets = [];
  const syncs = [];
  const answer = () => {
    secrets = [{ value: CODE, reason: 'one-time-code' }];
    for (const resolve of syncs.splice(0)) resolve();
  };
  const turn = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
  const syncing = () => ({ secrets: () => secrets, synced: () => new Promise((resolve) => syncs.push(resolve)) });

  // By count: two frames make a segment, the first of them sent with the code.
  const counted = makeCapture({}, {}, { ...syncing(), segments: { ms: 10_000, bytes: 262_144, frames: 2, frameBytes: 65_536 } });
  // Its handshake event settles once its entry is filed, which waits for the agents.
  const shaken = handshake(counted.capture, 'sync.1', { url: `wss://chat.example.test/socket?c=${CODE}` });
  await turn();
  await frame(counted.capture, 'sync.1', 'send', 7001, `{"n":"${CODE}"}`);
  await frame(counted.capture, 'sync.1', 'receive', 7002, '{"ok":true}');
  await frame(counted.capture, 'sync.1', 'receive', 7003, '{"ok":2}');
  await turn();
  const heldCounted = counted.entries.length;
  answer();
  await turn();
  const closed = counted.capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'sync.1', timestamp: 7004 });
  await turn();
  answer();
  await Promise.all([shaken, closed]);
  check('a segment due by its count while a frame in it waits for the agents goes out once it is masked, after the handshake entry', () => {
    assert.equal(heldCounted, 0);
    assert.deepEqual(counted.entries.map((e) => e._segment), [0, 1, 2]);
    assert.deepEqual(framesOf(counted.entries, 'sync.1').map((m) => m.data), ['{"n":"[masked:one-time-code]"}', '{"ok":true}', '{"ok":2}']);
    assert.deepEqual(JSON.parse(JSON.stringify(counted.entries[1]._masked)), [
      { at: 'frame:0:$.n', reason: 'one-time-code' },
      { at: 'url:c', reason: 'one-time-code' },
    ]);
    assert.equal(JSON.stringify(counted.entries).includes(CODE), false);
  });
  check("and each of its segments repeats the URL as its handshake entry masked it", () =>
    assert.ok(counted.entries.every((e) => e.request.url === 'wss://chat.example.test/socket?c=%5Bmasked%3Aone-time-code%5D'), counted.entries.map((e) => e.request.url).join(' ')));

  // By its timer.
  secrets = [];
  const timed = makeCapture({}, {}, { ...syncing(), segments: { ms: 20, bytes: 262_144, frames: 500, frameBytes: 65_536 } });
  const timedShaken = handshake(timed.capture, 'sync.2');
  await turn();
  answer();
  await timedShaken;
  secrets = [];
  await frame(timed.capture, 'sync.2', 'send', 7001, `{"n":"${CODE}"}`);
  await turn(60);
  const heldTimed = timed.entries.map((e) => e._segment);
  answer();
  await turn();
  check("a segment due by its timer while a frame in it waits for the agents goes out once it is masked", () => {
    assert.deepEqual(heldTimed, [0]);
    assert.deepEqual(timed.entries.map((e) => e._segment), [0, 1]);
    assert.equal(timed.entries[1]._webSocketMessages[0].data, '{"n":"[masked:one-time-code]"}');
  });
  await timed.capture.drain({ endedAt: 1_756_000_610_000 });
  check('Stop sends the last segment after it', () => assert.deepEqual(timed.entries.map((e) => e._segment), [0, 1, 2]));

  // An event stream whose URL carries the code, which ends before the agents answer.
  secrets = [];
  const streamed = makeCapture({}, {}, { ...syncing(), segments: { ms: 10_000, bytes: 262_144, frames: 2, frameBytes: 65_536 } });
  await streamed.capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'sync.3',
    wallTime: 1_756_000_800,
    timestamp: 8000,
    type: 'EventSource',
    request: { url: `https://app.example.test/api/stream?c=${CODE}`, method: 'GET', headers: { Accept: 'text/event-stream' } },
  });
  await streamed.capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: 'sync.3',
    type: 'EventSource',
    timestamp: 8000.05,
    response: { status: 200, statusText: 'OK', mimeType: 'text/event-stream', headers: { 'content-type': 'text/event-stream' } },
  });
  for (let i = 0; i < 3; i++) await message(streamed.capture, 'sync.3', 8001 + i, i);
  const ended = streamed.capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'sync.3', timestamp: 8004, encodedDataLength: 200 });
  await turn();
  const heldStream = streamed.entries.length;
  answer();
  await ended;
  await turn();
  check("an event stream's handshake entry waits for the agents, and its segments, the last too, for it", () => {
    assert.equal(heldStream, 0);
    assert.deepEqual(streamed.entries.map((e) => e._segment), [0, 1, 2]);
    assert.deepEqual(framesOf(streamed.entries, 'sync.3', '_eventSourceMessages').map((m) => m.eventId), ['0', '1', '2']);
    assert.ok(streamed.entries.every((e) => e.request.url === 'https://app.example.test/api/stream?c=%5Bmasked%3Aone-time-code%5D'));
  });

  // A stream still waiting for the agents at Stop.
  secrets = [];
  const stopped = makeCapture({}, {}, syncing());
  await stopped.capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'sync.4',
    wallTime: 1_756_000_900,
    timestamp: 9000,
    type: 'EventSource',
    request: { url: 'https://app.example.test/api/stream', method: 'GET', headers: {} },
  });
  await stopped.capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: 'sync.4',
    type: 'EventSource',
    timestamp: 9000.05,
    response: { status: 200, statusText: 'OK', mimeType: 'text/event-stream', headers: {} },
  });
  await message(stopped.capture, 'sync.4', 9001, 0);
  const drained = stopped.capture.drain({ endedAt: 1_756_000_905_000 });
  await turn();
  answer();
  await drained;
  check('a stream whose handshake entry waits for the agents at Stop is filed whole by it, with no error on its request', () => {
    assert.deepEqual(stopped.entries.map((e) => [e._segment, e._error]), [[0, undefined], [1, undefined]]);
    assert.equal(stopped.entries[1]._eventSourceMessages.length, 1);
  });
}

// --- stopping mid-flight ----------------------------------------------------
{
  const { capture, entries } = makeCapture();
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'a00.1',
    wallTime: 1_756_000_500,
    timestamp: 8000,
    request: { url: 'https://api.example.com/slow', method: 'GET', headers: {} },
  });
  await capture.drain();
  check('an unfinished request is still recorded when you stop', () => {
    assert.equal(entries.length, 1);
    assert.match(entries[0]._error, /still in flight/);
  });
}

// --- events arriving out of order -------------------------------------------
{
  const { capture, entries } = makeCapture({}, { 'b00.1': 'ok' });
  await xhr(capture, { id: 'b00.1', extraInfo: 'early' });
  check('ExtraInfo arriving first is not lost', () => {
    assert.equal(entries.length, 1);
    const cookie = entries[0].request.headers.find((h) => h.name === 'cookie');
    assert.equal(cookie.value, 'session=abc123; csrf=zz');
  });
}

{
  // Chrome sends the ExtraInfo events from the network service, and in real
  // Chrome they often arrive a millisecond or two after loadingFinished.
  const { capture, entries } = makeCapture({}, { 'b01.1': '{"late":1}' });
  await xhr(capture, { id: 'b01.1', extraInfo: 'none' });
  const heldAtFinish = entries.length;
  await requestExtraInfo(capture, 'b01.1');
  const heldWithOne = entries.length;
  await responseExtraInfo(capture, 'b01.1');
  check('a finished request waits for ExtraInfo arriving after loadingFinished', () => {
    assert.equal(heldAtFinish, 0);
    assert.equal(heldWithOne, 0);
    assert.equal(entries.length, 1);
  });
  check('and gets the wire headers from it, cookies included', () => {
    assert.equal(entries[0].request.headers.find((h) => h.name === 'cookie')?.value, 'session=abc123; csrf=zz');
    assert.equal(entries[0].response.headers.find((h) => h.name === 'set-cookie')?.value, 'session=next; Path=/; HttpOnly');
    assert.equal(entries[0].response.cookies[0]?.name, 'session');
  });
  check('with the body read when it finished', () => assert.equal(entries[0].response.content.text, '{"late":1}'));
  await pastExtraInfoWait();
  check('and nothing of it is kept once it is emitted', () => assert.equal(capture.requests.size, 0));
}

{
  const { capture, entries } = makeCapture({}, { 'b02.1': 'ok' });
  await xhr(capture, { id: 'b02.1', extraInfo: 'none' });
  await pastExtraInfoWait();
  check('a request whose ExtraInfo never comes is emitted after a short wait', () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].request.headers.find((h) => h.name === 'Cookie')?.value, 'session=abc123');
    assert.equal(entries[0].response.content.text, 'ok');
    assert.equal(capture.requests.size, 0);
  });
  // Late, after it was emitted: dropped, not kept for the rest of the capture.
  await requestExtraInfo(capture, 'b02.1');
  await responseExtraInfo(capture, 'b02.1');
  // Kept in case its request is still to come, until Stop.
  await capture.drain();
  check('ExtraInfo arriving after that is not emitted again', () => assert.equal(entries.length, 1));
}

{
  const { capture, entries } = makeCapture({}, { 'b03.1': 'kept' });
  await xhr(capture, { id: 'b03.1', extraInfo: 'none' });
  await capture.drain();
  check('Stop emits a request still waiting for its ExtraInfo, with its body', () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].response.content.text, 'kept');
    assert.equal(entries[0]._error, undefined);
  });
}

{
  // A redirect's hops share a requestId. The 302's response ExtraInfo comes
  // after Chrome has moved on to the request it redirected to.
  const { capture, entries } = makeCapture({}, { 'b04.1': 'landed' });
  const sent = (url, extra) => ({
    requestId: 'b04.1',
    wallTime: 1_756_000_700,
    timestamp: 7500,
    type: 'Document',
    request: { url, method: 'GET', headers: {} },
    ...extra,
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', sent('https://shop.example.test/login'));
  await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', { requestId: 'b04.1', headers: { cookie: 'hop=1' } });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', sent('https://shop.example.test/home', {
    redirectHasExtraInfo: true,
    redirectResponse: { status: 302, statusText: 'Found', headers: { Location: '/home' }, mimeType: 'text/html' },
  }));
  await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', {
    requestId: 'b04.1',
    statusCode: 302,
    headers: { location: '/home', 'set-cookie': 'session=new; Path=/' },
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', { requestId: 'b04.1', headers: { cookie: 'hop=2; session=new' } });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: 'b04.1',
    hasExtraInfo: true,
    response: { status: 200, statusText: 'OK', mimeType: 'text/html', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'b04.1', timestamp: 7500.3 });
  await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', {
    requestId: 'b04.1',
    statusCode: 200,
    headers: { 'content-type': 'text/html' },
  });
  const header = (entry, list, name) => entry?.[list].headers.find((h) => h.name === name)?.value;
  check('each hop of a redirect gets its own ExtraInfo, whenever it arrives', () => {
    assert.deepEqual(entries.map((e) => e.response.status), [302, 200]);
    assert.equal(header(entries[0], 'request', 'cookie'), 'hop=1');
    assert.equal(header(entries[0], 'response', 'set-cookie'), 'session=new; Path=/');
    assert.equal(header(entries[1], 'request', 'cookie'), 'hop=2; session=new');
    assert.equal(header(entries[1], 'response', 'set-cookie'), undefined);
  });
}

{
  // A request the URL filter drops still gets its ExtraInfo events.
  const { capture, entries } = makeCapture({ matches: () => false });
  await xhr(capture, { id: 'b05.1', extraInfo: 'none' });
  await requestExtraInfo(capture, 'b05.1');
  await responseExtraInfo(capture, 'b05.1');
  await pastExtraInfoWait();
  check('a filtered-out request leaves nothing behind, even with late ExtraInfo', () => {
    assert.equal(entries.length, 0);
    assert.equal(capture.requests.size, 0);
  });
}

// --- entries larger than the server accepts --------------------------------
{
  // A chunk cannot be smaller than its first entry, so an entry over the
  // server's limit would be refused on every retry and hold up the queue.
  const utf8 = (v) => Buffer.byteLength(JSON.stringify(v));
  const http = {
    request: {
      method: 'POST',
      url: 'https://example.com/upload',
      headers: [],
      postData: { mimeType: 'application/x-www-form-urlencoded', text: `p=${'p'.repeat(1_000_000)}`, params: [{ name: 'p', value: 'p' }] },
    },
    response: {
      status: 200,
      headers: [],
      content: { size: 3_000_000, mimeType: 'application/octet-stream', text: 'A'.repeat(4_000_000), encoding: 'base64' },
    },
  };
  const fitted = fitEntry(http, 64_000);
  check('an oversized entry is cut to fit, keeping the request itself', () => {
    assert.ok(utf8(fitted) <= 64_000, `${utf8(fitted)} bytes`);
    assert.equal(fitted.request.url, 'https://example.com/upload');
    assert.equal(fitted.response.status, 200);
    assert.equal(fitted.response.content.size, 3_000_000);
  });
  check('the bodies it drops are marked too-large', () => {
    assert.equal(fitted.response.content.text, undefined);
    assert.equal(fitted.response.content.encoding, undefined);
    assert.equal(fitted.response.content._bodySkipped, 'too-large');
    assert.equal(fitted.request.postData.text, '');
    assert.equal(fitted.request.postData.params, undefined);
    assert.equal(fitted.request.postData._bodySkipped, 'too-large');
  });
  check('the bodies it drops are marked with the reason given', () => {
    const cut = fitEntry(http, 64_000, 'too-large-for-server');
    assert.equal(cut.response.content._bodySkipped, 'too-large-for-server');
    assert.equal(cut.request.postData._bodySkipped, 'too-large-for-server');
  });
  check('the response body goes first, and the request body only if needed', () => {
    const kept = fitEntry(http, 1_100_000);
    assert.equal(kept.response.content.text, undefined);
    assert.equal(kept.request.postData.text, http.request.postData.text);
  });
  check('fitting leaves the stored entry untouched', () => {
    assert.equal(http.response.content.text.length, 4_000_000);
    assert.equal(http.request.postData.params.length, 1);
  });

  const ws = {
    request: { method: 'GET', url: 'wss://example.com/socket' },
    response: { status: 101, content: { size: 0, mimeType: 'x-unknown' } },
    _resourceType: 'WebSocket',
    _webSocketMessages: Array.from({ length: 70 }, (_, i) => ({ type: 'receive', time: i, opcode: 1, data: 'x'.repeat(64_000) })),
  };
  const cut = fitEntry(ws, 750_000);
  check('a long-lived socket keeps the frames that fit and counts the rest', () => {
    assert.ok(utf8(ws) > 4_000_000); // over the limit on Vercel
    assert.ok(utf8(cut) <= 750_000, `${utf8(cut)} bytes`);
    assert.ok(cut._webSocketMessages.length > 0 && cut._webSocketMessages.length < 70);
    assert.deepEqual(cut._webSocketMessages, ws._webSocketMessages.slice(0, cut._webSocketMessages.length));
    assert.equal(cut._webSocketMessagesDropped, 70 - cut._webSocketMessages.length);
  });
  check('cutting a socket again counts every frame dropped', () => {
    // A second 413 fits the stored, already cut copy to a smaller size.
    const again = fitEntry(cut, 300_000);
    assert.ok(utf8(again) <= 300_000, `${utf8(again)} bytes`);
    assert.equal(again._webSocketMessagesDropped, 70 - again._webSocketMessages.length);
  });

  const sse = {
    request: { method: 'GET', url: 'https://example.com/stream' },
    response: { status: 200, content: { size: 0, mimeType: 'text/event-stream' } },
    _resourceType: 'EventSource',
    _segment: 1,
    _eventSourceMessages: Array.from({ length: 70 }, (_, i) => ({ time: i, eventName: 'tick', eventId: String(i), data: 'x'.repeat(64_000) })),
  };
  const cutSse = fitEntry(sse, 750_000);
  check("a segment of an event stream keeps the messages that fit and counts the rest", () => {
    assert.ok(utf8(cutSse) <= 750_000, `${utf8(cutSse)} bytes`);
    assert.ok(cutSse._eventSourceMessages.length > 0 && cutSse._eventSourceMessages.length < 70);
    assert.deepEqual(cutSse._eventSourceMessages, sse._eventSourceMessages.slice(0, cutSse._eventSourceMessages.length));
    assert.equal(cutSse._eventSourceMessagesDropped, 70 - cutSse._eventSourceMessages.length);
  });

  const small = { request: { url: 'https://example.com/' }, response: { status: 200, content: { size: 2, text: 'ok' } } };
  check('an entry that fits is returned as it is', () => assert.equal(fitEntry(small, 64_000), small));
}

// --- the response bodies in flight -------------------------------------------
{
  const budget = new BodyBudget(100);
  const order = [];
  const a = await budget.acquire(60);
  const b = await budget.acquire(40);
  const c = budget.acquire(10).then((p) => (order.push('c'), p));
  const d = budget.acquire(1).then((p) => (order.push('d'), p));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const waitedWhileFull = [...order];
  a.release();
  a.release(); // a second release frees nothing more
  const [pc, pd] = await Promise.all([c, d]);
  const usedAfter = budget.used;
  b.release();
  pc.release();
  pd.release();
  const huge = await budget.acquire(1_000);
  const behindHuge = budget.acquire(1).then(() => 'granted');
  const raced = await Promise.race([behindHuge, new Promise((resolve) => setTimeout(() => resolve('waiting'), 20))]);
  huge.resize(50);
  const afterResize = await Promise.race([behindHuge, new Promise((resolve) => setTimeout(() => resolve('waiting'), 20))]);
  check('the bodies in flight: 128 MiB in all', () => assert.equal(BODIES_IN_FLIGHT, 134_217_728));
  check('a permit is granted at once while it fits, and waits while it does not', () => {
    assert.deepEqual(waitedWhileFull, []);
    assert.deepEqual(order, ['c', 'd']);
    assert.equal(usedAfter, 51);
  });
  check('a body larger than the whole budget goes alone, and resize() counts it again without waiting', () => {
    assert.equal(raced, 'waiting');
    assert.equal(afterResize, 'granted');
  });
}

{
  // Two bodies of 80 bytes against a budget of 100: the second is asked of
  // Chrome only once the first one's entry is stored.
  const budget = new BodyBudget(100);
  const asked = [];
  let storeFirst;
  const stored = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    budget,
    onPage: () => {},
    onEntry: (entry) => {
      stored.push(entry.request.url);
      if (stored.length === 1) return new Promise((resolve) => (storeFirst = resolve));
      return undefined;
    },
    send: async (_target, method, params) => {
      if (method === 'Network.getResponseBody') {
        asked.push(params.requestId);
        return { body: 'x'.repeat(80), base64Encoded: false };
      }
      return {};
    },
  });
  const get = async (id) => {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url: `https://example.com/${id}`, method: 'GET', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: id,
      type: 'Fetch',
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.dataReceived', { requestId: id, dataLength: 80, encodedDataLength: 80 });
    return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 80 });
  };
  await get('b1');
  const second = get('b2');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const askedBefore = [...asked];
  storeFirst();
  await second;
  check('a body that does not fit beside one in flight is asked for once that one is stored', () => {
    assert.deepEqual(askedBefore, ['b1']);
    assert.deepEqual(asked, ['b1', 'b2']);
    assert.deepEqual(stored, ['https://example.com/b1', 'https://example.com/b2']);
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  check('every permit is released once its entry is stored', () => assert.equal(budget.used, 0));
}

{
  // Bodies whose length Chrome did not report before they are read, as a
  // response served from the cache: each is counted as large as a body the
  // capture keeps can be until it is read, then as what it holds. Asked for
  // as 0 bytes, any number of them were read at once, whatever was held.
  const budget = new BodyBudget(100);
  const asked = [];
  let storeFirst;
  const stored = [];
  let usedWhileFirstHeld = null;
  const capture = new Capture({
    config: { ...DEFAULTS, maxBodyBytes: 100 },
    matches: () => true,
    budget,
    onPage: () => {},
    onEntry: (entry) => {
      stored.push(entry.request.url);
      if (stored.length === 1) {
        usedWhileFirstHeld = budget.used;
        return new Promise((resolve) => (storeFirst = resolve));
      }
      return undefined;
    },
    send: async (_target, method, params) => {
      if (method === 'Network.getResponseBody') {
        asked.push(params.requestId);
        return { body: 'x'.repeat(80), base64Encoded: false };
      }
      return {};
    },
  });
  const get = async (id) => {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url: `https://example.com/${id}`, method: 'GET', headers: {} },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', {
      requestId: id,
      type: 'Fetch',
      response: { status: 200, mimeType: 'application/json', headers: {}, fromDiskCache: true },
    });
    // No dataReceived, and nothing transferred: no length before the body is read.
    return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 0 });
  };
  const first = get('u1');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = get('u2');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const askedBefore = [...asked];
  storeFirst();
  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  check('a body of no length reported is counted as large as one kept until it is read, then as what it holds', () => {
    assert.deepEqual(askedBefore, ['u1']);
    assert.equal(usedWhileFirstHeld, 80);
    assert.deepEqual(asked, ['u1', 'u2']);
    assert.equal(budget.used, 0);
  });
}

{
  // A tab whose body reads Chrome does not answer, as while its page shows
  // a dialog: after a while their bytes are lent back to the budget, so
  // that another tab's bodies are read and its entries stored meanwhile,
  // and that tab reads no more bodies until those answer. Each still
  // counts once it comes. The tab is asked whether it answers at all, and
  // a page showing a dialog does not.
  const budget = new BodyBudget(100);
  const asked = [];
  const probes = [];
  const stuck = new Map(); // requestId -> answer
  const stored = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    budget,
    lendAfterMs: 20,
    onPage: () => {},
    onEntry: (entry) => void stored.push([entry.request.url, entry.response.content.text?.length ?? null]),
    send: async (target, method, params) => {
      if (method !== 'Network.getResponseBody') return {};
      if (params.requestId === PROBE_REQUEST_ID) {
        probes.push(target.tabId);
        return new Promise(() => {});
      }
      asked.push(params.requestId);
      const body = { body: 'x'.repeat(80), base64Encoded: false };
      if (target.tabId !== 7) return body;
      return new Promise((resolve) => stuck.set(params.requestId, () => resolve(body)));
    },
  });
  const get = async (tab, id) => {
    await capture.handleEvent(tab, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url: `https://example.com/${id}`, method: 'GET', headers: {} },
    });
    await capture.handleEvent(tab, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
    await capture.handleEvent(tab, 'Network.dataReceived', { requestId: id, dataLength: 80, encodedDataLength: 80 });
    return capture.handleEvent(tab, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 80 });
  };
  const OTHER = { tabId: 9 };
  const a1 = get(TAB, 'a1');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const b1 = get(OTHER, 'b1');
  const a2 = get(TAB, 'a2');
  const settled = await Promise.race([b1.then(() => 'stored'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 500))]);
  const storedWhileStuck = [...stored];
  const askedWhileStuck = [...asked];
  const probesWhileStuck = [...probes];
  stuck.get('a1')();
  await a1;
  await new Promise((resolve) => setTimeout(resolve, 5));
  stuck.get('a2')?.();
  await a2;
  await new Promise((resolve) => setTimeout(resolve, 0));
  check("a tab whose body reads Chrome does not answer lends their room back after a while: another tab's bodies are read meanwhile", () => {
    assert.equal(settled, 'stored');
    assert.deepEqual(storedWhileStuck, [['https://example.com/b1', 80]]);
  });
  check('and that tab, asked once whether it answers, which a page showing a dialog does not, reads no more bodies until those answer, which are kept when they do', () => {
    assert.deepEqual(askedWhileStuck, ['a1', 'b1']);
    assert.deepEqual(probesWhileStuck, [7]);
    assert.deepEqual(stored.slice(1), [['https://example.com/a1', 80], ['https://example.com/a2', 80]]);
    assert.equal(budget.used, 0);
    assert.equal(budget.held, 0);
  });
}

{
  // A body read whose answer Chrome never sends, on a page that answers
  // everything else. Lent back, the read asks whether the tab answers,
  // which it does: the body is asked for again, and the tab reads on.
  // Before that, unfiled() says what each request waits for, its URL
  // masked: the read lent back, the next of the tab waiting for its room,
  // and one still in flight. Without the question, the tab read no more
  // bodies until Stop failed the read.
  const budget = new BodyBudget(100);
  const asked = [];
  const stored = [];
  let answerProbe;
  const probed = new Promise((resolve) => (answerProbe = resolve));
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    budget,
    lendAfterMs: 20,
    onPage: () => {},
    onEntry: (entry) => void stored.push([entry.request.url, entry.response.content.text?.length ?? null]),
    send: async (_target, method, params) => {
      if (method !== 'Network.getResponseBody') return {};
      asked.push(params.requestId);
      if (params.requestId === PROBE_REQUEST_ID) {
        await probed;
        throw new Error('No resource with given identifier found');
      }
      // The first read of a1 is never answered.
      if (params.requestId === 'a1' && asked.filter((id) => id === 'a1').length === 1) return new Promise(() => {});
      return { body: 'x'.repeat(80), base64Encoded: false };
    },
  });
  const start = (id, url) =>
    capture.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: id, wallTime: 1_756_000_000, timestamp: 1000, type: 'Fetch', request: { url, method: 'GET', headers: {} } });
  const get = async (id, url = `https://example.com/${id}`) => {
    await start(id, url);
    await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
    await capture.handleEvent(TAB, 'Network.dataReceived', { requestId: id, dataLength: 80, encodedDataLength: 80 });
    return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 80 });
  };
  const a1 = get('a1', 'https://example.com/a1?password=hunter2');
  await new Promise((resolve) => setTimeout(resolve, 40));
  const a2 = get('a2');
  await start('a3', 'https://example.com/a3');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const report = capture.unfiled();
  const storedBefore = [...stored];
  answerProbe();
  const settled = await Promise.race([Promise.all([a1, a2]).then(() => 'stored'), new Promise((resolve) => setTimeout(() => resolve('waiting'), 500))]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const shape = (rows) => rows.map(({ ms, ...rest }) => rest);
  check('unfiled() says what each request whose entry is not stored waits for, and for how long, its URL masked', () => {
    assert.deepEqual(shape(report), [
      { requestId: 'a1', tabId: 7, url: 'https://example.com/a1?password=%5Bmasked%3Apassword%5D', phase: 'body', lent: true, tabStalled: true },
      { requestId: 'a2', tabId: 7, url: 'https://example.com/a2', phase: 'room', tabStalled: true },
      { requestId: 'a3', tabId: 7, url: 'https://example.com/a3', phase: 'in-flight', tabStalled: true },
    ]);
    assert.ok(report[0].ms >= 40 && report[1].ms >= 0 && report[2].ms >= 0, JSON.stringify(report));
    assert.ok(!JSON.stringify(report).includes('hunter2'));
  });
  check('a read whose answer Chrome lost, on a tab that answers, is asked again, and the tab reads on', () => {
    assert.deepEqual(storedBefore, []);
    assert.equal(settled, 'stored');
    assert.deepEqual(asked, ['a1', PROBE_REQUEST_ID, 'a1', 'a2']);
    assert.deepEqual(stored, [['https://example.com/a1?password=%5Bmasked%3Apassword%5D', 80], ['https://example.com/a2', 80]]);
    assert.deepEqual(shape(capture.unfiled()), [{ requestId: 'a3', tabId: 7, url: 'https://example.com/a3', phase: 'in-flight' }]);
    assert.equal(budget.used, 0);
    assert.equal(budget.held, 0);
  });
}

{
  // Request bodies Chrome did not hand over with their requests, asked for
  // once each is done: read under the same budget as response bodies, and
  // held in it until their entries are stored. An upload page sending many
  // files of megabytes at once could otherwise have them all in the worker.
  const budget = new BodyBudget(100);
  const asked = [];
  let storeFirst;
  const stored = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    budget,
    onPage: () => {},
    onEntry: (entry) => {
      stored.push([entry.request.url, entry.request.postData?.text.length ?? null]);
      if (stored.length === 1) return new Promise((resolve) => (storeFirst = resolve));
      return undefined;
    },
    send: async (_target, method, params) => {
      if (method === 'Network.getRequestPostData') {
        asked.push(params.requestId);
        return { postData: 'p'.repeat(80), base64Encoded: false };
      }
      return {};
    },
  });
  const post = async (id, headers) => {
    await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Fetch',
      // Larger than Chrome hands over with the request: no postData here.
      request: { url: `https://example.com/${id}`, method: 'POST', headers, hasPostData: true },
    });
    await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 204, mimeType: 'text/plain', headers: {} } });
    return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 0 });
  };
  const first = post('p1', { 'Content-Type': 'text/plain' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = post('p2', { 'Content-Type': 'text/plain', 'Content-Length': '80' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const askedBefore = [...asked];
  const usedBefore = budget.used;
  storeFirst();
  await Promise.all([first, second]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  check('a request body asked for once its request is done is read under the budget, and held in it until its entry is stored', () => {
    assert.deepEqual(askedBefore, ['p1']);
    assert.equal(usedBefore, 80);
    assert.deepEqual(stored, [['https://example.com/p1', 80], ['https://example.com/p2', 80]]);
    assert.equal(budget.used, 0);
    assert.equal(budget.held, 0);
  });
}

{
  // Stop's drain files a request still waiting for room in the budget
  // without its body: what it was waiting for is not kept once it gets it.
  const budget = new BodyBudget(100);
  const held = await budget.acquire(100);
  const entries = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    budget,
    onPage: () => {},
    onEntry: (entry) => entries.push(entry),
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'late', base64Encoded: false } : {}),
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: 'w1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'Fetch',
    request: { url: 'https://example.com/w1', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', { requestId: 'w1', type: 'Fetch', response: { status: 200, mimeType: 'text/plain', headers: {} } });
  await capture.handleEvent(TAB, 'Network.dataReceived', { requestId: 'w1', dataLength: 10, encodedDataLength: 10 });
  const finishing = capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: 'w1', timestamp: 1000.1, encodedDataLength: 10 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await capture.drain();
  held.release();
  await finishing;
  await new Promise((resolve) => setTimeout(resolve, 0));
  check('a request filed by Stop while its body waited is filed once, without it, and frees what it was given', () => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].response.content.text, undefined);
    assert.equal(budget.used, 0);
    assert.equal(budget.held, 0);
  });
}

// --- cookie attributes (the Storage stream) ------------------------------------

/** A request with its cookies as Chrome reports them on the wire, and the cookies it considered (associatedCookies). */
async function cookieRequest(capture, { id = 'ck.1', cookieHeader = 'session=abc123; theme=dark', setCookie = ['next=1; Path=/; SameSite=Strict; Secure', 'cross=2; SameSite=None; Secure; Partitioned', 'refused=3; SameSite=None'] } = {}) {
  await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
    requestId: id,
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'Fetch',
    request: { url: 'https://blog.example.com/api/me', method: 'GET', headers: {} },
  });
  await capture.handleEvent(TAB, 'Network.requestWillBeSentExtraInfo', {
    requestId: id,
    headers: { cookie: cookieHeader },
    associatedCookies: [
      { blockedReasons: [], exemptionReason: 'None', cookie: { name: 'session', value: 'abc123', domain: 'blog.example.com', path: '/', expires: -1, session: true, httpOnly: true, secure: true, sameSite: 'Lax', size: 13 } },
      { blockedReasons: [], cookie: { name: 'theme', value: 'dark', domain: '.example.com', path: '/', expires: 1_790_000_000, session: false, httpOnly: false, secure: false, size: 9, partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false } } },
      { blockedReasons: ['SameSiteStrict', 'not a reason!'], cookie: { name: 'strict', value: 'withheld-value', domain: 'blog.example.com', path: '/', expires: -1, session: true, httpOnly: false, secure: true, sameSite: 'Strict' } },
    ],
  });
  await capture.handleEvent(TAB, 'Network.responseReceived', {
    requestId: id,
    type: 'Fetch',
    hasExtraInfo: true,
    response: { status: 200, mimeType: 'application/json', headers: { 'content-type': 'application/json' } },
  });
  await capture.handleEvent(TAB, 'Network.responseReceivedExtraInfo', {
    requestId: id,
    statusCode: 200,
    headers: { 'content-type': 'application/json', 'set-cookie': setCookie.join('\n') },
    blockedCookies: [{ blockedReasons: ['SameSiteNoneInsecure'], cookieLine: 'refused=3; SameSite=None', cookie: { name: 'refused', value: '3', domain: 'blog.example.com', path: '/api', expires: -1, session: true, httpOnly: false, secure: false, sameSite: 'None' } }],
    exemptedCookies: [],
    cookiePartitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false },
  });
  await capture.handleEvent(TAB, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1 });
}

{
  const { capture, entries } = makeCapture({}, { 'ck.1': '{}' }, { cookies: true });
  await cookieRequest(capture);
  const [entry] = entries;
  check("with Storage on, each cookie a request sent gains its attributes as Chrome holds it: domain, path, expires, httpOnly, secure, sameSite and partitionKey", () => {
    assert.deepEqual(entry.request.cookies, [
      { name: 'session', value: 'abc123', domain: 'blog.example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'theme', value: 'dark', domain: '.example.com', path: '/', expires: new Date(1_790_000_000_000).toISOString(), httpOnly: false, secure: false, partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false } },
    ]);
  });
  check('a cookie Chrome withheld from the request is listed apart, with why, and never its value', () => {
    assert.deepEqual(entry.request._blockedCookies, [{ name: 'strict', domain: 'blog.example.com', path: '/', httpOnly: false, secure: true, sameSite: 'Strict', _blocked: ['SameSiteStrict'] }]);
    assert.ok(!JSON.stringify(entry).includes('withheld-value'));
  });
  check('each cookie a response set gains its SameSite, its partition when it is partitioned, and why Chrome refused to store it', () => {
    assert.deepEqual(entry.response.cookies, [
      { name: 'next', value: '1', path: '/', secure: true, sameSite: 'Strict' },
      { name: 'cross', value: '2', secure: true, sameSite: 'None', partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false } },
      { name: 'refused', value: '3', sameSite: 'None', _blocked: ['SameSiteNoneInsecure'] },
    ]);
  });
}

{
  const { capture, entries } = makeCapture({ redactSecrets: true }, { 'ck.1': '{}' }, { cookies: true });
  await cookieRequest(capture);
  const [entry] = entries;
  check('with Redact cookies and auth headers on, the cookies sent and set keep their names and attributes, their values redacted', () => {
    assert.deepEqual(
      entry.request.cookies.map((c) => [c.name, c.value, c.domain]),
      [
        ['session', '[redacted]', 'blog.example.com'],
        ['theme', '[redacted]', '.example.com'],
      ],
    );
    // Every cookie the response set, as the Set-Cookie lines Chrome reports give them, those it stored too.
    assert.deepEqual(entry.response.cookies, [
      { name: 'next', value: '[redacted]', path: '/', secure: true, sameSite: 'Strict' },
      { name: 'cross', value: '[redacted]', secure: true, sameSite: 'None', partitionKey: { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false } },
      { name: 'refused', value: '[redacted]', sameSite: 'None', _blocked: ['SameSiteNoneInsecure'] },
    ]);
    assert.deepEqual(entry.response.headers.filter((h) => h.name === 'set-cookie').map((h) => h.value), ['[redacted]', '[redacted]', '[redacted]']);
    for (const value of ['abc123', 'dark', 'withheld-value', 'next=1', 'cross=2', 'refused=3']) assert.ok(!JSON.stringify(entry).includes(value), value);
  });
}

{
  // Redacted, a response Chrome reports no Set-Cookie lines of, as without ExtraInfo: those it said it refused.
  const { capture, entries } = makeCapture({ redactSecrets: true }, { 'ck.1': '{}' }, { cookies: true });
  await cookieRequest(capture, { setCookie: [] });
  const [entry] = entries;
  check('with Redact on and no Set-Cookie line, the cookies a response set are those Chrome said it refused, values redacted', () => {
    assert.deepEqual(entry.response.cookies, [{ name: 'refused', value: '[redacted]', domain: 'blog.example.com', path: '/api', httpOnly: false, secure: false, sameSite: 'None', _blocked: ['SameSiteNoneInsecure'] }]);
  });
}

{
  const { capture, entries } = makeCapture({}, { 'ck.1': '{}' });
  await cookieRequest(capture);
  const [entry] = entries;
  check('with Storage off, cookies are recorded as in release 1.0: no attributes from Chrome, no SameSite, nothing withheld', () => {
    assert.deepEqual(entry.request.cookies, [
      { name: 'session', value: 'abc123' },
      { name: 'theme', value: 'dark' },
    ]);
    assert.equal(entry.request._blockedCookies, undefined);
    assert.deepEqual(entry.response.cookies, [
      { name: 'next', value: '1', path: '/', secure: true },
      { name: 'cross', value: '2', secure: true },
      { name: 'refused', value: '3' },
    ]);
  });
}

console.log(results.join('\n'));
console.log(
  process.exitCode
    ? '\nsome checks failed'
    : `\nall ${results.length} checks passed`,
);
