// The background stream (activity.js): the browser's log messages, Web
// Storage as the page agent reads it, and IndexedDB schemas, replayed through
// the recorder with stand-ins for Chrome, and the events that come out.
// activity.js takes every Chrome dependency as an argument, so it runs in
// Node with no browser.
//
//   node extension/tests/activity.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { ACTIVITY_EVENTS, ACTIVITY_KINDS, ACTIVITY_LIMITS, ActivityRecorder, STORAGE_LIMITS } from '../activity.js';
import { EVENT_MAX_BYTES, EVENT_ROW_MAX_BYTES, PageRecorder } from '../page.js';
// A classic script that defines globalThis.netcaptureMask.
import '../mask.js';

const MASK = globalThis.netcaptureMask;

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

const SERVER = 'https://captures.example.com';
const PASSWORD = 'hunter2-Fixture!';
const CARD = '4242 4242 4242 4242';
const utf8 = new TextEncoder();
const bytesOf = (value) => utf8.encode(JSON.stringify(value)).length;
const sha = (text) => createHash('sha256').update(text).digest('hex');

/**
 * A page recorder that records tab 7 on blog.example.com, and an activity
 * recorder on it, with stand-ins for Chrome: `clock` is what now() reads,
 * `live` the values typed into credential fields, `recorded` the URLs whose
 * requests are entries, and `sent` the commands sent.
 */
function makeRecorder({ console: logs = true, storage = true, mask = MASK, asBlob = false, room, fits, target, prerendering, limits, pages = ['blog.example.com'], synced = () => null } = {}) {
  const events = [];
  const blobs = [];
  const sent = [];
  const asked = [];
  const env = { clock: 1_789_208_120_000, live: [], recorded: (url) => !url.includes('/not-recorded/'), storageKey: 'https://blog.example.com/' };
  const live = () => (mask ? mask.liveValues(env.live) : null);
  const page = new PageRecorder({
    boot: 'q7m2xa',
    maskUrl: (url) => (mask ? mask.maskUrl(url, live()) : url),
    mask,
    pageRef: (tabId) => (tabId === 7 ? 'page_a1b2c3d4_1' : null),
    onServer: (url) => typeof url === 'string' && url.startsWith(SERVER),
    excluded: (url) => typeof url === 'string' && url.includes('/analytics/'),
    pages,
    agents: storage,
    actions: false,
    onEvent: (event, held) => {
      events.push(event);
      blobs.push(...held);
    },
    now: () => env.clock,
  });
  page.track(7, 'https://blog.example.com/admin');
  page.tab(7).mainFrame = 'MAIN';
  const activity = new ActivityRecorder({
    page,
    console: logs,
    storage,
    mask,
    live,
    typed: () => env.typed ?? null,
    synced,
    entryFor: (url) => env.recorded(url),
    asBlob: () => asBlob,
    ...(room ? { room } : {}),
    ...(fits ? { fits } : {}),
    ...(target ? { target } : {}),
    ...(prerendering ? { prerendering } : {}),
    send: async (target, method, params) => {
      sent.push({ target, method, params });
      // As Chrome answers a command it does not have, or one that fails.
      if (env.refused?.has(method)) throw new Error(`{"code":-32601,"message":"'${method}' wasn't found"}`);
      if (method === 'Storage.getStorageKey' || method === 'Storage.getStorageKeyForFrame') return { storageKey: env.storageKey };
      return {};
    },
    askSchema: (tabId, origin) => asked.push([tabId, origin]),
    now: () => env.clock,
    ...(limits ? { limits } : {}),
  });
  return { page, activity, events, blobs, sent, asked, env };
}

/** What a page agent's port is, as background.js binds it. */
const agent = ({ tabId = 7, frameId = 0, url = 'https://blog.example.com/admin', origin = new URL(url).origin, frameIgnored } = {}) => ({ tabId, frameId, url, origin, ...(frameIgnored ? { frameIgnored } : {}) });
const logEntry = (entry) => ({ entry: { level: 'error', source: 'javascript', text: 'Something failed', timestamp: 1_789_208_121_000, ...entry } });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Every string in `value`, its keys included. */
const strings = (value) => JSON.stringify(value);

// --- the browser's log -------------------------------------------------------------

{
  const { activity, events, env } = makeRecorder();
  activity.logEnabled({ tabId: 7 }, 1_789_208_120_500);
  const kinds = [...ACTIVITY_KINDS];
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ level: 'warning', source: 'deprecation', text: 'Deprecated API', url: 'https://blog.example.com/app.js', lineNumber: 41 }));
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ level: 'info', text: 'an info' }));
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ level: 'verbose', source: 'violation', text: '[Violation] handler took 150ms' }));
  // Replayed by Log.enable: Chrome keeps what was logged before the attach.
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ text: 'before the attach', timestamp: 1_789_208_120_400 }));
  // A frame's own session, attached and enabled later, replays its own: what
  // it logged before the tab was attached, and while it loaded, before its
  // Log was enabled, which happened while recording.
  activity.logEnabled({ tabId: 7, sessionId: 'S1' }, 1_789_208_125_000);
  await activity.handleEvent({ tabId: 7, sessionId: 'S1' }, 'Log.entryAdded', logEntry({ text: 'a frame, before the tab was attached', timestamp: 1_789_208_120_300 }));
  await activity.handleEvent({ tabId: 7, sessionId: 'S1' }, 'Log.entryAdded', logEntry({ text: 'a frame, while it loaded', timestamp: 1_789_208_124_000 }));
  await activity.handleEvent({ tabId: 7, sessionId: 'S1' }, 'Log.entryAdded', logEntry({ text: 'a frame, after', timestamp: 1_789_208_125_100 }));
  // A worker attached before a restart of the extension's worker, whose Log
  // the old worker enabled: the new one heard of no attach.
  await activity.handleEvent({ tabId: 7, sessionId: 'INHERITED' }, 'Log.entryAdded', logEntry({ text: 'an inherited worker', timestamp: 1_789_208_125_200 }));
  // A failed request that is an entry already, and one that is not.
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ source: 'network', text: 'Failed to load resource: 404', url: 'https://blog.example.com/missing.png', networkRequestId: '44.2' }));
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ source: 'network', text: 'Failed to load resource: 404', url: 'https://blog.example.com/not-recorded/x.png', networkRequestId: '44.3' }));
  env.clock += 5000;
  check('the background stream records log, storage and idb events, from the Log and Storage domains', () => {
    assert.deepEqual(kinds.sort(), ['idb', 'log', 'storage']);
    assert.deepEqual([...ACTIVITY_EVENTS].sort(), ['Log.entryAdded', 'Storage.indexedDBListUpdated']);
  });
  check("a warning or an error the browser logs in a recorded tab is a log event: its level, source, text, URL, line, tab and page; info and verbose messages are not", () => {
    assert.deepEqual(events[0], {
      id: 'q7m2xa.1',
      kind: 'log',
      t: 1_789_208_121_000,
      tab: 7,
      url: 'https://blog.example.com/app.js',
      page: 'page_a1b2c3d4_1',
      level: 'warning',
      source: 'deprecation',
      text: 'Deprecated API',
      line: 41,
    });
    assert.ok(!events.some((e) => e.text === 'an info' || /Violation/.test(e.text ?? '')));
  });
  check("what Log.enable replays from before the tab was attached is not recorded; a frame's or a worker's, logged while recording, is, its session enabled or not since", () => {
    assert.deepEqual(
      events.map((e) => e.text),
      ['Deprecated API', 'a frame, while it loaded', 'a frame, after', 'an inherited worker', 'Failed to load resource: 404'],
    );
  });
  check("a failed request's message is not recorded when its request is an entry, and is, with its request id, when it is not", () => {
    const failed = events.filter((e) => e.source === 'network');
    assert.deepEqual(failed.map((e) => [e.url, e.req]), [['https://blog.example.com/not-recorded/x.png', '44.3']]);
  });
}

