// How `netcapture timeline` reads a capture (cli/timeline.mjs): its events
// and its requests in time, each request listed under the last action, or
// page load, of its tab that it started after, within 10 seconds, scored,
// labelled exact, likely or nearby, and folded when it is background; a live
// channel's entries read as one; the lines and their selection (--around,
// --from, --to, --grep, --limit), the JSON form, references and times as the
// command line gives them, and strings a page wrote printed so that they
// cannot pass for anything else.
//
//   node cli/tests/timeline.test.mjs

import assert from 'node:assert/strict';

import { clock } from '../lib/events.mjs';
import {
  ACTIVITY,
  DEFAULT_LIMIT,
  POLL_COUNT,
  POLL_MS,
  QUICK_MS,
  SKEW_MS,
  TRIGGERS,
  WINDOW_MS,
  activityRecorded,
  buildTimeline,
  channelsOf,
  findRef,
  lineJson,
  parseClock,
  parseRef,
  selectLines,
  spanOf,
  summaryLines,
  timelineLines,
  withFrames,
} from '../timeline.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const T = Date.UTC(2026, 8, 12, 10, 15, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const BLOG = 'https://blog.example.com';

// --- a walk through a blog's admin, in one tab --------------------------------
//
// The person opens a post from the list (e2, e3), types a new title (e4, e5),
// which the page autosaves, and saves it (e7, e8), which POSTs the form and
// is redirected to the post (e10); then scrolls (e11) and marks a moment
// (e12). Meanwhile the page polls for notifications, and a GraphQL client
// asks for the unread count, both on timers.

