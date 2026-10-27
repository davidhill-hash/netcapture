// `netcapture timeline` against reference servers with the events feature and
// without it: a capture recorded with Light read as one list in time, each
// request under the action it started after, with its summary, as text and
// as JSON; the frames of a WebSocket read from its entries with --frames on;
// --around, --from, --to, --grep, --tab, --requests and --limit, the default
// limit of 200 lines and where to read on; a capture that recorded no page
// activity; and clear refusals of what it does not take.
//
//   node cli/tests/timeline-command.test.mjs
//
// Captures are uploaded straight through the protocol. The CLI runs with the
// server and the secret in an otherwise empty environment, so it reads no
// .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { presetRecord, resolvePolicy } from '../../extension/policy.js';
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
const ID = '20261016-120000-light-walk';
const MANY = '20261016-130000-network-only';
const OLD = '20261016-140000-release-1-0';
const POLLS = '20261016-150000-polls';
const LONG = '20261016-160000-long-load';
const SOCKETS = '20261016-170000-reconnecting';
const BROWSED = '20261016-180000-browsed';

const cli = async (base, args) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args, '--project', PROJECT], {
      env: { PATH: process.env.PATH, NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
};
const lines = (out) => out.stdout.trimEnd().split('\n');

const T = Date.UTC(2026, 9, 16, 12, 0, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const BLOG = 'https://blog.example.com';
const SETTINGS = { redactSecrets: false, scope: 'all-tabs', includeUrls: [], excludeUrls: [] };
const SERVER = { policy: true, events: true, blobs: false, maxChunkBytes: 20_000_000 };
const light = resolvePolicy({ record: presetRecord('light'), settings: SETTINGS, maskRules: 1, server: SERVER, pages: ['blog.example.com'], extension: '1.1.0', chrome: 155 });
const network = resolvePolicy({ record: presetRecord('network'), settings: SETTINGS, maskRules: 1, server: SERVER, extension: '1.1.0', chrome: 155 });

const entry = (t, method, url, type, fields = {}) => ({
  startedDateTime: iso(T + t),
  time: 12,
  request: { method, url: url.startsWith('/') ? `${BLOG}${url}` : url, headers: [] },
  response: { status: 200, headers: [], content: { size: 2, mimeType: 'application/json', text: '{}' } },
  _resourceType: type,
  _tabId: 3,
  _frameId: 'F1',
  _initiator: { type: 'script' },
  ...fields,
});
const status = (code) => ({ response: { status: code, headers: [], content: { size: 0, mimeType: 'text/html' } } });
// A WebSocket's entries, as capture.js records them: Chrome names no frame
// and no initiator for a socket.
const segment = (k, t, time, frames) => {
  const { _frameId, _initiator, ...socket } = entry(t, 'GET', 'wss://blog.example.com/live', 'WebSocket', { _requestId: 'W1', _segment: k, time });
  return { ...socket, ...status(101), ...(frames ? { _webSocketMessages: frames } : {}) };
};
const frame = (type, t, data) => ({ type, time: (T + t) / 1000, opcode: 1, data });
const ENTRIES = [
  entry(50, 'GET', '/admin/posts/42/edit', 'Document', { _requestId: 'D0', _initiator: { type: 'other' } }), // r0
  entry(3_200, 'GET', '/assets/app.css', 'Stylesheet', { _requestId: 'S1', _initiator: { type: 'parser' } }), // r1
  entry(3_058, 'POST', '/admin/posts/42', 'Document', { _requestId: 'P1', _initiator: { type: 'other' }, ...status(302) }), // r2
  entry(3_150, 'GET', '/admin/posts/42', 'Document', { _requestId: 'P1', _initiator: { type: 'other' } }), // r3
  segment(0, 5_020, 30), // r4
  segment(1, 5_050, 10_000, [frame('send', 5_100, '{"type":"subscribe"}'), frame('receive', 6_000, '{"event":"post.updated","id":42}')]), // r5
  entry(6_000, 'GET', '/api/notifications?since=1', 'XHR', { _requestId: 'N1' }), // r6
  entry(8_000, 'GET', '/api/notifications?since=2', 'XHR', { _requestId: 'N2' }), // r7
  entry(10_000, 'GET', '/api/notifications?since=3', 'XHR', { _requestId: 'N3' }), // r8
  entry(12_000, 'GET', '/api/notifications?since=4', 'XHR', { _requestId: 'N4' }), // r9
  segment(2, 15_050, 2_000, [frame('receive', 16_000, 'bye\u001b[2J')]), // r10
  entry(30_000, 'GET', '/api/late', 'XHR', { _requestId: 'L1' }), // r11
];
let k = 0;
const ev = (t, kind, fields = {}) => ({ id: `w7c2qe.${++k}`, kind, t: T + t, tab: 3, frame: 'F1', top: true, ...fields });
const EVENTS = [
  ev(0, 'session', { tab: undefined, frame: undefined, top: undefined, boot: 'w7c2qe', extension: '1.1.0', chrome: 155, detail: { policy: light } }), // e0
  ev(100, 'navigate', { url: `${BLOG}/admin/posts/42/edit`, title: 'Edit post – Blog admin', how: 'existing' }), // e1
  ev(2_000, 'input', { url: `${BLOG}/admin/posts/42/edit`, state: 'commit', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring update' }), // e2
  ev(3_058, 'link', { e: 'w7c2qe.3', req: 'P1', at: 'form:post[title]', match: 'exact' }), // e3
  ev(3_004, 'click', { url: `${BLOG}/admin/posts/42/edit`, role: 'button', name: 'Save', button: 0, count: 1 }), // e4
  ev(3_031, 'submit', { url: `${BLOG}/admin/posts/42/edit`, name: 'Edit post', method: 'POST', action: '/admin/posts/42' }), // e5
  ev(3_150, 'navigate', { url: `${BLOG}/admin/posts/42`, title: 'Spring update – Blog admin', how: 'load', type: 'differentDocument', cause: 'formSubmissionPost', req: 'P1' }), // e6
  ev(5_000, 'click', { url: `${BLOG}/admin/posts/42`, role: 'button', name: 'Live', button: 0, count: 1 }), // e7
  ev(20_000, 'mark', { frame: undefined, top: undefined, text: 'done\u001b[2J' }), // e8
];

/**
 * A proxy in front of `base` that counts the entries read through it and
 * how many were read at once at most, each answered 20 ms late so that
 * reads that are sent together are seen together.
 */
async function countingProxy(base) {
  const counts = { entries: 0, inFlight: 0, most: 0 };
  const proxy = createServer(async (req, res) => {
    const entry = req.url.includes('view=entry');
    if (entry) {
      counts.entries += 1;
      counts.most = Math.max(counts.most, ++counts.inFlight);
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const answer = await fetch(`${base}${req.url}`, { method: req.method, headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' }, body: chunks.length ? Buffer.concat(chunks) : undefined });
      const body = Buffer.from(await answer.arrayBuffer());
      if (entry) await new Promise((done) => setTimeout(done, 20));
      res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
      res.end(body);
    } finally {
      if (entry) counts.inFlight -= 1;
    }
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  return { base: `http://127.0.0.1:${proxy.address().port}`, counts, stop: () => new Promise((done) => proxy.close(done)) };
}

async function upload(base, { id, policy, events, entries }) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
      body: JSON.stringify({ project: PROJECT, captureId: id, ...body }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${body.op}: ${text}`);
    return JSON.parse(text);
  };
  await post({ op: 'start', label: 'walk', startedAt: iso(T), scope: 'all-tabs', bodies: 'text', redacted: false, policy });
  await post({ op: 'chunk', seq: 1, pages: [], entries, ...(events ? { events } : {}) });
  await post({ op: 'finish', endedAt: iso(T + 60_000), entries: entries.length, chunks: 1, ...(events ? { events: events.length } : {}) });
}

const LINES = [
  '20261016-120000-light-walk [blog]  policy: Light · pages blog.example.com · bodies text ≤2M · actions · credentials masked · cookies kept',
  '9 events · 12 requests · 18 of 18 lines',
  'a request is listed under the last action or page load in its tab that it started after, which is not to say that it caused it; "exact" and "carries" are recorded facts',
  '12:00:00.000  e0    session   started  extension 1.1.0  Chrome 155',
  '12:00:00.050  r0    200 GET    https://blog.example.com/admin/posts/42/edit  document',
  '12:00:00.100  e1    navigate  "https://blog.example.com/admin/posts/42/edit"  "Edit post – Blog admin"  (existing)',
  '12:00:02.000  e2    input     textbox "Title"  [field=post[title]]  = "Spring update"',
  '12:00:03.004  e4    click     button "Save"',
  '12:00:03.031  e5    submit    form "Edit post"  (POST /admin/posts/42)',
  '                    r2    302 POST   /admin/posts/42    +27ms  document · likely · carries e2 form:post[title]',
  '12:00:03.150  e6    navigate  "https://blog.example.com/admin/posts/42"  "Spring update – Blog admin"  (load, cause formSubmissionPost)',
  '                    r3    200 GET    /admin/posts/42     +0ms  document · exact: navigation',
  '                    +1 background (1 stylesheet)',
  '12:00:05.000  e7    click     button "Live"',
  '                    r4    101 GET    wss://blog.example.com/live    +20ms  websocket · likely · 3 entries',
  '                    r6    200 GET    /api/notifications?since=1   +1000ms  xhr · likely',
  '                    r7    200 GET    /api/notifications?since=2   +3000ms  xhr · likely',
  '                    r8    200 GET    /api/notifications?since=3   +5000ms  xhr · likely',
  '                    +1 background (1 xhr)',
  '12:00:20.000  e8    mark      "done\\u001b[2J"',
  '12:00:30.000  r11   200 GET    https://blog.example.com/api/late  xhr',
];

const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-timeline-command-' });
const bare = await startReferenceServer({ secret: SECRET, name: 'netcapture-timeline-command-bare-', env: { NETCAPTURE_FEATURES: 'policy' } });
// Features are independent: a server that keeps events and no policy.
const unpinned = await startReferenceServer({ secret: SECRET, name: 'netcapture-timeline-command-unpinned-', env: { NETCAPTURE_FEATURES: 'events' } });
try {
  await upload(server.base, { id: ID, policy: light, events: EVENTS, entries: ENTRIES });
  await upload(bare.base, { id: ID, policy: light, events: null, entries: ENTRIES });
  const many = Array.from({ length: 250 }, (_, i) => entry(i * 1_000, 'GET', `/api/items/${i}`, 'XHR', { _requestId: `M${i}` }));
  await upload(server.base, { id: MANY, policy: network, events: null, entries: many });
  // A page load with 25 requests listed under it, longer than a page of 10.
  await upload(server.base, {
    id: LONG,
    policy: light,
    events: [
      ev(0, 'navigate', { url: `${BLOG}/admin`, how: 'load', req: 'L0' }),
      ev(9_000, 'mark', { frame: undefined, top: undefined, text: 'loaded' }),
    ],
    entries: Array.from({ length: 25 }, (_, i) => entry(i * 10, 'GET', i ? `/assets/${i}.js` : '/admin', i ? 'Script' : 'Document', { _requestId: i ? `L${i}` : 'L0', _initiator: { type: 'parser' } })),
  });
  // A socket that reconnects every 30 s for 15 minutes: 30 channels, each a
  // handshake and a segment with one frame.
  await upload(server.base, {
    id: SOCKETS,
    policy: light,
    events: [],
    entries: Array.from({ length: 30 }, (_, i) => {
      const at = i * 30_000;
      const piece = (k, t, time, frames) => {
        const { _frameId, _initiator, ...socket } = entry(t, 'GET', 'wss://blog.example.com/live', 'WebSocket', { _requestId: `R${i}`, _segment: k, time });
        return { ...socket, ...status(101), ...(frames ? { _webSocketMessages: frames } : {}) };
      };
      return [piece(0, at, 5), piece(1, at + 5, 20_000, [frame('receive', at + 1_000, `hello ${i}`)])];
    }).flat(),
  });
  // A page polling every second for two minutes, recorded Network only.
  const polling = Array.from({ length: 120 }, (_, i) => entry(i * 1_000, 'GET', '/api/unread', 'XHR', { _requestId: `U${i}` }));
  await upload(server.base, { id: POLLS, policy: network, events: null, entries: polling });
  // Sockets recorded whole, one entry each without a request id: as release
  // 1.0.1 records one, its frames in seconds since the epoch; as a HAR
  // DevTools saves, its type in lower case; and as release 1.0.0 did, its
  // frames on Chrome's monotonic clock and its time 0.
  const whole = (t, url, type, time, frames) => {
    const { _frameId, _initiator, ...rest } = entry(t, 'GET', url, type, { time, _webSocketMessages: frames });
    return { ...rest, ...status(101) };
  };
  await upload(server.base, {
    id: OLD,
    policy: undefined,
    events: null,
    entries: [
      whole(1_000, 'wss://blog.example.com/a', 'WebSocket', 4_000, [frame('send', 1_100, 'hi'), frame('receive', 1_200, 'there')]),
      whole(2_000, 'wss://blog.example.com/b', 'websocket', 4_000, [frame('receive', 2_500, 'from devtools')]),
      whole(3_000, 'wss://blog.example.com/c', 'WebSocket', 0, [{ type: 'send', time: 5_234.5, opcode: 1, data: 'boot' }]),
    ],
  });

  const text = await cli(server.base, ['timeline', ID]);
  const json = await cli(server.base, ['timeline', ID, '--format', 'json']);
  const around = await cli(server.base, ['timeline', ID, '--around', 'e5', '--limit', '3']);
  const range = await cli(server.base, ['timeline', ID, '--from', '12:00:05', '--to', '12:00:20']);
  const early = await cli(server.base, ['timeline', ID, '--from', '11:55', '--to', '12:00:04']);
  const earlyTab = await cli(server.base, ['timeline', ID, '--tab', '3', '--from', '11:59', '--to', '12:00:04']);
  const grep = await cli(server.base, ['timeline', ID, '--grep', 'NOTIFICATIONS']);
  const none = await cli(server.base, ['timeline', ID, '--requests', 'none']);
  const all = await cli(server.base, ['timeline', ID, '--requests', 'all']);
  const frames = await cli(server.base, ['timeline', ID, '--frames', 'on']);
  const framesFrom = await cli(server.base, ['timeline', ID, '--frames', 'on', '--from', '12:00:16', '--format', 'json']);
  const otherTab = await cli(server.base, ['timeline', ID, '--tab', '4']);
  const limited = await cli(server.base, ['timeline', ID, '--limit', '2']);
  const folded = await cli(server.base, ['timeline', ID, '--around', 'r9', '--limit', '4']);
  const manyText = await cli(server.base, ['timeline', MANY]);
  const manyAll = await cli(server.base, ['timeline', MANY, '--limit', '0']);
  const old = await cli(server.base, ['timeline', OLD, '--frames', 'on']);
  const polled = await cli(server.base, ['timeline', POLLS]);
  // Read on as each page says, to the end.
  const longAll = await cli(server.base, ['timeline', LONG, '--requests', 'all', '--limit', '0']);
  const longPages = [];
  for (let more = []; longPages.length < 10; ) {
    const page = await cli(server.base, ['timeline', LONG, '--requests', 'all', '--limit', '10', ...more]);
    longPages.push(page);
    const said = / more with (--from|--around) (\S+)$/.exec(lines(page)[1]);
    if (!said) break;
    more = [said[1], said[2]];
  }
  const polledWindow = await cli(server.base, ['timeline', POLLS, '--from', '12:01', '--to', '12:01:29']);
  const refused = await cli(bare.base, ['timeline', ID]);
  // A person who only navigated, with the address bar and reloads, on a server that keeps no policy.
  await upload(unpinned.base, {
    id: BROWSED,
    policy: undefined,
    events: [
      ev(0, 'session', { tab: undefined, frame: undefined, top: undefined, boot: 'w7c2qe', extension: '1.1.0', chrome: 155 }),
      ev(100, 'navigate', { url: `${BLOG}/`, how: 'load', type: 'differentDocument', req: 'D0' }),
      ev(5_000, 'navigate', { url: `${BLOG}/`, how: 'load', type: 'reload', req: 'D1' }),
      ev(6_000, 'gap', { tab: undefined, frame: undefined, top: undefined, reason: 'agent-unavailable', since: T + 6_000 }),
    ],
    entries: [entry(100, 'GET', '/', 'Document', { _requestId: 'D0', _initiator: { type: 'other' } }), entry(5_000, 'GET', '/', 'Document', { _requestId: 'D1', _initiator: { type: 'other' } })],
  });
  // Network only on that server: a session and a gap, no page activity.
  await upload(unpinned.base, { id: MANY, policy: undefined, events: [ev(0, 'session', { tab: undefined, frame: undefined, top: undefined, boot: 'w7c2qe' }), ev(10, 'gap', { tab: undefined, frame: undefined, top: undefined, reason: 'worker-restart', since: T })], entries: many.slice(0, 3) });
  const browsed = await cli(unpinned.base, ['timeline', BROWSED]);
  const browsedTab = await cli(unpinned.base, ['timeline', BROWSED, '--tab', '4', '--format', 'json']);
  const unrecorded = await cli(unpinned.base, ['timeline', MANY]);
  const proxy = await countingProxy(server.base);
  const everyFrame = await cli(proxy.base, ['timeline', SOCKETS, '--frames', 'on', '--limit', '0']);
  const readAll = { ...proxy.counts };
  Object.assign(proxy.counts, { entries: 0, most: 0 });
  const someFrames = await cli(proxy.base, ['timeline', SOCKETS, '--frames', 'on', '--around', 'r20', '--limit', '4']);
  const readSome = { ...proxy.counts };
  Object.assign(proxy.counts, { entries: 0, most: 0 });
  const aroundFrame = await cli(proxy.base, ['timeline', SOCKETS, '--frames', 'on', '--around', 'r41#0', '--limit', '2', '--format', 'json']);
  const readFrame = { ...proxy.counts };
  await proxy.stop();
  const bad = {};
  for (const [name, args] of Object.entries({
    format: ['--format', 'yaml'],
    requests: ['--requests', 'some'],
    frames: ['--frames', 'yes'],
    limit: ['--limit', '-1'],
    limitWord: ['--limit', 'all'],
    around: ['--around', '29'],
    missing: ['--around', 'e99'],
    from: ['--from', '25:00'],
    to: ['--to', 'noon'],
    grep: ['--grep', '('],
    tab: ['--tab', 'three'],
  })) {
    bad[name] = await cli(server.base, ['timeline', ID, ...args]);
  }
  const noId = await cli(server.base, ['timeline']);

  check('timeline prints the summary, then the events and the requests in time, each request under the action it started after', () => {
    assert.equal(text.code, 0, text.stderr);
    assert.deepEqual(lines(text), LINES);
  });
  check('nothing a page wrote reaches the terminal as a control sequence', () => assert.ok(!/[\u0000-\u0009\u000b-\u001f]/.test(text.stdout + frames.stdout), JSON.stringify(text.stdout)));
  check('--format json gives the summary and each line as data', () => {
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.capture, ID);
    assert.equal(parsed.project, PROJECT);
    assert.equal(parsed.policy.preset, 'light');
    assert.deepEqual([parsed.events, parsed.requests, parsed.total, parsed.next, parsed.recorded], [9, 12, 18, null, true]);
    assert.equal(parsed.lines.length, 18);
    const r2 = parsed.lines.find((l) => l.r === 2);
    assert.deepEqual([r2.under, r2.offset, r2.label, r2.carries.map((c) => [c.e, c.at])], [5, 27, 'likely', [[2, 'form:post[title]']]]);
    assert.deepEqual(parsed.lines.find((l) => l.r === 4).rows, [4, 5, 10]);
    assert.deepEqual(parsed.lines.find((l) => l.type === 'background' && l.under === 7).requests, [9]);
  });
  check('--around centres the lines on an event, with where to read on', () => {
    // The page ends in e6's lines: the next begins around the first left out.
    assert.deepEqual(lines(around).slice(1), ['9 events · 12 requests · 3 of 18 lines · around e5; more with --around r3', LINES[2], ...LINES.slice(8, 11)]);
  });
  check('--around a request that would fold shows it', () => {
    assert.equal(folded.code, 0, folded.stderr);
    assert.ok(lines(folded).some((l) => /^ {20}r9 {4}200 GET {4}\/api\/notifications\?since=4 +\+7000ms {2}xhr · nearby · polling$/.test(l)), folded.stdout);
  });
  check('--from and --to keep what began between them, the end of the second given included', () => {
    assert.deepEqual(lines(range).slice(3), LINES.slice(13, 20));
    assert.match(lines(range)[1], /^9 events · 12 requests · 7 of 7 lines · from 12:00:05 · to 12:00:20$/);
  });
  check('--from before the capture began, as a time rounded down, is on its day, with --tab too', () => {
    assert.deepEqual(lines(early).slice(1), ['9 events · 12 requests · 10 of 10 lines · from 11:55 · to 12:00:04', LINES[2], ...LINES.slice(3, 13)]);
    assert.deepEqual(lines(earlyTab).slice(3), LINES.slice(4, 13));
  });
  check('--grep keeps the lines it finds, with what they are listed under', () => {
    assert.deepEqual(lines(grep).slice(3), [LINES[13], ...LINES.slice(15, 18)]);
    assert.match(lines(grep)[1], / · matching "NOTIFICATIONS"$/);
  });
  check('--requests none prints the events alone, --requests all every request with its label', () => {
    assert.deepEqual(lines(none).slice(3), LINES.slice(3).filter((l) => /^12:\d\d:\d\d\.\d{3} {2}e\d/.test(l)));
    assert.ok(lines(all).some((l) => /^ {20}r1 {4}200 GET {4}\/assets\/app\.css .*stylesheet · nearby$/.test(l)), all.stdout);
    assert.ok(!all.stdout.includes('background ('), all.stdout);
  });
  check("--frames on reads the WebSocket's entries and interleaves its frames by time, numbered across its segments", () => {
    assert.equal(frames.code, 0, frames.stderr);
    const at = lines(frames).indexOf(LINES[18]);
    assert.deepEqual(lines(frames).slice(at + 1, at + 4), [
      '12:00:05.100  r4#0  ws send   "{\\"type\\":\\"subscribe\\"}"',
      '12:00:06.000  r4#1  ws recv   "{\\"event\\":\\"post.updated\\",\\"id\\":42}"',
      '12:00:16.000  r4#2  ws recv   "bye\\u001b[2J"',
    ]);
    const parsed = JSON.parse(framesFrom.stdout);
    assert.deepEqual(parsed.lines.map((l) => [l.type, l.i ?? null]), [['frame', 2], ['event', null], ['request', null]]);
  });
  check('--tab keeps one tab: another holds nothing here', () => assert.deepEqual(lines(otherTab).slice(1), ['9 events · 12 requests · 0 of 0 lines · tab 4', LINES[2]]));
  check('--limit cuts the lines, and says where the next begin', () =>
    assert.deepEqual(lines(limited).slice(1), ['9 events · 12 requests · 2 of 18 lines; more with --from 12:00:00.100', LINES[2], LINES[3], LINES[4]]));
  check('by default at most 200 lines; a capture without page activity lists its requests by time and says so', () => {
    assert.equal(manyText.code, 0, manyText.stderr);
    const out = lines(manyText);
    assert.equal(out.length, 203);
    assert.equal(out[0], '20261016-130000-network-only [blog]  policy: Network only · bodies text ≤2M · credentials masked · cookies kept');
    assert.equal(out[1], '0 events · 250 requests · 200 of 250 lines; more with --from 12:03:20.000');
    assert.equal(out[2], 'page activity was not recorded: requests are listed by when they started');
    assert.equal(out[3], '12:00:00.000  r0    200 GET    https://blog.example.com/api/items/0  xhr');
    assert.equal(lines(manyAll).length, 253);
  });
  check('--frames on reads a socket recorded as one entry, as release 1.0 and DevTools record one, and says which frames have no time of day', () => {
    assert.equal(old.code, 0, old.stderr);
    assert.deepEqual(lines(old).slice(3), [
      '12:00:01.000  r0    101 GET    wss://blog.example.com/a  websocket',
      '12:00:01.100  r0#0  ws send   "hi"',
      '12:00:01.200  r0#1  ws recv   "there"',
      '12:00:02.000  r1    101 GET    wss://blog.example.com/b  websocket',
      '12:00:02.500  r1#0  ws recv   "from devtools"',
      '12:00:03.000  r2    101 GET    wss://blog.example.com/c  websocket',
      '12:00:03.000  r2    ws        1 frame with no wall-clock time, not placed',
    ]);
  });
  check('--from and --to keep the polls listed under nothing that began between them, folded', () => {
    assert.deepEqual(lines(polled).slice(-1), ['12:00:03.000        +117 background (117 xhr)']);
    assert.deepEqual(lines(polledWindow).slice(1), ['0 events · 120 requests · 1 of 1 lines · from 12:01 · to 12:01:29', 'page activity was not recorded: requests are listed by when they started', '12:01:00.000        +30 background (30 xhr)']);
  });
  check('reading on as each page says reaches the end of lines longer than a page, every line printed', () => {
    const every = lines(longAll).slice(3);
    assert.equal(every.length, 27);
    assert.ok(longPages.length <= 4, longPages.map((p) => lines(p)[1]).join('\n'));
    assert.match(lines(longPages[0])[1], /^2 events · 25 requests · 10 of 27 lines · requests all; more with --around r9$/);
    assert.equal(lines(longPages.at(-1))[1].includes('more with'), false);
    const seen = new Set(longPages.flatMap((p) => lines(p).slice(3)));
    assert.deepEqual(every.filter((l) => !seen.has(l)), []);
  });
  check("--frames on reads the channels' entries through one pool, and for a page only the channels that run into it", () => {
    assert.equal(everyFrame.code, 0, everyFrame.stderr);
    assert.equal(lines(everyFrame).filter((l) => / ws recv {3}"hello \d+"$/.test(l)).length, 30);
    assert.deepEqual([readAll.entries, readAll.most > 2], [60, true], JSON.stringify(readAll));
    assert.equal(someFrames.code, 0, someFrames.stderr);
    // The lines around r20 without frames are those of r18 to r24: the
    // channels from r16, whose frame could come before r18, to r24.
    assert.deepEqual(lines(someFrames).slice(1), [
      '0 events · 60 requests · 4 of 35 lines · around r20 · frames of 5 of 30 channels, those that run into these lines; more with --from 12:05:31.000',
      'a request is listed under the last action or page load in its tab that it started after, which is not to say that it caused it; "exact" and "carries" are recorded facts',
      '12:04:31.000  r18#0  ws recv   "hello 9"',
      '12:05:00.000  r20   101 GET    wss://blog.example.com/live  websocket · 2 entries',
      '12:05:01.000  r20#0  ws recv   "hello 10"',
      '12:05:30.000  r22   101 GET    wss://blog.example.com/live  websocket · 2 entries',
    ]);
    assert.deepEqual([readSome.entries, readSome.most > 2], [10, true], JSON.stringify(readSome));
    const parsed = JSON.parse(aroundFrame.stdout);
    assert.equal(aroundFrame.code, 0, aroundFrame.stderr);
    assert.deepEqual(parsed.lines.map((l) => [l.type, l.r, l.i ?? null]), [['frame', 40, 0], ['request', 42, null]]);
    assert.deepEqual(parsed.frames, { channels: 30, read: 3 });
    assert.deepEqual(readFrame.entries, 6, JSON.stringify(readFrame));
  });
  check('a capture that recorded only navigations, on a server that keeps no policy, says its requests are listed under them', () => {
    assert.equal(browsed.code, 0, browsed.stderr);
    assert.equal(lines(browsed)[0], `${BROWSED} [blog]  policy: not recorded (bodies text)`);
    assert.equal(lines(browsed)[2], LINES[2]);
    assert.ok(lines(browsed).some((l) => /^ {20}r1 +200 GET {4}\/ +\+0ms {2}document · exact: navigation$/.test(l)), browsed.stdout);
    assert.equal(JSON.parse(browsedTab.stdout).recorded, true, 'in any tab');
    assert.equal(lines(unrecorded)[2], 'page activity was not recorded: requests are listed by when they started');
  });
  check('a flag that is not one it takes is refused, with what it takes', () => {
    const said = Object.fromEntries(Object.entries(bad).map(([name, out]) => [name, [out.code, out.stderr.trim()]]));
    assert.deepEqual(said, {
      format: [1, '--format takes text or json'],
      requests: [1, '--requests takes api, all or none'],
      frames: [1, '--frames takes on or off'],
      limit: [1, '--limit takes a number of lines, such as 50, or 0 for all of them'],
      limitWord: [1, '--limit takes a number of lines, such as 50, or 0 for all of them'],
      around: [1, '--around takes an event, a request or a frame, as e29, r618 or r402#17'],
      missing: [1, `no e99 in ${ID}`],
      from: [1, '--from takes a time of day in UTC, as 10:15, 10:15:21 or 10:15:21.402'],
      to: [1, '--to takes a time of day in UTC, as 10:15, 10:15:21 or 10:15:21.402'],
      grep: [1, '--grep takes a regular expression: Invalid regular expression: /(/i: Unterminated group'],
      tab: [1, '--tab takes a tab, as 3'],
    });
    assert.equal(noId.code, 1);
    assert.equal(noId.stderr.trim(), 'timeline takes the id of a capture');
  });
  check('a server without the events feature is refused, with the reason', () => {
    assert.equal(refused.code, 1);
    assert.equal(refused.stderr.trim(), 'this server does not store page activity (no "events" feature)');
  });
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await bare.stop();
  await unpinned.stop();
}

console.log('timeline command');
console.log(results.join('\n'));