{
  const { activity, events, env } = makeRecorder();
  activity.logEnabled({ tabId: 7 }, 0);
  env.live = [{ value: PASSWORD, reason: 'password' }];
  const say = (text, extra = {}) => activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ text, ...extra }));
  await say(`Access to fetch at 'https://api.example.com/login?password=${encodeURIComponent(PASSWORD)}&x=1' from origin 'https://blog.example.com' has been blocked`);
  await say('Form field: password=abc123secret; otp=482913');
  await say(`Card ${CARD} declined; the password ${PASSWORD} is wrong`);
  await say('x'.repeat(2000));
  await say('A URL', { url: 'https://blog.example.com/verify?otp=482913' });
  check('a URL in the text, the URL of the message, key=value pairs of credentials, card numbers and the values typed into credential fields are masked', () => {
    const all = strings(events);
    for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), 'abc123secret', '482913', CARD]) assert.ok(!all.includes(secret), `${secret} in ${all}`);
    assert.match(events[0].text, /password=%5Bmasked%3Apassword%5D/);
    // As a form's fields, in the encoding masking uses there.
    assert.match(events[1].text, /password=%5Bmasked%3Apassword%5D; otp=%5Bmasked%3Aone-time-code%5D/);
    assert.match(events[2].text, /\[masked:card\]/);
    assert.equal(events[4].url, 'https://blog.example.com/verify?otp=%5Bmasked%3Aone-time-code%5D');
  });
  check('a log text is at most 500 characters, and its row within the row limit', () => {
    assert.equal(events[3].text.length, 500);
    assert.ok(events.every((e) => bytesOf(e) <= EVENT_ROW_MAX_BYTES));
  });
}

{
  // A password a person has just typed, which the page puts in the URL of
  // an image its CSP refuses: the debugger can report the browser's message
  // before the agent's port has handed over the value typed.
  let release;
  const { activity, events, env } = makeRecorder({ synced: () => new Promise((resolve) => (release = resolve)) });
  activity.logEnabled({ tabId: 7 }, 0);
  const url = `https://cdn.example.com/pixel.png?q=${encodeURIComponent(PASSWORD)}`;
  const pending = activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ source: 'security', text: `Refused to load the image '${url}' because it violates the following Content Security Policy directive: "img-src 'self'".`, url }));
  await sleep(5);
  const before = events.length;
  env.live = [{ value: PASSWORD, reason: 'password' }];
  release?.();
  await pending;
  check("a log message's text and URL are masked once the agents have handed over the values typed before, as a request is", () => {
    assert.equal(before, 0);
    assert.equal(events.length, 1);
    for (const secret of [PASSWORD, encodeURIComponent(PASSWORD)]) assert.ok(!strings(events).includes(secret), strings(events));
    assert.equal(events[0].url, 'https://cdn.example.com/pixel.png?q=%5Bmasked%3Apassword%5D');
    assert.match(events[0].text, /pixel\.png\?q=%5Bmasked%3Apassword%5D'/);
  });
}

{
  const { activity, events, page } = makeRecorder({ pages: ['blog.example.com'] });
  activity.logEnabled({ tabId: 7 }, 0);
  const say = (source, text, extra = {}) => activity.handleEvent(source, 'Log.entryAdded', logEntry({ text, ...extra }));
  // Not recorded: a tab the capture does not record, one on another site, the netcapture server, an excluded document.
  await say({ tabId: 9 }, 'tab 9');
  page.track(8, 'https://other.example.org/');
  await say({ tabId: 8 }, 'another site');
  await say({ tabId: 7 }, 'the server', { url: `${SERVER}/api/captures` });
  await say({ tabId: 7 }, 'excluded', { url: 'https://blog.example.com/analytics/collect' });
  check("nothing is logged from a tab not recorded, a page off the page sites, the netcapture server or a URL the exclude filter leaves out", () => assert.deepEqual(events, []));
}