let en = 0;
const ev = (t, kind, fields = {}) => ({ n: en, seq: 1, id: `k3f9qa.${++en}`, kind, t: T + t, tab: 3, frame: 'F1', top: true, ...fields });
const session = ev(0, 'session', { tab: undefined, frame: undefined, top: undefined, boot: 'k3f9qa', extension: '1.1.0', chrome: 155 });
const existing = ev(100, 'navigate', { url: `${BLOG}/admin/posts`, title: 'Posts – Blog admin', how: 'existing' });
const clickEdit = ev(14_012, 'click', { url: `${BLOG}/admin/posts`, role: 'link', name: 'Edit', button: 0, count: 1 });
const openEdit = ev(14_106, 'navigate', { url: `${BLOG}/admin/posts/42/edit`, title: 'Edit post – Blog admin', how: 'load', type: 'differentDocument', cause: 'anchorClick', req: 'D1' });
const typing = ev(18_000, 'input', { url: `${BLOG}/admin/posts/42/edit`, state: 'start', role: 'textbox', name: 'Title', field: 'post[title]' });
const title = ev(18_550, 'input', { url: `${BLOG}/admin/posts/42/edit`, state: 'commit', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring update (revised)' });
const autosaved = ev(19_020, 'link', { e: title.id, req: 'A1', at: 'body:$.title', match: 'typing' });
const clickSave = ev(21_004, 'click', { url: `${BLOG}/admin/posts/42/edit`, role: 'button', name: 'Save', button: 0, count: 1 });
const submit = ev(21_031, 'submit', { url: `${BLOG}/admin/posts/42/edit`, name: 'Edit post', method: 'POST', action: '/admin/posts/42', override: 'PATCH' });
const posted = ev(21_058, 'link', { e: title.id, req: 'P1', at: 'form:post[title]', match: 'exact' });
const saved = ev(21_150, 'navigate', { url: `${BLOG}/admin/posts/42`, title: 'Spring update – Blog admin', how: 'load', type: 'differentDocument', cause: 'formSubmissionPost', req: 'P1' });
const scroll = ev(30_000, 'scroll', { url: `${BLOG}/admin/posts/42`, role: 'document', x: 0, y: 1200, maxY: 4000 });
const mark = ev(45_000, 'mark', { frame: undefined, top: undefined, text: 'the save took too long' });
const EVENTS = [session, existing, clickEdit, openEdit, typing, title, autosaved, clickSave, submit, posted, saved, scroll, mark];

let rn = 0;
const row = (t, method, url, type, fields = {}) => ({
  n: rn++,
  at: iso(T + t),
  ms: 40,
  method,
  url: url.startsWith('/') ? `${BLOG}${url}` : url,
  status: 200,
  type,
  size: 120,
  hasBody: true,
  posted: method !== 'GET',
  tab: 3,
  page: 'page_1',
  frame: 'F1',
  initiator: 'script',
  ...fields,
});
const ROWS = [
  row(50, 'GET', '/admin/posts', 'Document', { req: 'D0', initiator: 'other' }), // r0
  row(5_000, 'POST', '/graphql', 'Fetch', { req: 'G1', op: 'graphql:Unread' }), // r1
  row(12_000, 'GET', '/api/notifications?since=1', 'XHR', { req: 'N1' }), // r2
  row(14_106, 'GET', '/admin/posts/42/edit', 'Document', { req: 'D1', initiator: 'other' }), // r3
  // Filed in the order they finished: the script before the stylesheet that started first.
  row(14_141, 'GET', '/assets/app.js', 'Script', { req: 'S2', initiator: 'parser' }), // r4
  row(14_140, 'GET', '/assets/app.css', 'Stylesheet', { req: 'S1', initiator: 'parser' }), // r5
  row(14_160, 'GET', 'https://cdn.example.com/logo.png', 'Image', { req: 'S3', initiator: 'parser' }), // r6
  row(14_300, 'GET', '/api/posts/42', 'XHR', { req: 'X1' }), // r7
  row(15_000, 'POST', '/graphql', 'Fetch', { req: 'G2', op: 'graphql:Unread' }), // r8
  row(16_000, 'GET', '/api/notifications?since=2', 'XHR', { req: 'N2' }), // r9
  row(19_020, 'PUT', '/admin/posts/42/autosave', 'Fetch', { req: 'A1' }), // r10
  row(19_500, 'POST', '/graphql', 'Fetch', { req: 'G3', op: 'graphql:Unread' }), // r11
  row(20_000, 'GET', '/api/notifications?since=3', 'XHR', { req: 'N3' }), // r12
  row(20_980, 'GET', '/api/presence', 'XHR', { req: 'X2' }), // r13: 24 ms before the click, past the skew
  row(20_994, 'GET', '/api/drafts', 'Fetch', { req: 'X3' }), // r14: 10 ms before it, within the skew
  row(21_058, 'POST', '/admin/posts/42', 'Document', { req: 'P1', status: 302, initiator: 'other' }), // r15
  row(21_150, 'GET', '/admin/posts/42', 'Document', { req: 'P1', initiator: 'other' }), // r16
  row(21_300, 'GET', '/sw/sync', 'Fetch', { req: 'SW1', frame: undefined, initiator: 'other', target: 'service_worker' }), // r17
  // A WebSocket's entries, as Chrome reports a socket: no frame and no initiator.
  row(22_000, 'GET', 'wss://blog.example.com/live', 'WebSocket', { req: 'W1', status: 101, ms: 30, size: 0, hasBody: false, frame: undefined, initiator: undefined }), // r18
  row(23_000, 'POST', '/graphql', 'Fetch', { req: 'G4', op: 'graphql:Unread' }), // r19
  row(23_500, 'POST', '/graphql', 'Fetch', { req: 'G5', op: 'graphql:SearchPosts' }), // r20
  row(24_000, 'GET', '/api/notifications?since=4', 'XHR', { req: 'N4' }), // r21
  row(30_400, 'GET', '/api/posts?page=2', 'XHR', { req: 'X4', initiator: 'other' }), // r22
  row(30_410, 'GET', 'https://pay.example.com/api/rates', 'XHR', { req: 'X5', initiator: 'other', frame: 'F2' }), // r23
  row(30_500, 'GET', '/assets/lazy.png', 'Image', { req: 'S4', initiator: 'parser' }), // r24
  row(32_000, 'GET', 'wss://blog.example.com/live', 'WebSocket', { req: 'W1', status: 101, ms: 10_000, size: 0, hasBody: false, frame: undefined, initiator: undefined }), // r25
  row(40_000, 'GET', '/api/notifications?since=5', 'XHR', { req: 'N5' }), // r26
  row(40_100, 'GET', '/assets/late.png', 'Image', { req: 'S5', initiator: 'parser' }), // r27
  row(42_000, 'GET', 'wss://blog.example.com/live', 'WebSocket', { req: 'W1', status: 101, ms: 3_000, size: 0, hasBody: false, frame: undefined, initiator: undefined }), // r28
];

const tl = buildTimeline(EVENTS, ROWS);
/** Where request r<n> is listed, and as what: [e<n> it is listed under or null, label, score]. */
const placed = (n) => {
  const q = tl.byRow.get(n);
  return [q.anchor?.e ?? null, q.label, q.score];
};

check('the rule: 20 ms of skew, a window of 10 s, polls by 3 in 30 s, and the triggers of the design', () => {
  assert.equal(SKEW_MS, 20);
  assert.equal(WINDOW_MS, 10_000);
  assert.equal(QUICK_MS, 100);
  assert.equal(POLL_MS, 30_000);
  assert.equal(POLL_COUNT, 3);
  assert.equal(DEFAULT_LIMIT, 200);
  assert.deepEqual([...TRIGGERS], ['click', 'submit', 'key', 'input', 'file', 'drag', 'dialog', 'scroll']);
});

check('events and requests are read in time, not by n, and an event comes first in a tie', () => {
  const tops = tl.items.map((item) => (item.type === 'event' ? `e${item.e}` : `r${item.request.r}`));
  assert.deepEqual(tops.slice(0, 4), ['e0', 'r0', 'e1', 'r2']);
  assert.deepEqual(tl.byRow.get(5).anchor, tl.byRow.get(4).anchor);
  const under = tl.items.find((item) => item.e === 3).requests.map((q) => q.r);
  assert.deepEqual(under, [3, 5, 4, 6, 7, 8, 9], 'the stylesheet that started first, before the script filed before it');
  const tie = buildTimeline([ev(1_000, 'click', { name: 'A' })], [{ ...row(1_000, 'GET', '/x', 'XHR'), n: 0 }]);
  assert.deepEqual(tie.items.map((item) => item.type), ['event']);
  assert.equal(tie.items[0].requests[0].offset, 0);
});

check("a navigation's document is exact under it; a redirect's earlier hop is listed under the action it started after", () => {
  assert.deepEqual(placed(3).slice(0, 2), [3, 'exact']);
  assert.equal(tl.byRow.get(3).exact, 'navigation');
  assert.equal(tl.byRow.get(16).exact, 'navigation');
  assert.equal(tl.byRow.get(16).anchor.e, 10);
  assert.deepEqual(placed(15), [8, 'likely', 8], 'the POST: not GET, a document, same frame, within 100 ms of the submit');
  assert.equal(tl.byRow.get(15).exact, null);
  assert.equal(tl.byRow.get(15).offset, 27);
});

check("a redirect's earlier hop is the submit's even when it started within 20 ms of the page it was redirected to, as on a fast server", () => {
  const fast = [{ ...ROWS[15], at: iso(T + 21_143) }, ROWS[16]];
  const quick = buildTimeline([clickSave, submit, saved], fast);
  assert.deepEqual([quick.byRow.get(15).anchor.e, quick.byRow.get(15).label, quick.byRow.get(15).exact], [8, 'likely', null]);
  assert.deepEqual([quick.byRow.get(16).anchor.e, quick.byRow.get(16).exact], [10, 'navigation']);
  // A navigation's window opens at its document, the network's own clock: no skew before it.
  const before = { ...row(21_140, 'GET', '/api/drafts', 'Fetch', { req: 'X9' }), n: 50 };
  assert.equal(buildTimeline([submit, saved], [...fast, before]).byRow.get(50).anchor.e, 8);
});

check("a text field's own scroll, as typing moves its caret, takes no request", () => {
  const caret = ev(18_100, 'scroll', { url: typing.url, role: 'textbox', name: 'Title', x: 16, y: 0, maxY: 0 });
  const box = { ...row(18_400, 'PUT', '/admin/posts/42/autosave', 'Fetch', { req: 'A9' }), n: 60 };
  const read = buildTimeline([typing, caret], [box]);
  assert.equal(read.byRow.get(60).anchor.e, typing.n);
  assert.ok(read.items.some((item) => item.e === caret.n), 'it is a line of its own all the same');
  for (const role of ['searchbox', 'combobox', 'spinbutton']) {
    assert.equal(buildTimeline([typing, { ...caret, role }], [box]).byRow.get(60).anchor.e, typing.n, role);
  }
});

check('the score: method, type, same frame, initiator, quickness, static types, polling', () => {
  assert.deepEqual(placed(10), [5, 'likely', 8], 'the autosave: PUT 3, fetch 2, same frame 2, script 1');
  assert.deepEqual(placed(13), [5, 'likely', 5], 'an XHR by script in the same frame, 2.4 s after the commit');
  assert.deepEqual(placed(22), [11, 'likely', 4], 'an XHR of the same frame after a scroll');
  assert.deepEqual(placed(23), [11, 'nearby', 2], 'one of another frame, after the same scroll');
  assert.deepEqual(placed(5), [3, 'nearby', -2], 'a stylesheet after a page load');
  assert.deepEqual(placed(4), [3, 'nearby', 0], 'a script it parsed');
  assert.deepEqual(placed(7), [3, 'likely', 3], 'an XHR after a page load: no action, so no frame or quickness to compare');
});

check("an offset is in whole milliseconds, as entries' times are: a document at its navigation's millisecond is +0ms", () => {
  // Chrome's wallTime has a fraction; startedDateTime keeps the millisecond.
  const nav = { ...openEdit, t: openEdit.t + 0.7 };
  const fine = buildTimeline([nav], ROWS.filter((r) => r.req === 'D1'));
  assert.equal(fine.byRow.get(3).offset, 0);
  assert.equal(fine.byRow.get(3).exact, 'navigation');
});

check('the skew: a request 20 ms or less before an action is listed under it, one further before under the one before', () => {
  assert.deepEqual(placed(14).slice(0, 2), [7, 'likely']);
  assert.equal(tl.byRow.get(14).offset, -10);
  assert.deepEqual(placed(13).slice(0, 2), [5, 'likely']);
  assert.equal(tl.byRow.get(13).offset, 2_430);
});

check('a scroll takes only XHR and fetch; an image after it stays with the page load before, within its 10 s', () => {
  assert.deepEqual(placed(24), [10, 'nearby', -2]);
  assert.deepEqual(placed(22).slice(0, 1), [11]);
});

check('nothing is listed under an action more than 10 s after it, or before the first', () => {
  assert.equal(tl.byRow.get(0).anchor, null, 'before the first');
  assert.equal(tl.byRow.get(2).anchor, null, '11.9 s after the page shown at Start');
  assert.equal(tl.byRow.get(26).anchor, null, '10 s after the scroll, exactly');
  assert.equal(tl.byRow.get(27).anchor, null);
  assert.equal(tl.byRow.get(0).label, null);
});

check('polling: the same method, URL without its query and operation three times in the 30 s before, op-aware', () => {
  assert.equal(tl.byRow.get(12).polling, 2);
  assert.deepEqual(placed(21), [10, 'nearby', 0], 'the fourth notifications poll in 30 s: 3, less 3');
  assert.equal(tl.byRow.get(21).polling, 3);
  assert.deepEqual(placed(19), [10, 'nearby', 3], 'the fourth unread count: a POST scores 6, less 3, and a poll a timer could have sent is not likely by its score');
  assert.deepEqual(placed(20), [10, 'likely', 6], 'another operation of the same endpoint is not that poll');
  assert.equal(tl.byRow.get(20).polling, 0);
});

check('a request a person repeats is likely, polls or not: one that follows its action within 100 ms, in its frame', () => {
  // "Load more" clicked five times, 4 s apart, each asking for the next page 30 ms later.
  const B = 300_000;
  const clicks = [0, 1, 2, 3, 4].map((i) => ev(B + i * 4_000, 'click', { url: `${BLOG}/admin/posts`, role: 'button', name: 'Load more' }));
  const pages = clicks.map((click, i) => ({ ...row(B + i * 4_000 + 30, 'GET', `/api/posts?page=${i + 2}`, 'Fetch', { req: `M${i}` }), n: i }));
  // And a poll by timer 2 s after the last click: no request that click made.
  const timer = [0, 1, 2, 3].map((i) => ({ ...row(B + 9_000 + i * 3_000, 'GET', '/api/unread', 'Fetch', { req: `U${i}` }), n: 10 + i }));
  const read = buildTimeline(clicks, [...pages, ...timer]);
  const q = (n) => read.byRow.get(n);
  assert.deepEqual([3, 4].map((n) => [q(n).polling, q(n).score, q(n).label]), [[3, 3, 'likely'], [4, 3, 'likely']], 'fetch 2, script 1, frame 2, quick 1, less 3');
  assert.ok(timelineLines(read).some((l) => l.request?.r === 4), 'the fifth is listed');
  assert.deepEqual([q(13).polling, q(13).anchor.e, q(13).score, q(13).label], [3, clicks[4].n, 2, 'nearby']);
  // A POST poll under an action, in its frame but not within 100 ms of it: 5, and not likely.
  const posts = [0, 1, 2, 3].map((i) => ({ ...row(B + 16_200 + i * 500, 'POST', '/graphql', 'Fetch', { req: `G${i}`, op: 'graphql:Unread' }), n: 20 + i }));
  const late = buildTimeline([...clicks, ev(B + 17_000, 'click', { url: `${BLOG}/admin/posts`, role: 'button', name: 'Filter' })], posts);
  assert.deepEqual([late.byRow.get(23).polling, late.byRow.get(23).score, late.byRow.get(23).label], [3, 5, 'nearby']);
});

check('polling counts what began in the 30 s before, of one method; HEAD and OPTIONS score as GET does', () => {
  // Requests listed under nothing, in a tab with no action.
  const at = (t, method, url, n) => ({ ...row(t, method, url, 'XHR', { req: `Q${n}`, tab: 7 }), n });
  const B = 100_000;
  const read = buildTimeline(
    [],
    [
      // Three before, the first 30.001 s back: two in the window.
      at(B, 'GET', '/api/a?x=1', 0),
      at(B + 10_000, 'GET', '/api/a?x=2', 1),
      at(B + 20_000, 'GET', '/api/a?x=3', 2),
      at(B + 30_001, 'GET', '/api/a?x=4', 3),
      // Three before, the first 29.999 s back: a poll.
      at(B + 200_000, 'GET', '/api/b', 4),
      at(B + 210_000, 'GET', '/api/b', 5),
      at(B + 220_000, 'GET', '/api/b', 6),
      at(B + 229_999, 'GET', '/api/b', 7),
      // Another method of that URL is not that poll.
      at(B + 229_999, 'POST', '/api/b', 8),
      // HEAD and OPTIONS ask for what is there, as GET does.
      at(B + 400_000, 'HEAD', '/api/c', 9),
      at(B + 400_100, 'OPTIONS', '/api/d', 10),
    ],
  );
  const q = (n) => read.byRow.get(n);
  assert.deepEqual([q(3).polling, q(3).shown], [2, true], '30.001 s back is out of the window');
  assert.deepEqual([q(7).polling, q(7).score, q(7).shown], [3, 0, false], '29.999 s back is in it: 3, less 3');
  assert.deepEqual([q(8).polling, q(8).score], [0, 6]);
  assert.deepEqual([q(9).score, q(10).score], [3, 3], 'an XHR by script, and no more');
});

check("a service worker's request is background unless it carries a value", () => {
  assert.deepEqual(placed(17).slice(0, 2), [10, 'background']);
  const linked = buildTimeline([saved, ev(21_400, 'link', { e: title.id, req: 'SW1', at: 'query:q' })], ROWS);
  assert.equal(linked.byRow.get(17).label, 'likely');
});

check("a live channel's entries are one request, in the place of its first, its time to the end of its last", () => {
  const ws = tl.byRow.get(18);
  assert.equal(tl.byRow.get(25), ws);
  assert.equal(tl.byRow.get(28), ws);
  assert.deepEqual(ws.rows, [18, 25, 28]);
  assert.equal(ws.ms, 23_000);
  assert.deepEqual(placed(18), [10, 'likely', 3], 'a WebSocket 2, opened by a script 1, though Chrome names neither its frame nor its initiator');
  assert.equal(tl.requests.length, ROWS.length - 2);
  assert.deepEqual(channelsOf(tl).map((c) => [c.request.r, c.rows]), [[18, [18, 25, 28]]]);
});

check('a WebSocket opened on load, or more than 100 ms after a click, is listed: only a script opens one', () => {
  const load = ev(50_000, 'navigate', { url: `${BLOG}/admin/live`, how: 'load', req: 'D5' });
  const click = ev(52_000, 'click', { url: `${BLOG}/admin/live`, role: 'button', name: 'Live' });
  const socket = (t, req, n) => ({ ...row(t, 'GET', 'wss://blog.example.com/live', 'WebSocket', { req, status: 101, frame: undefined, initiator: undefined }), n });
  const read = buildTimeline([load, click], [{ ...row(50_000, 'GET', '/admin/live', 'Document', { req: 'D5', initiator: 'other' }), n: 0 }, socket(50_800, 'W5', 1), socket(52_300, 'W6', 2)]);
  assert.deepEqual([read.byRow.get(1).anchor.e, read.byRow.get(1).label, read.byRow.get(1).score], [load.n, 'likely', 3]);
  assert.deepEqual([read.byRow.get(2).anchor.e, read.byRow.get(2).label, read.byRow.get(2).score], [click.n, 'likely', 3]);
  const text = timelineLines(read).map((l) => l.text);
  assert.ok(!text.some((l) => l.includes('background')), text.join('\n'));
  assert.equal(text.filter((l) => / websocket · likely$/.test(l)).length, 2, text.join('\n'));
});

check('a value a request carries is a recorded fact, on the hop it went in, and makes the request likely', () => {
  assert.deepEqual(tl.byRow.get(10).links.map((l) => [l.e, l.link.at, l.link.match]), [[5, 'body:$.title', 'typing']]);
  assert.deepEqual(tl.byRow.get(15).links.map((l) => [l.e, l.link.at]), [[5, 'form:post[title]']]);
  assert.deepEqual(tl.byRow.get(16).links, []);
  // A request that would be nearby by its score is likely when it carries one.
  const quiet = buildTimeline([scroll, ev(30_500, 'link', { e: title.id, req: 'X5', at: 'query:rate' })], ROWS);
  assert.equal(quiet.byRow.get(23).label, 'likely');
});

check('resource types are compared in any letter case, as a HAR DevTools saves names them: xhr, fetch, websocket', () => {
  // As `import` stores such a HAR, and as Chrome's protocol names them: read alike.
  const lower = (r) => ({ ...r, type: r.type.toLowerCase() });
  const same = (events, rows) => {
    const [upper, low] = [buildTimeline(events, rows), buildTimeline(events, rows.map(lower))];
    assert.deepEqual(timelineLines(low, { requests: 'all' }).map((l) => l.text), timelineLines(upper, { requests: 'all' }).map((l) => l.text));
    assert.deepEqual(timelineLines(low).map((l) => l.text), timelineLines(upper).map((l) => l.text));
    assert.deepEqual(
      low.requests.map((q) => [q.r, q.score, q.label, q.shown, q.channel, q.rows.length]),
      upper.requests.map((q) => [q.r, q.score, q.label, q.shown, q.channel, q.rows.length]),
    );
    return low;
  };
  same(EVENTS, ROWS);
  // No events, as a HAR from DevTools: a GET fetch is shown, an image folds, a socket's entries are one.
  const har = same([], ROWS);
  assert.deepEqual([har.byRow.get(7).shown, har.byRow.get(7).score], [true, 3], 'a GET XHR by script');
  assert.deepEqual([har.byRow.get(6).shown, har.byRow.get(6).score], [false, -2], 'an image');
  assert.equal(har.byRow.get(25), har.byRow.get(18), "a socket's entries");
  // A scroll takes a lower-case xhr.
  assert.equal(buildTimeline([scroll], ROWS.map(lower)).byRow.get(22).anchor.e, scroll.n);
});

check("a single-page app's route change is no page load: the click before it keeps the requests after it", () => {
  const B = 70_000;
  const posts = ev(B, 'click', { url: `${BLOG}/admin`, role: 'link', name: 'Posts' });
  const route = ev(B + 5, 'navigate', { url: `${BLOG}/admin/posts`, how: 'same-document', type: 'historyApi' });
  const fetched = { ...row(B + 45, 'GET', '/api/posts', 'Fetch', { req: 'R1' }), n: 0 };
  const read = buildTimeline([posts, route], [fetched]);
  const q = read.byRow.get(0);
  assert.deepEqual([q.anchor.e, q.label, q.score, q.offset], [posts.n, 'likely', 6, 45], 'fetch 2, script 1, the same frame 2, within 100 ms 1');
  assert.deepEqual(read.items.find((item) => item.e === route.n).requests, [], 'the route has none under it');
  // A page restored from the back/forward cache is a page shown: what it asks for then is listed under it.
  const back = ev(B + 1_000, 'navigate', { url: `${BLOG}/admin`, how: 'back-forward', type: 'backForward' });
  const restored = buildTimeline([posts, route, back], [fetched, { ...row(B + 1_030, 'GET', '/api/session', 'Fetch', { req: 'R2' }), n: 1 }]);
  assert.deepEqual([restored.byRow.get(1).anchor.e, restored.byRow.get(1).label, restored.byRow.get(1).score], [back.n, 'likely', 3], 'no frame or quickness to compare with a navigation');
  assert.equal(restored.byRow.get(0).anchor.e, posts.n);
});

check("an action takes only its own page's requests: a click while a slow server answers takes none of the next page's", () => {
  // The person clicks Edit, the document is asked for, and the server takes
  // two seconds; meanwhile the person clicks again on the page still shown,
  // whose keepalive goes out before the next page is committed.
  const B = 60_000;
  const on = (page) => ({ url: `${BLOG}/admin/posts`, page });
  const edit = ev(B, 'click', { ...on('page_1'), role: 'link', name: 'Edit' });
  const load = ev(B + 5, 'navigate', { url: `${BLOG}/admin/posts/42/edit`, page: 'page_2', how: 'load', cause: 'anchorClick', req: 'D8' });
  const again = ev(B + 800, 'click', { ...on('page_1'), role: 'link', name: 'Edit' });
  const rows = [
    { ...row(B + 5, 'GET', '/admin/posts/42/edit', 'Document', { req: 'D8', initiator: 'other', page: 'page_2' }), n: 0 },
    { ...row(B + 400, 'GET', '/api/presence', 'XHR', { req: 'O1', page: 'page_1' }), n: 1 },
    { ...row(B + 900, 'POST', '/api/beacon', 'Fetch', { req: 'O2', page: 'page_1' }), n: 2 },
    { ...row(B + 2_200, 'GET', '/assets/edit.js', 'Script', { req: 'S9', initiator: 'parser', page: 'page_2' }), n: 3 },
    { ...row(B + 2_300, 'GET', '/api/posts/42', 'XHR', { req: 'X9', page: 'page_2' }), n: 4 },
  ];
  const read = buildTimeline([edit, load, again], rows);
  const under = (n) => [read.byRow.get(n).anchor?.e ?? null, read.byRow.get(n).label];
  assert.deepEqual(under(0), [load.n, 'exact']);
  assert.deepEqual(under(3), [load.n, 'nearby'], "the new page's script");
  assert.deepEqual(under(4), [load.n, 'likely'], "the new page's XHR");
  assert.deepEqual(under(1), [edit.n, 'likely'], "the old page's, before the second click");
  assert.deepEqual(under(2), [again.n, 'likely'], "the old page's keepalive, before the commit");
  // A row or an event without a page is of any.
  const bare = buildTimeline([edit, load, { ...again, page: undefined }], rows);
  assert.equal(bare.byRow.get(4).anchor.e, again.n);
});

check("tabs are kept apart: an action takes only its own tab's requests", () => {
  const other = { ...row(21_040, 'GET', 'https://shop.example.com/api/cart', 'XHR', { req: 'Z1' }), n: 99, tab: 5 };
  const two = buildTimeline(EVENTS, [...ROWS, other]);
  assert.equal(two.byRow.get(99).anchor, null);
  assert.equal(two.byRow.get(14).anchor.e, 7);
  // With --tab, the other tab is left out altogether.
  const only = buildTimeline(EVENTS, [...ROWS, other], { tab: '5' });
  assert.deepEqual(only.items.map((item) => item.type), ['request']);
});

// --- the lines ----------------------------------------------------------------

const LINES = [
  '10:15:00.000  e0    session   started  extension 1.1.0  Chrome 155',
  '10:15:00.050  r0    200 GET    https://blog.example.com/admin/posts  document',
  '10:15:00.100  e1    navigate  "https://blog.example.com/admin/posts"  "Posts – Blog admin"  (existing)',
  '                    r1    200 POST   /graphql  graphql:Unread  +4900ms  fetch · likely',
  '10:15:12.000  r2    200 GET    https://blog.example.com/api/notifications?since=1  xhr',
  '10:15:14.012  e2    click     link "Edit"',
  '10:15:14.106  e3    navigate  "https://blog.example.com/admin/posts/42/edit"  "Edit post – Blog admin"  (load, cause anchorClick)',
  '                    r3    200 GET    /admin/posts/42/edit           +0ms  document · exact: navigation',
  '                    r7    200 GET    /api/posts/42                +194ms  xhr · likely',
  '                    r8    200 POST   /graphql  graphql:Unread     +894ms  fetch · likely',
  '                    r9    200 GET    /api/notifications?since=2  +1894ms  xhr · likely',
  '                    +3 background (1 image, 1 script, 1 stylesheet)',
  '10:15:18.000  e4    input     textbox "Title"  [field=post[title]]  (typing)',
  '10:15:18.550  e5    input     textbox "Title"  [field=post[title]]  = "Spring update (revised)"',
  '                    r10   200 PUT    /admin/posts/42/autosave     +470ms  fetch · likely · carries e5 body:$.title (typing)',
  '                    r11   200 POST   /graphql  graphql:Unread     +950ms  fetch · likely',
  '                    r12   200 GET    /api/notifications?since=3  +1450ms  xhr · likely',
  '                    r13   200 GET    /api/presence               +2430ms  xhr · likely',
  '10:15:21.004  e7    click     button "Save"',
  '                    r14   200 GET    /api/drafts    -10ms  fetch · likely',
  '10:15:21.031  e8    submit    form "Edit post"  (POST /admin/posts/42, override PATCH)',
  '                    r15   302 POST   /admin/posts/42    +27ms  document · likely · carries e5 form:post[title]',
  '10:15:21.150  e10   navigate  "https://blog.example.com/admin/posts/42"  "Spring update – Blog admin"  (load, cause formSubmissionPost)',
  '                    r16   200 GET    /admin/posts/42                   +0ms  document · exact: navigation',
  '                    r18   101 GET    wss://blog.example.com/live     +850ms  websocket · likely · 3 entries',
  '                    r20   200 POST   /graphql  graphql:SearchPosts  +2350ms  fetch · likely',
  '                    +4 background (2 fetch, 1 image, 1 xhr)',
  '10:15:30.000  e11   scroll    document  to 0,1200 of 4000',
  '                    r22   200 GET    /api/posts?page=2   +400ms  xhr · likely',
  '                    +1 background (1 xhr)',
  '10:15:40.000        +2 background (1 image, 1 xhr)',
  '10:15:45.000  e12   mark      "the save took too long"',
];

check('timeline prints each event, the requests listed under it and those folded as background, then what no action is listed with', () => {
  assert.deepEqual(timelineLines(tl).map((l) => l.text), LINES);
});

check('links are no line of their own: what they say is on the requests that carry the values', () => {
  const text = timelineLines(tl).map((l) => l.text);
  assert.ok(!text.some((l) => /^\S+ {2}e\d+ +link /.test(l)), text.join('\n'));
  assert.ok(!text.some((l) => /\be(6|9)\b/.test(l.split('carries')[0])), 'e6 and e9 are no line');
  assert.ok(!/caused by/.test(text.join('\n')));
});

check('--requests all lists every request with its label, polls and background ones included; --requests none none', () => {
  const all = timelineLines(tl, { requests: 'all' }).map((l) => l.text);
  assert.ok(!all.some((l) => l.includes('background (')), all.join('\n'));
  assert.ok(all.some((l) => /^ {20}r5 {4}200 GET {4}\/assets\/app\.css +\+34ms {2}stylesheet · nearby$/.test(l)), all.join('\n'));
  assert.ok(all.some((l) => /^ {20}r19 .*fetch · nearby · polling$/.test(l)), all.join('\n'));
  assert.ok(all.some((l) => /^ {20}r17 .*fetch · background$/.test(l)), all.join('\n'));
  assert.ok(all.some((l) => /^10:15:40\.000 {2}r26 .*xhr · polling$/.test(l)), all.join('\n'));
  // Every event but the two links, and every request, a channel's entries as one.
  assert.equal(all.length, 11 + 27);
  const none = timelineLines(tl, { requests: 'none' }).map((l) => l.text);
  assert.deepEqual(none, LINES.filter((l) => /^\d\d:\d\d:\d\d\.\d{3} {2}e\d/.test(l)));
});

check('a request asked for by reference is shown even when it would fold', () => {
  const lines = timelineLines(tl, { force: new Set([19]) }).map((l) => l.text);
  assert.ok(lines.some((l) => /^ {20}r19 .*fetch · nearby · polling$/.test(l)), lines.join('\n'));
  assert.ok(lines.includes('                    +3 background (1 fetch, 1 image, 1 xhr)'), lines.join('\n'));
});

check('with more than one tab, each line names its tab, in a column as wide as the widest, and nested lines move over with it', () => {
  const other = { ...row(21_040, 'GET', 'https://shop.example.com/api/cart', 'XHR', { req: 'Z1' }), n: 99, tab: 5 };
  const lines = timelineLines(buildTimeline(EVENTS, [...ROWS, other])).map((l) => l.text);
  assert.ok(lines.includes('10:15:21.004  e7    tab 3  click     button "Save"'), lines.join('\n'));
  assert.ok(lines.includes('                           r14   200 GET    /api/drafts    -10ms  fetch · likely'), lines.join('\n'));
  assert.ok(lines.includes('10:15:21.040  r99   tab 5  200 GET    https://shop.example.com/api/cart  xhr'), lines.join('\n'));
  assert.ok(lines.includes('10:15:00.000  e0           session   started  extension 1.1.0  Chrome 155'), lines.join('\n'));
  // Chrome's tab ids run to nine digits.
  const wide = timelineLines(buildTimeline(EVENTS, [...ROWS, { ...other, tab: 597_978_415 }])).map((l) => l.text);
  assert.ok(wide.includes('10:15:21.004  e7    tab 3          click     button "Save"'), wide.join('\n'));
  assert.ok(wide.includes('10:15:21.040  r99   tab 597978415  200 GET    https://shop.example.com/api/cart  xhr'), wide.join('\n'));
});

// --- selection ----------------------------------------------------------------

const lines = timelineLines(tl);
const texts = (selection) => selection.lines.map((l) => l.text);

check('--limit keeps the first lines, and says where the next begins; 0 keeps them all', () => {
  const first = selectLines(lines, { limit: 4 });
  assert.deepEqual(texts(first), LINES.slice(0, 4));
  assert.equal(first.total, LINES.length);
  assert.deepEqual([first.next, first.around], [T + 12_000, null]);
  assert.equal(selectLines(lines, { limit: 0 }).lines.length, LINES.length);
  assert.deepEqual([selectLines(lines, { limit: 0 }).next, selectLines(lines, { limit: 0 }).around], [null, null]);
  // The time a page shows with frames among its lines: from the block before it to the first it does not reach.
  assert.deepEqual(first.span, { from: null, to: T + 12_000 });
  assert.deepEqual(selectLines(lines, { around: findRef(tl, parseRef('e8')), limit: 8 }).span, { from: title.t, to: scroll.t });
  assert.deepEqual(selectLines(lines, { from: T + 30_000, limit: 0 }).span, { from: T + 30_000, to: null });
  // A page ends before an event whose lines it would cut, which the next page holds whole.
  const cut = selectLines(lines, { limit: 8 });
  assert.deepEqual(texts(cut), LINES.slice(0, 6));
  assert.deepEqual([cut.next, cut.around], [openEdit.t, null]);
});

/**
 * Every page of `timeline`, read on as each page says to, with --from or
 * --around, as an agent does: the pages, which must come to an end.
 */
const pageThrough = (timeline, { limit, requests = 'api', most = 100 }) => {
  const pages = [];
  let ref = null;
  let from = null;
  for (let i = 0; i < most; i++) {
    const found = ref ? findRef(timeline, parseRef(ref)) : null;
    const all = timelineLines(timeline, { requests, force: found?.force ?? null });
    const page = selectLines(all, { limit, around: found, from });
    pages.push(page);
    [ref, from] = [page.around, page.next === null ? null : parseClock(clock(page.next), T).start];
    if (page.around !== null) from = null;
    if (ref === null && from === null) return pages;
  }
  throw new Error(`no end after ${most} pages: ${pages.slice(-2).map((p) => p.lines[0]?.text).join(' | ')}`);
};
/** Whether `pages` together print every line of `all`, each page beginning where the one before left off or before. */
const covers = (pages, all) => {
  const seen = new Set(pages.flatMap((p) => p.lines.map((l) => l.text)));
  const missing = all.filter((l) => !seen.has(l.text));
  assert.deepEqual(missing.map((l) => l.text), []);
};

check('reading on with what a page says reaches the end: a block longer than the limit, and blocks of one millisecond', () => {
  // A page load with 300 requests listed under it, read 200 lines at a time.
  const load = ev(500_000, 'navigate', { url: `${BLOG}/admin`, how: 'load', req: 'L0' });
  const after = ev(520_000, 'mark', { frame: undefined, top: undefined, text: 'after' });
  const rows = Array.from({ length: 300 }, (_, i) => ({ ...row(500_000 + i * 10, 'GET', `/assets/${i}.js`, 'Script', { req: i ? `L${i}` : 'L0', initiator: 'parser' }), n: i }));
  const read = buildTimeline([load, after], rows);
  const all = timelineLines(read, { requests: 'all' });
  const first = selectLines(all, { limit: 200 });
  assert.equal(first.lines.length, 200);
  assert.deepEqual([first.next, first.around], [null, `r${first.lines.at(-1).request.r + 1}`], 'the block began on the page: read on around the next of its lines');
  const pages = pageThrough(read, { limit: 200, requests: 'all' });
  assert.ok(pages.length <= 3, String(pages.length));
  assert.equal(pages.at(-1).lines.at(-1).text, all.at(-1).text);
  covers(pages, all);
  // 30 requests begun in one millisecond, each a line of its own, read 12 at a time.
  const burst = Array.from({ length: 30 }, (_, i) => ({ ...row(600_000, 'GET', `/api/item/${i}`, 'Fetch', { req: `B${i}`, tab: 9 }), n: i }));
  const many = buildTimeline([], [...burst, { ...row(600_500, 'GET', '/api/done', 'Fetch', { req: 'B99', tab: 9 }), n: 30 }]);
  const burstPages = pageThrough(many, { limit: 12 });
  assert.equal(burstPages[0].around, 'r12', 'the 13th began in the millisecond of the 12th');
  covers(burstPages, timelineLines(many));
  // Frames of one millisecond, read 3 at a time.
  const framed = withFrames(
    many,
    new Map([[0, { _webSocketMessages: Array.from({ length: 8 }, (_, i) => ({ type: 'receive', time: (T + 600_200 + i * 0.01) / 1000, opcode: 1, data: `f${i}` })) }]]),
  );
  const framePages = pageThrough(framed, { limit: 3 });
  assert.ok(framePages.some((p) => /^r0#\d+$/.test(p.around ?? '')), framePages.map((p) => p.around).join(','));
  covers(framePages, timelineLines(framed));
});

check('--around centres on a line, a quarter of the limit before it, and never prints a request without what it is listed under', () => {
  const around = selectLines(lines, { around: findRef(tl, parseRef('e8')), limit: 8 });
  // The fold that ends e10's lines too, beyond the limit: the next page begins with e11.
  assert.deepEqual(texts(around), LINES.slice(18, 27));
  assert.deepEqual([around.next, around.around], [scroll.t, null]);
  // r12's window begins at r11, under e5: e5 comes first, beyond the limit.
  const nested = selectLines(lines, { around: findRef(tl, parseRef('r12')), limit: 4 });
  assert.deepEqual(texts(nested), [LINES[13], ...LINES.slice(15, 19)]);
  assert.deepEqual([nested.next, nested.around], [null, 'r14'], 'e7 began on the page: read on around its first line left out');
  // Near the end, the window takes the lines before instead.
  assert.deepEqual(texts(selectLines(lines, { around: findRef(tl, parseRef('e12')), limit: 2 })), LINES.slice(-2));
});

check('--around a request folded, or an event that is no line, centres on where it would be', () => {
  const link = findRef(tl, parseRef('e9'));
  assert.equal(link.t, posted.t);
  // The first line at or after it: the POST it was sent in, under the submit.
  assert.deepEqual(texts(selectLines(lines, { around: link, limit: 1 })), [LINES[20], LINES[21]]);
  const folded = findRef(tl, parseRef('r21'));
  assert.equal(folded.n, 21);
  assert.deepEqual([...folded.force], [21]);
  assert.equal(findRef(tl, parseRef('r25')).request.r, 18, "a channel's segment is the channel");
  assert.equal(findRef(tl, parseRef('e99')), null);
  assert.equal(findRef(tl, parseRef('r99')), null);
});

check('--from and --to keep the lines of what began between them, with the requests listed under each', () => {
  const from = parseClock('10:15:21', T);
  const to = parseClock('10:15:30', T);
  const window = selectLines(lines, { from: from.start, to: to.end, limit: 0 });
  assert.deepEqual(texts(window), LINES.slice(18, 30));
  assert.deepEqual(texts(selectLines(lines, { from: parseClock('10:15:45.000', T).start, limit: 0 })), [LINES.at(-1)]);
});

check('--from and --to keep the requests listed under nothing that began between them, a run of folded ones too', () => {
  // A page polling every second for half an hour, recorded Network only.
  const P = Date.UTC(2026, 8, 12, 10, 0, 0);
  const polls = Array.from({ length: 1800 }, (_, i) => ({ n: i, at: iso(P + i * 1000), ms: 20, method: 'GET', url: `${BLOG}/api/unread`, status: 200, type: 'XHR', tab: 3, initiator: 'script' }));
  const read = buildTimeline([], polls);
  assert.deepEqual(
    timelineLines(read).map((l) => l.text.replace(/ {2,}/g, ' ')),
    ['10:00:00.000 r0 200 GET https://blog.example.com/api/unread xhr', '10:00:01.000 r1 200 GET https://blog.example.com/api/unread xhr', '10:00:02.000 r2 200 GET https://blog.example.com/api/unread xhr', '10:00:03.000 +1797 background (1797 xhr)'],
  );
  const [from, to] = [parseClock('10:20', P).start, parseClock('10:25', P).end];
  const window = selectLines(timelineLines(read, { from, to }), { from, to, limit: 0 });
  assert.deepEqual(
    window.lines.map((l) => [l.text.replace(/ {2,}/g, ' '), l.folded.length]),
    [['10:20:00.000 +360 background (360 xhr)', 360]],
  );
  assert.deepEqual([window.lines[0].folded[0].r, window.lines[0].folded.at(-1).r], [1200, 1559]);
  // Without the window, the lines are as before.
  assert.equal(timelineLines(read, { from: null, to: null }).length, 4);
});

check('--grep keeps the lines it finds, with what each is listed under; a whole block when its first line matches', () => {
  assert.deepEqual(texts(selectLines(lines, { grep: 'AUTOSAVE', limit: 0 })), [LINES[13], LINES[14]]);
  assert.deepEqual(texts(selectLines(lines, { grep: 'submit', limit: 0 })), [LINES[20], LINES[21]]);
});

check("a capture's span is every tab's events and requests, to the end of the last", () => {
  assert.deepEqual(spanOf(EVENTS, ROWS), { first: T, last: T + 45_000 });
  assert.deepEqual(spanOf([], [{ n: 0, at: iso(T + 5), ms: 100, tab: 5 }, { n: 1, at: iso(T), ms: 40, tab: 3 }]), { first: T, last: T + 105 });
  assert.deepEqual(spanOf([{ n: 0, kind: 'mark', t: 1e20 }, null], [{ n: 0, at: 'x' }]), { first: null, last: null });
  // --tab reads one tab, and its first time can be later than the capture's.
  const other = { ...row(600_000, 'GET', '/api/x', 'XHR', { req: 'Z9' }), n: 99, tab: 5 };
  assert.equal(buildTimeline(EVENTS, [...ROWS, other], { tab: '5' }).first, T + 600_000);
  assert.equal(spanOf(EVENTS, [...ROWS, other]).first, T);
});

check('references and clock times as the command line gives them', () => {
  assert.deepEqual(parseRef('e29'), { kind: 'e', n: 29 });
  assert.deepEqual(parseRef('r618'), { kind: 'r', n: 618 });
  assert.deepEqual(parseRef('r402#17'), { kind: 'r', n: 402, i: 17 });
  for (const bad of ['29', 'x1', 'e', 'e-1', 'r1.5', 'e4#2', 'r4#', 'r4#-1', '', null]) assert.equal(parseRef(bad), null, String(bad));
  assert.deepEqual(parseClock('10:15', T), { start: T, end: T + 60_000 });
  assert.deepEqual(parseClock('10:15:21', T), { start: T + 21_000, end: T + 22_000 });
  assert.deepEqual(parseClock('10:15:21.4', T), { start: T + 21_400, end: T + 21_500 });
  assert.deepEqual(parseClock('10:15:21.402', T), { start: T + 21_402, end: T + 21_403 });
  // A time before the capture began, rounded down, is on its day: a capture
  // that did not run past midnight has no other.
  assert.equal(parseClock('10:10', T).start, T - 5 * 60_000);
  assert.equal(parseClock('10:10', T, T + 30 * 60_000).start, T - 5 * 60_000);
  assert.equal(parseClock('00:05', T, T + 30 * 60_000).start, Date.UTC(2026, 8, 12, 0, 5));
  // One that ran past midnight, 10:15 to 01:15: a time before 10:15 is on
  // the day after when that is nearer.
  const late = T + 15 * 3_600_000;
  assert.equal(parseClock('00:05', T, late).start, Date.UTC(2026, 8, 13, 0, 5));
  assert.equal(parseClock('10:10', T, late).start, T - 5 * 60_000);
  assert.equal(parseClock('23:59', T, late).start, Date.UTC(2026, 8, 12, 23, 59));
  for (const bad of ['25:00', '10:60', '10:15:61', '10', '10:15:21.4567', 'noon', '']) assert.equal(parseClock(bad, T), null, bad);
});

// --- frames, the summary and JSON ---------------------------------------------

const joined = {
  _requestId: 'W1',
  _webSocketMessages: [
    { type: 'send', time: (T + 22_100) / 1000, opcode: 1, data: '{"type":"subscribe","channel":"posts"}' },
    { _dropped: true },
    { type: 'receive', time: (T + 24_200) / 1000, opcode: 1, data: '{"event":"post.updated","id":42}' },
    { type: 'receive', time: (T + 24_300) / 1000, opcode: 2, data: 'AAEC' },
    { type: 'receive', time: (T + 24_400) / 1000, opcode: 1, data: 'x'.repeat(10), _truncated: true, _bytes: 70_000 },
    // What Chrome reported as wrong with a frame (Network.webSocketFrameError): no message the server sent.
    { type: 'error', time: (T + 24_500) / 1000, data: 'Invalid frame header' },
  ],
};

check('--frames on interleaves the frames of each channel by time, numbered across its segments', () => {
  const framed = withFrames(tl, new Map([[18, joined]]));
  const text = timelineLines(framed).map((l) => l.text);
  assert.ok(text.includes('10:15:22.100  r18#0  ws send   "{\\"type\\":\\"subscribe\\",\\"channel\\":\\"posts\\"}"'), text.join('\n'));
  assert.ok(text.includes('10:15:24.200  r18#2  ws recv   "{\\"event\\":\\"post.updated\\",\\"id\\":42}"'), text.join('\n'));
  assert.ok(text.includes('10:15:24.300  r18#3  ws recv   <binary 3 bytes>'), text.join('\n'));
  assert.ok(text.includes('10:15:24.400  r18#4  ws recv   "xxxxxxxxxx"  (truncated, 70000 bytes)'), text.join('\n'));
  assert.ok(text.includes('10:15:24.500  r18#5  ws error  "Invalid frame header"'), text.join('\n'));
  const json = timelineLines(framed).filter((l) => l.type === 'frame').map(lineJson);
  assert.deepEqual(json.map((l) => [l.i, l.dir]), [[0, 'send'], [2, 'recv'], [3, 'recv'], [4, 'recv'], [5, 'error']]);
  // Frames come after the block they fall in, not inside it.
  const at = text.indexOf('10:15:22.100  r18#0  ws send   "{\\"type\\":\\"subscribe\\",\\"channel\\":\\"posts\\"}"');
  assert.ok(text[at - 1].startsWith('                    +4 background'), text[at - 1]);
  const sse = withFrames(tl, new Map([[18, { _eventSourceMessages: [{ time: (T + 23_000) / 1000, eventName: 'progress', eventId: '7', data: '{"pct":40}' }] }]]));
  assert.ok(timelineLines(sse).map((l) => l.text).includes('10:15:23.000  r18#0  sse recv  event "progress"  "{\\"pct\\":40}"'));
});

check('a socket recorded as one entry, as release 1.0 and DevTools record one, is a channel, its frames placed when their times are times of day', () => {
  const nav = ev(1_000, 'navigate', { url: `${BLOG}/live`, how: 'load', req: 'D7' });
  const socket = (t, url, type, n) => {
    const { req, ...rest } = row(t, 'GET', url, type, { status: 101, ms: 5_000 });
    return { ...rest, n };
  };
  const rows = [
    { ...row(1_000, 'GET', '/live', 'Document', { req: 'D7', initiator: 'other' }), n: 0 },
    // Release 1.0.1: one entry, no request id, frames in seconds since the epoch.
    socket(1_200, 'wss://blog.example.com/a', 'WebSocket', 1),
    // A HAR DevTools saved, its type in lower case.
    socket(1_300, 'wss://blog.example.com/b', 'websocket', 2),
    // Release 1.0.0: frames on Chrome's monotonic clock, seconds since the computer started.
    socket(1_400, 'wss://blog.example.com/c', 'WebSocket', 3),
  ];
  const read = buildTimeline([nav], rows);
  assert.deepEqual(channelsOf(read).map((c) => c.rows), [[1], [2], [3]]);
  const framed = withFrames(
    read,
    new Map([
      [1, { _webSocketMessages: [{ type: 'send', time: (T + 1_250) / 1000, opcode: 1, data: 'hi' }] }],
      [2, { _webSocketMessages: [{ type: 'receive', time: (T + 1_350) / 1000, opcode: 1, data: 'yo' }] }],
      [3, { _webSocketMessages: [{ type: 'send', time: 5_234.5, opcode: 1, data: 'boot' }, { type: 'receive', time: 5_235.1, opcode: 1, data: 'clock' }, { _dropped: true }] }],
    ]),
  );
  const lines = timelineLines(framed);
  const text = lines.map((l) => l.text);
  assert.ok(text.includes('10:15:01.250  r1#0  ws send   "hi"'), text.join('\n'));
  assert.ok(text.includes('10:15:01.350  r2#0  ws recv   "yo"'), text.join('\n'));
  assert.ok(text.includes('10:15:01.400  r3    ws        2 frames with no wall-clock time, not placed'), text.join('\n'));
  assert.ok(!text.some((l) => /"boot"|"clock"/.test(l)), text.join('\n'));
  assert.deepEqual(lineJson(lines.find((l) => l.type === 'untimed')), { type: 'untimed', t: T + 1_400, tab: 3, r: 3, channel: 'ws', count: 2 });
});

check('--around takes a frame, as its line names it, in a timeline read with its frames', () => {
  // A frame is found in a timeline read with its frames, by any of its channel's rows.
  const framed = withFrames(tl, new Map([[18, joined]]));
  assert.deepEqual(findRef(framed, parseRef('r25#2')), { kind: 'r', n: 25, i: 2, t: T + 24_200, request: tl.byRow.get(18) });
  assert.equal(findRef(tl, parseRef('r18#2')), null, 'not without them');
  assert.equal(findRef(framed, parseRef('r18#1')), null, 'a frame an upload left out is no line');
  const at = selectLines(timelineLines(framed), { around: findRef(framed, parseRef('r18#2')), limit: 1 });
  assert.deepEqual(texts(at), ['10:15:24.200  r18#2  ws recv   "{\\"event\\":\\"post.updated\\",\\"id\\":42}"']);
});

check('the summary says what was read, what is shown, how to read on, and that attribution is not cause', () => {
  assert.deepEqual(
    summaryLines({ capture: '20260912-101500-blog-admin', project: 'blog', policy: 'Light · actions', events: 13, requests: 29, shown: 4, total: 32, next: T + 12_000, recorded: true }),
    [
      '20260912-101500-blog-admin [blog]  policy: Light · actions',
      '13 events · 29 requests · 4 of 32 lines; more with --from 10:15:12.000',
      'a request is listed under the last action or page load in its tab that it started after, which is not to say that it caused it; "exact" and "carries" are recorded facts',
    ],
  );
  assert.equal(
    summaryLines({ capture: 'x', project: 'blog', policy: 'Light', events: 1, requests: 300, shown: 200, total: 301, next: null, around: 'r199' })[1],
    '1 events · 300 requests · 200 of 301 lines; more with --around r199',
  );
  assert.deepEqual(
    summaryLines({ capture: 'x', project: 'blog', policy: 'Network only', events: 0, requests: 3, shown: 3, total: 3, next: null, recorded: false, qualifiers: ['tab 3', 'around r2'] }).slice(1),
    ['0 events · 3 requests · 3 of 3 lines · tab 3 · around r2', 'page activity was not recorded: requests are listed by when they started'],
  );
});

check('--format json gives each line as an object: the event row, or the request with its index row, label and score', () => {
  const json = selectLines(lines, { limit: 0 }).lines.map(lineJson);
  assert.deepEqual(json[20], { type: 'event', e: 8, id: submit.id, t: submit.t, tab: 3, kind: 'submit', event: submit });
  assert.deepEqual(json[21], {
    type: 'request',
    r: 15,
    rows: [15],
    t: T + 21_058,
    ms: 40,
    tab: 3,
    under: 8,
    offset: 27,
    label: 'likely',
    score: 8,
    polling: 0,
    exact: null,
    carries: [{ e: 5, id: title.id, at: 'form:post[title]', match: 'exact', masked: null }],
    entry: ROWS[15],
  });
  assert.deepEqual(json[26], { type: 'background', t: T + 21_300, tab: 3, under: 10, count: 4, types: { fetch: 2, image: 1, xhr: 1 }, requests: [17, 19, 21, 24] });
  assert.equal(json[30].under, null);
  assert.equal(json.find((l) => l.r === 18).ms, 23_000, "a channel's time runs to the end of its last entry");
});

// --- what a page wrote ---------------------------------------------------------

check('what a page or another client wrote is quoted and escaped: names, URLs, types, methods, operations, frames', () => {
  const hostile = [
    ev(1_000, 'click', { url: `${BLOG}/admin`, role: 'button', name: 'Save\u001b[31m "now"\u202e' }),
    ev(1_100, 'navigate', { url: `${BLOG}/a b`, title: 'x\r\nr9  200 GET', how: 'load\u0007', req: 'H1' }),
  ];
  const hostileRows = [
    { ...row(1_010, 'P\u001bST', `${BLOG}/a"b`, 'X\u001bHR', { req: 'H0', op: 'graphql:\u001b]0;pwn\u0007', status: '2\u00000' }), n: 0 },
    { ...row(1_100, 'GET', `${BLOG}/a b`, 'Document', { req: 'H1', error: 'net::ERR\u001b[2J' }), n: 1 },
  ];
  const t2 = withFrames(buildTimeline(hostile, hostileRows), new Map([[1, { _webSocketMessages: [{ type: 'receive', time: (T + 1_200) / 1000, opcode: 1, data: 'hi\u001b[2J\u2066' }] }]]));
  const text = timelineLines(t2, { requests: 'all' }).map((l) => l.text);
  const joinedText = text.join('\n');
  assert.ok(!/[\u0000-\u001f\u007f\u202e\u2066]/.test(joinedText.replace(/\n/g, '')), JSON.stringify(text));
  assert.ok(text[0].endsWith('button "Save\\u001b[31m \\"now\\"\\u202e"'), text[0]);
  assert.ok(text[1].includes('"2\\u00000" "P\\u001bST"'), text[1]);
  assert.ok(text[1].includes('"/a\\"b"  "graphql:\\u001b]0;pwn\\u0007"'), text[1]);
  assert.ok(text[1].includes('"x\\u001bhr"'), text[1]);
  assert.ok(text[2].includes('"https://blog.example.com/a b"  "x\\r\\nr9  200 GET"  ("load\\u0007")'), text[2]);
  assert.ok(text[3].includes('"/a b"') && text[3].endsWith('✗ "net::ERR\\u001b[2J"'), text[3]);
  assert.ok(text.some((l) => l.endsWith('ws recv   "hi\\u001b[2J\\u2066"')), joinedText);
});

check("a request of the page's origin is printed by its path, but for a path that would read as another host's URL", () => {
  const nav = ev(1_000, 'navigate', { url: `${BLOG}/admin`, how: 'load', req: 'D9' });
  const rows = [
    { ...row(1_000, 'GET', '/admin', 'Document', { req: 'D9', initiator: 'other' }), n: 0 },
    { ...row(1_050, 'POST', `${BLOG}//collector.example.test/steal?d=1`, 'Fetch', { req: 'C1' }), n: 1 },
    { ...row(1_060, 'POST', `${BLOG}/api/save`, 'Fetch', { req: 'C2' }), n: 2 },
  ];
  const text = timelineLines(buildTimeline([nav], rows)).map((l) => l.text);
  assert.ok(text.some((l) => /^ +r1 +200 POST {3}https:\/\/blog\.example\.com\/\/collector\.example\.test\/steal\?d=1 +\+50ms/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => /^ +r2 +200 POST {3}\/api\/save +\+60ms/.test(l)), text.join('\n'));
  assert.ok(!text.some((l) => / \/\/collector/.test(l)), text.join('\n'));
});

check('a capture of more requests than a call takes arguments is read', () => {
  const many = Array.from({ length: 200_000 }, (_, i) => ({ n: i, at: iso(T + i), method: 'GET', url: `${BLOG}/a`, type: 'Image', tab: 3 }));
  const read = buildTimeline([], many);
  assert.equal(read.first, T);
  assert.equal(timelineLines(read).length, 1, 'one run, folded');
  // And under one page load, every one of them listed.
  const load = ev(0, 'navigate', { url: `${BLOG}/a`, how: 'load' });
  const listed = buildTimeline([load], many.map((r, i) => ({ ...r, at: iso(T + Math.floor(i / 40)) })));
  assert.equal(timelineLines(listed, { requests: 'all' }).length, 1 + many.length);
});

check('rows a client wrote that are not as a server writes them are read without throwing', () => {
  const odd = buildTimeline(
    [
      null,
      7,
      { kind: 'click' },
      { n: 0, kind: 'click', t: 'soon', tab: 3 },
      { n: 1, kind: 'link', t: T, e: 'nope', req: 'Q', at: 'query:q' },
      { n: 2, kind: 'navigate', t: T, tab: 3, req: 'Q' },
      // Numbers, but no time a Date holds: no time.
      { n: 3, kind: 'mark', t: 1e20, text: 'x' },
      { n: 4, kind: 'gap', t: T, reason: 'worker-restart', since: -1e20 },
      { n: 5, kind: 'click', t: 8.7e15, tab: 3 },
    ],
    [null, { n: 'x' }, { n: 0 }, { n: 1, at: 'yesterday', tab: 3, req: 'Q' }, { n: 2, at: iso(T), url: 7, method: null, tab: 3, req: 'Q' }, { n: 3, at: iso(T), ms: 1e300, tab: 3, req: 'W', type: 'WebSocket' }],
  );
  const framed = withFrames(odd, new Map([[3, { _webSocketMessages: [{ type: 'receive', time: 1e17, opcode: 1, data: 'far' }, { type: 'send', time: (T + 5) / 1000, opcode: 1, data: 'near' }] }]]));
  const lines = timelineLines(framed, { requests: 'all' });
  const text = lines.map((l) => l.text);
  assert.ok(text.length > 0);
  assert.ok(text.every((l) => typeof l === 'string'));
  assert.ok(text.some((l) => /^--:--:--\.--- {2}e3 +mark/.test(l)), text.join('\n'));
  assert.ok(!text.some((l) => l.startsWith('00:00:00.000')), 'no time is no midnight');
  assert.ok(text.some((l) => l.includes('worker-restart  since --:--:--.---')), text.join('\n'));
  assert.ok(!text.some((l) => l.includes('"far"')) && text.some((l) => l.includes('"near"')), text.join('\n'));
  assert.equal(odd.first, T);
  const selected = selectLines(lines, { limit: 0 });
  assert.ok(JSON.stringify(selected.lines.map(lineJson)));
  assert.ok(summaryLines({ capture: 'x', project: 'blog', policy: 'Light', events: 6, requests: 4, shown: 1, total: 2, next: 1e20 })[1].endsWith('more with --from --:--:--.---'));
  assert.equal(parseClock('10:15', 1e20).start, Date.UTC(1970, 0, 1, 10, 15));
});

// --- whether a capture recorded page activity -------------------------------------
check('the kinds only a capture that recorded page activity holds: the actions, navigations, tabs and marks', () =>
  assert.deepEqual([...ACTIVITY].sort(), [...TRIGGERS, 'navigate', 'tab', 'mark'].sort()));
check('a capture recorded page activity when its policy has Actions on and not turned off', () => {
  assert.equal(activityRecorded({ policy: { preset: 'light', actions: true } }, []), true);
  assert.equal(activityRecorded({ policy: { preset: 'light', actions: true, off: { actions: 'server' } } }, []), false);
  assert.equal(activityRecorded({ policy: { preset: 'network' } }, []), false);
});
check('or, without such a policy, as on a server that keeps events and no policy, when it holds an event of those kinds in any tab', () => {
  assert.equal(activityRecorded({}, [{ n: 0, kind: 'session' }, { n: 1, kind: 'click', tab: 7 }]), true);
  assert.equal(activityRecorded(null, [{ n: 0, kind: 'mark', text: 'x' }]), true);
});
check('a session, a gap or a link alone, which Network only can hold too, is no page activity, nor is a kind of another recorder', () => {
  assert.equal(activityRecorded({}, [{ n: 0, kind: 'session' }, { n: 1, kind: 'gap' }, { n: 2, kind: 'link' }, { n: 3, kind: 'acme.click' }]), false);
  assert.equal(activityRecorded(undefined, null), false);
  assert.equal(activityRecorded({ policy: 'light' }, [null, 7, { kind: 'Click' }]), false);
});

check("the background stream's events are lines of their own, which take no requests: those after them stay under the action before", () => {
  let n = 0;
  const at = (t, kind, fields) => ({ n: n, seq: 1, id: `bg.${++n}`, kind, t: T + t, tab: 3, ...fields });
  const click = at(1000, 'click', { url: `${BLOG}/admin`, role: 'button', name: 'Save', button: 0, count: 1, top: true });
  const log = at(1010, 'log', { level: 'error', source: 'network', text: 'Failed to load resource', url: `${BLOG}/missing.png` });
  const stored = at(1020, 'storage', { area: 'local', origin: BLOG, op: 'set', key: 'draft', value: 'saved' });
  const schema = at(1030, 'idb', { op: 'schema', origin: BLOG, db: 'blog', version: 2, stores: 1, records: 4 });
  const saved = { ...row(1050, 'POST', '/api/save', 'Fetch', { req: 'BG1' }), n: 0 };
  const timeline = buildTimeline([click, log, stored, schema], [saved]);
  const text = timelineLines(timeline).map((l) => l.text);
  assert.equal(timeline.byRow.get(0).anchor?.e, click.n);
  assert.ok(text.some((l) => /log\s+error network  "Failed to load resource"/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => /storage\s+local set  "draft" = "saved"  https:\/\/blog\.example\.com/.test(l)), text.join('\n'));
  assert.ok(text.some((l) => /idb\s+schema "blog" v2  1 store, 4 records/.test(l)), text.join('\n'));
  // A capture of the background stream alone recorded no action to list requests under.
  assert.equal(activityRecorded({ policy: { preset: 'custom', console: 'browser', storage: 'changes' } }, [log, stored]), false);
});

check('a log message about a request lists it under itself, as exact, by the request id it names: a recorded fact', () => {
  let n = 0;
  const at = (t, kind, fields) => ({ n: n, seq: 1, id: `lg.${++n}`, kind, t: T + t, tab: 3, ...fields });
  const click = at(1000, 'click', { url: `${BLOG}/admin`, role: 'button', name: 'Load', button: 0, count: 1, top: true });
  const blocked = at(1200, 'log', { level: 'error', source: 'network', category: 'cors', text: "Access to fetch at 'https://api.example.com/feed' has been blocked by CORS policy", url: 'https://api.example.com/feed', req: 'LG7' });
  // Another tab's request of the same id, and a log naming no request.
  const other = at(1300, 'log', { level: 'warning', source: 'deprecation', text: 'Deprecated API' });
  const feed = { ...row(1050, 'GET', 'https://api.example.com/feed', 'Fetch', { req: 'LG7', status: 0, error: 'net::ERR_FAILED' }), n: 0 };
  const elsewhere = { ...row(1060, 'GET', 'https://api.example.com/feed', 'Fetch', { req: 'LG7', tab: 4 }), n: 1 };
  const timeline = buildTimeline([click, blocked, other], [feed, elsewhere]);
  const request = timeline.byRow.get(0);
  assert.equal(request.anchor?.e, blocked.n);
  assert.deepEqual([request.label, request.exact], ['exact', 'log']);
  assert.notEqual(timeline.byRow.get(1).anchor?.e, blocked.n);
  const text = timelineLines(timeline).map((l) => l.text);
  const i = text.findIndex((l) => /log\s+error network/.test(l));
  assert.match(text[i + 1] ?? '', /r0\s+0\s+GET\s+\/feed\s+-150ms\s+fetch · exact: log/);
});

console.log('timeline');
console.log(results.join('\n'));