{
  // An out-of-process frame the exclude filter leaves out, a worker it
  // started, and a frame of the netcapture server, each a session of its own.
  const frame = { type: 'iframe', url: 'https://blog.example.com/analytics/frame', parent: null };
  const targets = {
    F1: frame,
    W2: { type: 'worker', url: 'https://cdn.example.com/w.js', parent: frame },
    S3: { type: 'iframe', url: `${SERVER}/captures`, parent: null },
    K4: { type: 'iframe', url: 'https://blog.example.com/widget', parent: null },
  };
  const { activity, events } = makeRecorder({ target: (source) => targets[source.sessionId] ?? null });
  activity.logEnabled({ tabId: 7 }, 0);
  for (const sessionId of Object.keys(targets)) {
    await activity.handleEvent({ tabId: 7, sessionId }, 'Log.entryAdded', logEntry({ text: `mixed content in ${sessionId}`, url: 'https://cdn.example.com/x.js' }));
    await activity.handleEvent({ tabId: 7, sessionId }, 'Log.entryAdded', logEntry({ source: 'intervention', text: `an intervention in ${sessionId}` }));
  }
  check('nothing is logged from the session of a frame the exclude filter leaves out, a worker it started, or a frame of the netcapture server', () => {
    assert.deepEqual(events.map((e) => e.text), ['mixed content in K4', 'an intervention in K4']);
  });
}

{
  const { activity, events } = makeRecorder({ console: false });
  activity.logEnabled({ tabId: 7 }, 0);
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({}));
  check('with Console off nothing is logged', () => assert.deepEqual(events, []));
}

{
  const { activity, events, env } = makeRecorder();
  activity.logEnabled({ tabId: 7 }, 0);
  for (let i = 0; i < 15; i++) await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ text: `burst ${i}` }));
  env.clock += 1500;
  await sleep(ACTIVITY_LIMITS.gapMs + 50);
  const logs = events.filter((e) => e.kind === 'log');
  const gap = events.find((e) => e.kind === 'gap');
  check('a tab logs at most 10 a second; what is over is a rate-limit gap of log events, with how many and since when', () => {
    assert.equal(logs.length, ACTIVITY_LIMITS.log.burst);
    assert.deepEqual([gap?.reason, gap?.kinds, gap?.dropped, gap?.tab, gap?.since], ['rate-limit', ['log'], 5, 7, 1_789_208_120_000]);
  });
}

{
  const { activity, events, env } = makeRecorder({ limits: { ...ACTIVITY_LIMITS, log: { rate: 1000, burst: 1000, perCapture: 3 } } });
  activity.logEnabled({ tabId: 7 }, 0);
  activity.counts = { logs: 1, storage: 0 };
  for (let i = 0; i < 5; i++) await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({ text: `n ${i}` }));
  env.clock += 10;
  await activity.drain();
  check('a capture logs at most its cap, counting on from those recorded before a restart; what is over is a cap gap, said by Stop at the latest', () => {
    assert.equal(events.filter((e) => e.kind === 'log').length, 2);
    const gap = events.find((e) => e.kind === 'gap');
    assert.deepEqual([gap?.reason, gap?.kinds, gap?.dropped], ['cap', ['log'], 3]);
    assert.deepEqual(activity.counts, { logs: 3, storage: 0 });
  });
}

// --- Web Storage --------------------------------------------------------------------

{
  const { activity, events } = makeRecorder();
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', op: 'baseline', total: 2, items: [['theme', 'dark'], ['draft', '{"title":"Spring"}']] });
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'session', op: 'baseline', total: 0, items: [] });
  // Another tab of the same site shows the same local storage, and one changed key.
  activity.page.track(8, 'https://blog.example.com/admin/posts');
  await activity.agentStorage(agent({ tabId: 8, url: 'https://blog.example.com/admin/posts' }), { at: 1_789_208_122_000, area: 'local', op: 'baseline', total: 2, items: [['theme', 'light'], ['draft', '{"title":"Spring"}']] });
  await activity.agentStorage(agent(), { at: 1_789_208_123_000, area: 'local', ops: [{ op: 'set', key: 'theme', value: 'light' }, { op: 'set', key: 'seen', value: '3' }, { op: 'remove', key: 'draft' }] });
  await activity.agentStorage(agent(), { at: 1_789_208_124_000, area: 'session', ops: [{ op: 'set', key: 'tab', value: 'a' }, { op: 'clear' }, { op: 'clear' }] });
  check("an area's first report is its baseline: its keys and values, in its detail", () => {
    assert.deepEqual(events[0], {
      id: 'q7m2xa.1',
      kind: 'storage',
      t: 1_789_208_121_000,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: 'https://blog.example.com/admin',
      page: 'page_a1b2c3d4_1',
      op: 'baseline',
      area: 'local',
      origin: 'https://blog.example.com',
      items: 2,
      total: 2,
      detail: { items: [{ key: 'theme', value: 'dark' }, { key: 'draft', value: '{"title":"Spring"}' }] },
    });
    assert.deepEqual([events[1].op, events[1].area, events[1].items, events[1].detail], ['baseline', 'session', 0, { items: [] }]);
  });
  check("local storage is the origin's, in every tab: another tab's baseline says only what changed, and a change two agents see is recorded once", () => {
    const rest = events.slice(2).map((e) => [e.tab, e.op, e.area, e.key, e.value]);
    assert.deepEqual(rest, [
      [8, 'set', 'local', 'theme', 'light'],
      [7, 'set', 'local', 'seen', '3'],
      [7, 'remove', 'local', 'draft', undefined],
      [7, 'set', 'session', 'tab', 'a'],
      [7, 'clear', 'session', undefined, undefined],
    ]);
  });
}

{
  const { activity, events, env } = makeRecorder();
  env.live = [{ value: PASSWORD, reason: 'password' }];
  const items = [
    ['password', 'plain-secret'],
    ['user.pin', '7391'],
    ['remember', PASSWORD],
    ['cardOnFile', CARD],
    ['draft', '{"title":"Spring","password":"json-secret","card":{"number":"4242424242424242"},"n":12345678901234567890,"price":1.50}'],
    ['note', `the code is ${PASSWORD} today`],
    ['return', `https://blog.example.com/login?password=${PASSWORD}`],
    ['token', 'class-b-token-kept'],
    [`cache:${CARD}`, 'x'],
  ];
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', op: 'baseline', total: items.length, items });
  await activity.agentStorage(agent(), { at: 1_789_208_122_000, area: 'local', ops: [{ op: 'set', key: 'otp', value: '482913' }, { op: 'set', key: 'draft2', value: `{"pw":"${PASSWORD}"}` }] });
  const all = strings(events);
  const value = (key) => events[0].detail.items.find((i) => i.key === key)?.value;
  check('a value under a credential key, a card number and a value typed into a credential field are masked whole', () => {
    assert.deepEqual([value('password'), value('user.pin'), value('remember'), value('cardOnFile')], [{ masked: 'password' }, { masked: 'pin' }, { masked: 'password' }, { masked: 'card' }]);
    assert.deepEqual(events[1].value, { masked: 'one-time-code' });
  });
  check("JSON values are masked leaf by leaf, as request bodies are, keeping the rest of their bytes; text and URLs by the values typed and their keys; class B values are kept", () => {
    assert.equal(value('draft'), '{"title":"Spring","password":"[masked:password]","card":{"number":"[masked:card]"},"n":12345678901234567890,"price":1.50}');
    assert.equal(value('note'), 'the code is [masked:password] today');
    assert.match(value('return'), /^https:\/\/blog\.example\.com\/login\?password=%5Bmasked%3Apassword%5D$/);
    assert.equal(value('token'), 'class-b-token-kept');
    assert.equal(events[2].value, '{"pw":"[masked:password]"}');
  });
  check('a card number in a key is masked in it', () => assert.ok(events[0].detail.items.some((i) => i.key === 'cache:[masked:card]')));
  check('no credential is anywhere in the storage events', () => {
    for (const secret of ['plain-secret', '7391', PASSWORD, CARD, 'json-secret', '4242424242424242', '482913']) assert.ok(!all.includes(secret), `${secret} in ${all}`);
  });
}

{
  // A page that stores a password field's value at each input: a read of
  // its storage can catch a state the field has left by the time it is
  // masked, which its live values no longer hold.
  const { activity, events, env } = makeRecorder();
  env.live = [{ value: PASSWORD, reason: 'password' }];
  env.typed = [{ value: PASSWORD, reason: 'password' }, { value: PASSWORD.slice(0, 9), reason: 'password' }];
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', ops: [{ op: 'set', key: 'remember', value: PASSWORD.slice(0, 9) }, { op: 'set', key: 'draft', value: `{"note":"${PASSWORD.slice(0, 9)}"}` }] });
  check('a value a credential field held a moment before, as typed, is masked in storage too, whole and as a leaf', () => {
    assert.deepEqual(events.map((e) => e.value), [{ masked: 'password' }, '{"note":"[masked:password]"}']);
  });
}

{
  // A page that keeps a field in localStorage as JSON.stringify() writes
  // it, quotes and all, stores each state of it as a JSON string.
  const { activity, events, env } = makeRecorder();
  env.typed = [{ value: PASSWORD.slice(0, 5), reason: 'password' }, { value: PASSWORD.slice(0, 4), reason: 'password' }];
  const ops = [
    ['remember', JSON.stringify(PASSWORD.slice(0, 5))],
    ['back', encodeURIComponent(PASSWORD.slice(0, 4))],
    ['draft', JSON.stringify(JSON.stringify({ pw: PASSWORD.slice(0, 4), n: 1 }))],
    ['note', JSON.stringify('password=x1y2')],
  ].map(([key, value]) => ({ op: 'set', key, value }));
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', ops });
  check('a state a credential field held, of 4 characters or more, stored as a JSON string or URI-encoded is masked whole, and a JSON string by what it holds, its quotes kept', () => {
    assert.deepEqual(
      events.map((e) => e.value),
      [{ masked: 'password' }, { masked: 'password' }, JSON.stringify(JSON.stringify({ pw: '[masked:password]', n: 1 })), JSON.stringify('password=%5Bmasked%3Apassword%5D')],
    );
  });
}

{
  // A rich-text draft kept in JSON, its markup holding what was typed.
  const { activity, events, env } = makeRecorder();
  env.typed = [{ value: PASSWORD, reason: 'password' }];
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', ops: [{ op: 'set', key: 'html', value: JSON.stringify({ body: `<p><b>${PASSWORD}</b></p>`, n: 1 }) }] });
  check('a value that holds one as typed where no reading of the masker reaches it, as XML in a JSON leaf, is masked whole', () => {
    assert.deepEqual(events.map((e) => e.value), [{ masked: 'password' }]);
  });
}

{
  // What the agent masked already, by a value a credential field of its document held.
  const { activity, events } = makeRecorder();
  const fp = (text) => globalThis.netcaptureStorage.fingerprint(text);
  await activity.agentStorage(agent(), { at: 1, area: 'local', op: 'baseline', total: 3, items: [['remember', { masked: 'password', fingerprint: fp('Typ') }], ['code', { masked: 'not a reason!' }], ['form', { text: '{"pw":"[masked:password]","user":"ann"}', fingerprint: fp('{"pw":"Type","user":"ann"}') }]] });
  await activity.agentStorage(agent(), {
    at: 2,
    area: 'local',
    ops: [
      { op: 'set', key: 'remember', value: { masked: 'password', fingerprint: fp('Typ') } },
      { op: 'set', key: 'remember', value: { masked: 'password', fingerprint: fp('Type') } },
      { op: 'set', key: 'form', value: { text: '{"pw":"[masked:password]","user":"ann"}', fingerprint: fp('{"pw":"Typed","user":"ann"}') } },
      { op: 'set', key: 'pin', value: { masked: 'pin', fingerprint: 'not a fingerprint' } },
    ],
  });
  // Another tab's agent, which saw nothing typed, reports what the page stored as it is.
  activity.page.track(8, 'https://blog.example.com/admin/posts');
  await activity.agentStorage(agent({ tabId: 8, url: 'https://blog.example.com/admin/posts' }), { at: 3, area: 'local', ops: [{ op: 'set', key: 'remember', value: 'Type' }] });
  check("a value the agent masked is recorded masked, each state written over another as a change, by what was stored; a reason that is none is dropped", () => {
    assert.deepEqual(events[0].detail.items, [{ key: 'remember', value: { masked: 'password' } }, { key: 'form', value: '{"pw":"[masked:password]","user":"ann"}' }]);
    assert.deepEqual(events.slice(1).map((e) => [e.op, e.key, e.value]), [['set', 'remember', { masked: 'password' }], ['set', 'form', '{"pw":"[masked:password]","user":"ann"}'], ['set', 'pin', { masked: 'pin' }]]);
  });
}

{
  // What the worker keeps of an area, to tell a change by, for as long as it records.
  const { activity, events, env } = makeRecorder();
  env.live = [{ value: PASSWORD, reason: 'password' }];
  const big = `{"token":"${'t'.repeat(9000)}","pw":"${PASSWORD}"}`;
  await activity.agentStorage(agent(), { at: 1, area: 'local', op: 'baseline', total: 3, items: [['remember', PASSWORD], ['state', big], ['note', 'kept-in-the-clear']] });
  await activity.agentStorage(agent(), { at: 2, area: 'local', ops: [{ op: 'set', key: 'remember', value: PASSWORD }, { op: 'set', key: 'note', value: 'changed-note' }] });
  const kept = JSON.stringify([...activity.areas].map(([area, model]) => [area, [...model]]));
  check("the worker keeps no value of an area, only what tells a change: the secrets masking took out of what was recorded are not held", () => {
    for (const value of [PASSWORD, 'kept-in-the-clear', 'changed-note', 'tttttttt']) assert.ok(!kept.includes(value), `${value} in ${kept.slice(0, 200)}`);
    assert.deepEqual(events.slice(1).map((e) => [e.op, e.key, e.value]), [['set', 'note', 'changed-note']]);
  });
}

{
  const { activity, events } = makeRecorder({ mask: null });
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', op: 'baseline', total: 1, items: [['password', 'kept']] });
  check('with Mask credentials off, values are recorded as they are', () => assert.deepEqual(events[0].detail.items, [{ key: 'password', value: 'kept' }]));
}

{
  const { activity, events, blobs } = makeRecorder();
  const long = 'a'.repeat(300);
  const large = JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ i, title: `post ${i}`, password: 'in-a-large-value' })) });
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', ops: [{ op: 'set', key: 'long', value: long }, { op: 'set', key: 'large', value: large }, { op: 'set', key: 'huge', value: { over: 3_000_000 } }] });
  const masked = large.replaceAll('"in-a-large-value"', '"[masked:password]"');
  check('a value longer than a row holds is clipped in it, whole in its detail', () => {
    assert.deepEqual([events[0].value.length, events[0].truncated, events[0].detail.value], [STORAGE_LIMITS.rowChars, true, long]);
  });
  check('a value over 8 KB is recorded by its length and the SHA-256 of what masking left of it, never its text', () => {
    assert.deepEqual([events[1].value, events[1].bytes, events[1].detail], [undefined, masked.length, { valueRef: { bytes: masked.length, sha256: sha(masked) } }]);
    assert.ok(!strings(events).includes('post 12'));
    assert.deepEqual(blobs, []);
  });
  check('one too large for the agent to read is recorded by its length alone', () => assert.deepEqual([events[2].detail, events[2].chars], [{ valueRef: { chars: 3_000_000 } }, 3_000_000]));
  check('every storage event fits the event limit', () => assert.ok(events.every((e) => bytesOf(e) <= EVENT_MAX_BYTES)));
}

{
  const { activity, events, blobs } = makeRecorder({ asBlob: true });
  const large = JSON.stringify({ rows: Array.from({ length: 400 }, (_, i) => ({ i, pin: '9876' })) });
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', ops: [{ op: 'set', key: 'large', value: large }] });
  const masked = large.replaceAll('"9876"', '"[masked:pin]"');
  check('with blobs, a value over 8 KB is a blob of what masking left of it, which the event refers to', () => {
    assert.deepEqual(events[0].detail, { valueRef: { mimeType: 'text/plain', _blob: { digest: `sha256:${sha(masked)}`, bytes: masked.length } } });
    assert.deepEqual(blobs.map((b) => [b.digest, b.bytes, b.encoding, b.payload === masked]), [[`sha256:${sha(masked)}`, masked.length, 'text', true]]);
  });
}

{
  // A page that writes a large value again and again, as a state library
  // persists its state at each change; then a queue of blobs with no room
  // left, and a value no upload carries.
  const queue = { room: 50_000_000 };
  const { activity, events, blobs, env } = makeRecorder({ asBlob: true, room: async () => queue.room, fits: (blob) => blob.bytes < 100_000 });
  const state = (n) => JSON.stringify({ n, rows: 'r'.repeat(20_000) });
  for (let i = 0; i < 3; i++) {
    await activity.agentStorage(agent(), { at: env.clock, area: 'local', ops: [{ op: 'set', key: 'persist:root', value: state(i) }] });
    env.clock += 1000;
  }
  env.clock += STORAGE_LIMITS.blobEveryMs;
  await activity.agentStorage(agent(), { at: env.clock, area: 'local', ops: [{ op: 'set', key: 'persist:root', value: state(3) }] });
  queue.room = 1000;
  await activity.agentStorage(agent(), { at: env.clock, area: 'local', ops: [{ op: 'set', key: 'other', value: state(4) }] });
  await activity.agentStorage(agent(), { at: env.clock, area: 'local', ops: [{ op: 'set', key: 'huge', value: 'h'.repeat(200_000) }] });
  const refs = events.map((e) => e.detail.valueRef);
  check(`a key's large value is a blob at most once in ${STORAGE_LIMITS.blobEveryMs / 1000} s, and by its digest in between`, () => {
    assert.deepEqual(refs.map((r) => (r._blob ? 'blob' : r.skipped)), ['blob', 'rate-limit', 'rate-limit', 'blob', 'queue-full', 'too-large-for-server']);
    assert.ok(refs.slice(1, 3).every((r) => r.bytes > 8192 && /^[0-9a-f]{64}$/.test(r.sha256)));
    assert.equal(blobs.length, 2);
  });
  check('a large value is no blob when the queue of blobs has no room for it, or one upload does not carry it, and says so', () => {
    assert.deepEqual([refs[4].skipped, refs[5].skipped, typeof refs[4].sha256, typeof refs[5].sha256], ['queue-full', 'too-large-for-server', 'string', 'string']);
  });
}

{
  const { activity, events } = makeRecorder();
  const items = Array.from({ length: 200 }, (_, i) => [`key-${i}`, `value ${i} `.padEnd(1000, 'x')]);
  await activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', op: 'baseline', total: 1500, items });
  check('a baseline larger than one event is split in parts, each within the event limit, with every key once', () => {
    assert.ok(events.length > 1);
    assert.ok(events.every((e, i) => e.op === 'baseline' && e.part === i + 1 && e.parts === events.length && e.total === 1500 && bytesOf(e) <= EVENT_MAX_BYTES));
    assert.deepEqual(events.flatMap((e) => e.detail.items.map((item) => item.key)), items.map(([key]) => key));
    assert.equal(events.reduce((n, e) => n + e.items, 0), 200);
  });
}

{
  // A live value the agent of another frame sends meanwhile: the values are masked once the agents have synced.
  let release;
  const { activity, events, env } = makeRecorder({ synced: () => new Promise((resolve) => (release = resolve)) });
  const pending = activity.agentStorage(agent(), { at: 1_789_208_121_000, area: 'local', ops: [{ op: 'set', key: 'saved', value: PASSWORD }] });
  await sleep(5);
  const before = events.length;
  env.live = [{ value: PASSWORD, reason: 'password' }];
  release();
  await pending;
  check('storage values are masked once the agents have handed over the values typed before', () => {
    assert.equal(before, 0);
    assert.deepEqual(events[0].value, { masked: 'password' });
  });
}

{
  const { activity, events, page } = makeRecorder();
  page.track(8, 'https://other.example.org/');
  await activity.agentStorage(agent({ tabId: 8, url: 'https://other.example.org/' }), { at: 1, area: 'local', op: 'baseline', total: 1, items: [['a', 'b']] });
  await activity.agentStorage(agent({ tabId: 9 }), { at: 1, area: 'local', op: 'baseline', total: 1, items: [['a', 'b']] });
  await activity.agentStorage(agent({ frameId: 3, url: 'https://blog.example.com/analytics/frame' }), { at: 1, area: 'local', op: 'baseline', total: 1, items: [['a', 'b']] });
  await activity.agentStorage(agent(), { at: 1, area: 'cookies', op: 'baseline', total: 1, items: [['a', 'b']] });
  await activity.agentStorage(agent(), { at: 1, area: 'local', ops: [{ op: 'set', key: 7, value: 'b' }, { op: 'set', key: 'k', value: 7 }, { op: 'drop', key: 'k' }] });
  // A card frame inside an element Never describe keeps out, armed as such.
  const card = agent({ frameId: 4, url: 'https://pay.example.test/card', frameIgnored: true });
  await activity.agentStorage(card, { at: 1, area: 'local', op: 'baseline', total: 1, items: [['session', 'card-frame-secret']] });
  await activity.agentStorage(card, { at: 2, area: 'local', ops: [{ op: 'set', key: 'draft', value: 'card-frame-draft' }] });
  await activity.agentSchema(card, { at: 1, total: 1, databases: [{ name: 'pay', version: 1, stores: [] }] });
  const off = makeRecorder({ storage: false });
  await off.activity.agentStorage(agent(), { at: 1, area: 'local', op: 'baseline', total: 1, items: [['a', 'b']] });
  check('nothing is recorded from a tab not recorded, a page off the page sites, an excluded frame, a frame inside an element never described, an area or an op that is none, or with Storage off', () => {
    assert.deepEqual(events, []);
    assert.deepEqual(off.events, []);
  });
}

{
  const { activity, events } = makeRecorder({ limits: { ...ACTIVITY_LIMITS, storage: { rate: 1000, burst: 3, perCapture: 100 } } });
  await activity.agentStorage(agent(), { at: 1, area: 'local', ops: Array.from({ length: 5 }, (_, i) => ({ op: 'set', key: `k${i}`, value: String(i) })) });
  await activity.drain();
  const gap = events.find((e) => e.kind === 'gap');
  check('storage events are rate-limited on their own, and what is over is a gap of storage events', () => {
    assert.equal(events.filter((e) => e.kind === 'storage').length, 3);
    assert.deepEqual([gap?.reason, gap?.kinds, gap?.dropped], ['rate-limit', ['storage'], 2]);
  });
}

{
  // Schemas past the rate they share with storage.
  const { activity, events } = makeRecorder({ limits: { ...ACTIVITY_LIMITS, storage: { rate: 1000, burst: 2, perCapture: 100 } } });
  await activity.agentSchema(agent(), { at: 1, total: 4, databases: Array.from({ length: 4 }, (_, i) => ({ name: `db${i}`, version: 1, stores: [] })) });
  await activity.drain();
  const gap = events.find((e) => e.kind === 'gap');
  check('schemas dropped for the rate they share with storage are a gap of idb events, not of storage', () => {
    assert.deepEqual([gap?.reason, gap?.kinds, gap?.dropped], ['rate-limit', ['idb'], 2]);
  });
}

{
  // More areas than the worker tells apart, and more databases.
  const { activity, events, page } = makeRecorder({ pages: 'all', limits: { ...ACTIVITY_LIMITS, storage: { rate: 1e6, burst: 1e6, perCapture: 1e6 } } });
  for (let i = 0; i <= STORAGE_LIMITS.areas; i++) {
    const url = `https://site-${i}.example.com/`;
    page.track(100 + i, url);
    await activity.agentStorage(agent({ tabId: 100 + i, url }), { at: 1, area: 'local', op: 'baseline', total: 1, items: [['k', 'v']] });
  }
  const many = (n) => Array.from({ length: n }, (_, i) => ({ name: `db${i}`, version: 1, stores: [] }));
  await activity.agentSchema(agent(), { at: 1, total: STORAGE_LIMITS.databases, databases: many(STORAGE_LIMITS.databases) });
  await activity.agentSchema(agent(), { at: 2, total: 60, databases: [...many(STORAGE_LIMITS.databases - 1), { name: 'late', version: 1, stores: [] }] });
  await activity.drain();
  const gaps = events.filter((e) => e.kind === 'gap').map((e) => [e.reason, e.kinds.join(), e.dropped, e.tab]);
  check('an area past those the worker tells apart is a cap gap of storage, never nothing at all', () => {
    assert.equal(events.filter((e) => e.kind === 'storage').length, STORAGE_LIMITS.areas);
    assert.ok(gaps.some((g) => g[0] === 'cap' && g[1] === 'storage' && g[2] === 1 && g[3] === 100 + STORAGE_LIMITS.areas), JSON.stringify(gaps));
  });
  check("a database past those an origin's are told apart by, and those the agent does not read, are a cap gap of idb", () => {
    assert.ok(!events.some((e) => e.kind === 'idb' && e.db === 'late'));
    assert.ok(gaps.some((g) => g[0] === 'cap' && g[1] === 'idb' && g[2] === 1 + (60 - STORAGE_LIMITS.databases) && g[3] === 7), JSON.stringify(gaps));
  });
}

{
  // Two large areas read at once: every part of each baseline is kept, the rate counting each baseline once.
  const { activity, events } = makeRecorder({ limits: { ...ACTIVITY_LIMITS, storage: { rate: 1, burst: 2, perCapture: 1000 } } });
  const items = Array.from({ length: 60 }, (_, i) => [`key-${i}`, `value ${i} `.padEnd(1000, 'x')]);
  await activity.agentStorage(agent(), { at: 1, area: 'local', op: 'baseline', total: 60, items });
  await activity.agentStorage(agent(), { at: 1, area: 'session', op: 'baseline', total: 60, items });
  await activity.drain();
  check("a baseline's parts after its first take nothing of the rate: one read is no burst of changes", () => {
    const parts = events.filter((e) => e.op === 'baseline');
    assert.ok(parts.length > 4, String(parts.length));
    assert.equal(parts.reduce((n, e) => n + e.items, 0), 120);
    assert.ok(!events.some((e) => e.kind === 'gap'));
  });
}

{
  // A tab whose Log is not enabled, as one attached by no capture of this
  // worker, and a page Chrome prerenders in a recorded tab: its messages
  // are not the page's until it is shown.
  const targets = { P1: { type: 'page', subtype: 'prerender', url: 'https://blog.example.com/next' } };
  const { activity, events } = makeRecorder({ target: (source) => targets[source.sessionId] ?? null, prerendering: (t) => t?.subtype === 'prerender' });
  await activity.handleEvent({ tabId: 7, sessionId: 'W1' }, 'Log.entryAdded', logEntry({ text: 'a tab not enabled' }));
  activity.logEnabled({ tabId: 7 }, 0);
  await activity.handleEvent({ tabId: 7, sessionId: 'P1' }, 'Log.entryAdded', logEntry({ text: 'while prerendered' }));
  targets.P1 = { ...targets.P1, subtype: undefined };
  await activity.handleEvent({ tabId: 7, sessionId: 'P1' }, 'Log.entryAdded', logEntry({ text: 'once shown' }));
  check("nothing is recorded of a tab whose Log was not enabled, nor of a page Chrome prerenders until it is shown", () => assert.deepEqual(events.map((e) => e.text), ['once shown']));
}

// --- IndexedDB schemas ---------------------------------------------------------------

const POSTS = { name: 'posts', keyPath: 'id', autoIncrement: true, count: 3, indexes: [{ name: 'by_title', keyPath: 'title', unique: false, multiEntry: false }] };
const DRAFTS = { name: 'drafts', keyPath: null, autoIncrement: false, count: 0, indexes: [] };

{
  const { activity, events } = makeRecorder();
  const report = (databases, extra = {}) => activity.agentSchema(agent(), { at: 1_789_208_121_000, total: databases.length, databases, ...extra });
  await report([{ name: 'blog', version: 3, stores: [POSTS, DRAFTS] }]);
  await report([{ name: 'blog', version: 3, stores: [POSTS, DRAFTS] }]);
  await report([{ name: 'blog', version: 4, stores: [{ ...POSTS, indexes: [...POSTS.indexes, { name: 'by_tag', keyPath: ['tag', 'id'], unique: true, multiEntry: true }] }, DRAFTS] }]);
  // A database that could not be read is no sign it is gone.
  await report([{ name: 'blog', version: 4, error: 'timeout' }]);
  await report([]);
  check("a database's schema is an idb event: its version, stores, key paths, indexes and record counts, never its records", () => {
    assert.deepEqual(events[0], {
      id: 'q7m2xa.1',
      kind: 'idb',
      t: 1_789_208_121_000,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: 'https://blog.example.com/admin',
      page: 'page_a1b2c3d4_1',
      op: 'schema',
      origin: 'https://blog.example.com',
      db: 'blog',
      version: 3,
      stores: 2,
      records: 3,
      detail: { stores: [POSTS, DRAFTS] },
    });
  });
  check('the same schema again is not recorded; a changed one is; a database no longer listed is deleted', () => {
    assert.deepEqual(
      events.map((e) => [e.op, e.db, e.version]),
      [
        ['schema', 'blog', 3],
        ['schema', 'blog', 4],
        ['deleted', 'blog', undefined],
      ],
    );
    assert.deepEqual(events[1].detail.stores[0].indexes[1], { name: 'by_tag', keyPath: ['tag', 'id'], unique: true, multiEntry: true });
  });
}

{
  // A store of more records than the agent counts.
  const { activity, events } = makeRecorder();
  await activity.agentSchema(agent(), { at: 1, total: 1, databases: [{ name: 'mail', version: 2, stores: [{ ...POSTS, count: undefined, countOver: 10_000 }, DRAFTS, { ...DRAFTS, name: 'outbox', count: 3 }] }] });
  check("a store holding more records than the agent counts says so, and the database's records are said to be over their sum", () => {
    assert.deepEqual(events[0].detail.stores.map((st) => [st.name, st.count, st.countOver]), [['posts', undefined, 10_000], ['drafts', 0, undefined], ['outbox', 3, undefined]]);
    assert.deepEqual([events[0].records, events[0].recordsOver], [10_003, true]);
  });
}

{
  const { activity, events } = makeRecorder();
  const stores = Array.from({ length: 100 }, (_, i) => ({ name: `store-${i}-${'n'.repeat(150)}`, keyPath: 'k'.repeat(500), autoIncrement: false, count: i, indexes: Array.from({ length: 5 }, (_, j) => ({ name: `index ${j}`, keyPath: 'p'.repeat(100), unique: false, multiEntry: false })) }));
  await activity.agentSchema(agent(), { at: 1, total: 1, databases: [{ name: 'x'.repeat(500), version: 1, stores }] });
  check('a schema larger than an event holds keeps its first stores and says how many more it has; names and key paths are clipped', () => {
    const [event] = events;
    assert.ok(bytesOf(event) <= EVENT_MAX_BYTES && bytesOf({ ...event, detail: undefined }) <= EVENT_ROW_MAX_BYTES);
    assert.equal(event.stores, 100);
    assert.equal(event.more, 100 - event.detail.stores.length);
    assert.equal(event.db.length, STORAGE_LIMITS.nameChars);
    assert.ok(event.detail.stores.every((s) => s.keyPath.length === STORAGE_LIMITS.nameChars));
  });
}

{
  const { activity, sent, asked, env } = makeRecorder();
  await activity.watchIdb(7);
  await activity.watchIdb(7);
  env.storageKey = 'https://app.example.com/';
  await activity.watchIdb(7);
  await activity.handleEvent({ tabId: 7 }, 'Storage.indexedDBListUpdated', { origin: 'https://blog.example.com', storageKey: 'https://blog.example.com/', bucketId: '2' });
  await activity.handleEvent({ tabId: 7 }, 'Storage.indexedDBListUpdated', { origin: 'https://blog.example.com', storageKey: 'https://blog.example.com/', bucketId: '2' });
  await activity.handleEvent({ tabId: 7 }, 'Storage.indexedDBContentUpdated', { origin: 'https://blog.example.com', databaseName: 'blog', objectStoreName: 'posts' });
  const early = asked.length;
  await sleep(STORAGE_LIMITS.idbDebounceMs + 50);
  check("each storage key of a tab's page is tracked once, through the debugger's Storage domain", () => {
    assert.deepEqual(
      sent.map((s) => [s.method, s.params]),
      [
        ['Storage.getStorageKey', { frameId: 'MAIN' }],
        ['Storage.trackIndexedDBForStorageKey', { storageKey: 'https://blog.example.com/' }],
        ['Storage.getStorageKey', { frameId: 'MAIN' }],
        ['Storage.getStorageKey', { frameId: 'MAIN' }],
        ['Storage.trackIndexedDBForStorageKey', { storageKey: 'https://app.example.com/' }],
      ],
    );
  });
  check('a change to the list of databases asks the agents of that origin in the tab for its schema once it settles, and a change to records does not', () => {
    assert.equal(early, 0);
    assert.deepEqual(asked, [[7, 'https://blog.example.com']]);
  });
}

{
  // Chrome 125 to 141, which the manifest allows: Storage.getStorageKey is
  // Chrome 142's, and an older Chrome has Storage.getStorageKeyForFrame,
  // which it deprecates.
  const { activity, events, sent, env } = makeRecorder();
  env.refused = new Set(['Storage.getStorageKey']);
  await activity.watchIdb(7);
  await activity.drain();
  check("a Chrome without Storage.getStorageKey has the top frame's storage key from Storage.getStorageKeyForFrame, and tracks it", () => {
    assert.deepEqual(
      sent.map((s) => [s.method, s.params]),
      [
        ['Storage.getStorageKey', { frameId: 'MAIN' }],
        ['Storage.getStorageKeyForFrame', { frameId: 'MAIN' }],
        ['Storage.trackIndexedDBForStorageKey', { storageKey: 'https://blog.example.com/' }],
      ],
    );
    assert.deepEqual(events, []);
  });
}

{
  // The debugger cannot say when the databases change, whatever the reason:
  // no storage key, or a tracking it refuses. The schemas are then read
  // only at load and at Stop, and a database created and deleted between
  // is never seen.
  const { activity, events, sent, env } = makeRecorder();
  env.refused = new Set(['Storage.getStorageKey', 'Storage.getStorageKeyForFrame']);
  await activity.watchIdb(7);
  await activity.watchIdb(7);
  env.refused = new Set();
  await activity.watchIdb(7);
  env.storageKey = 'https://app.example.com/';
  env.refused = new Set(['Storage.trackIndexedDBForStorageKey']);
  await activity.watchIdb(7);
  await activity.watchIdb(7);
  await activity.drain();
  check('a tab whose databases the debugger cannot track is an untracked gap of idb events, said once until they are tracked again, never nothing at all', () => {
    assert.deepEqual(
      events.map((e) => [e.kind, e.reason, e.kinds, e.tab]),
      [
        ['gap', 'untracked', ['idb'], 7],
        ['gap', 'untracked', ['idb'], 7],
      ],
    );
  });
  check('a storage key whose tracking failed is asked to be tracked again next time', () => {
    assert.equal(sent.filter((s) => s.method === 'Storage.trackIndexedDBForStorageKey' && s.params.storageKey === 'https://app.example.com/').length, 2);
  });
  // The protocol's readers learn from docs/events.md which gaps carry `kinds` and `tab`.
  const rows = Object.fromEntries(
    readFileSync(new URL('../../docs/events.md', import.meta.url), 'utf8')
      .split('### `gap`')[1]
      .split('\n#')[0]
      .split('\n')
      .map((line) => [/^\| `(\w+)` \|/.exec(line)?.[1], line])
      .filter(([member]) => member),
  );
  check('docs/events.md names the untracked gap in its kinds and tab rows, which it carries', () => {
    assert.match(rows.kinds, /`untracked`/);
    assert.match(rows.tab, /`untracked`/);
  });
}

{
  const { activity, events, sent } = makeRecorder({ storage: false });
  await activity.watchIdb(7);
  await activity.agentSchema(agent(), { at: 1, total: 1, databases: [{ name: 'blog', version: 1, stores: [] }] });
  check('with Storage off no schema is read or recorded', () => {
    assert.deepEqual(sent, []);
    assert.deepEqual(events, []);
  });
}

{
  const { activity, events, asked } = makeRecorder();
  await activity.handleEvent({ tabId: 7 }, 'Storage.indexedDBListUpdated', { origin: 'https://blog.example.com' });
  await activity.drain();
  await sleep(STORAGE_LIMITS.idbDebounceMs + 50);
  activity.logEnabled({ tabId: 7 }, 0);
  await activity.handleEvent({ tabId: 7 }, 'Log.entryAdded', logEntry({}));
  await activity.agentStorage(agent(), { at: 1, area: 'local', op: 'baseline', total: 0, items: [] });
  check('nothing is asked or recorded after Stop', () => {
    assert.deepEqual(asked, []);
    assert.deepEqual(events, []);
  });
}

console.log('activity');
console.log(results.join('\n'));
