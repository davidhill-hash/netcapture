// What the web UI's capture view reads of a capture (app/captures/timeline-view.ts):
// which tab it opens on, the Timeline's lines as cli/timeline.mjs gives them
// to `netcapture timeline`, filtered by kind and text, how each line looks,
// what an event's panel shows (the requests after it, where its value was
// sent, the outline nearest it, its descriptor and value), and the Requests
// tab's rows, a live channel's segments as one.
//
//   node lib/tests/timeline-view.test.mjs
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`timeline view: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const view = await import('../../app/captures/timeline-view.ts');
const { activityRecorded, buildTimeline, parseClock, parseRef, selectLines, timelineLines } = await import('../../cli/timeline.mjs');
const { parseArgs } = await import('../../cli/lib/args.mjs');
const { clock } = await import('../../cli/lib/events.mjs');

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

// --- a capture: a post opened, its title typed and autosaved, a mark --------------
const T = Date.UTC(2026, 9, 26, 10, 15, 0);
const iso = (ms) => new Date(ms).toISOString();
const BLOG = 'https://blog.example.com';
let en = 0;
const ev = (t, kind, fields = {}) => ({ n: en, seq: 1, id: `k3f9qa.${++en}`, kind, t: T + t, tab: 3, frame: 'F1', top: true, page: 'page_2', ...fields });
const session = ev(0, 'session', { tab: undefined, frame: undefined, top: undefined, page: undefined, boot: 'k3f9qa', extension: '1.1.0' });
const existing = ev(100, 'navigate', { url: `${BLOG}/admin/posts`, title: 'Posts', how: 'existing', page: 'page_1' });
const click = ev(1000, 'click', { url: `${BLOG}/admin/posts`, role: 'link', name: 'Edit <b>post</b>', button: 0, count: 1, page: 'page_1' });
const load = ev(1100, 'navigate', { url: `${BLOG}/admin/posts/42/edit`, title: 'Edit post', how: 'load', req: 'D1' });
const title = ev(3000, 'input', { state: 'commit', role: 'textbox', name: 'Title', field: 'title', value: 'Spring <img src=x onerror=alert(1)>' });
const link = ev(3100, 'link', { e: title.id, req: 'A1', at: 'body:$.title', match: 'typing' });
const outline = ev(3500, 'outline', { reason: 'action', of: title.id, title: 'Edit post', nodes: 3, total: 10 });
const mark = ev(4000, 'mark', { frame: undefined, top: undefined, text: '\u001b[31m<script>x</script>' });
const gap = ev(5000, 'gap', { reason: 'worker-restart', since: T + 4500 });
const secret = ev(6000, 'input', { state: 'commit', role: 'textbox', name: 'Password', field: 'password', value: { masked: 'password' } });
const typing = ev(7000, 'input', { state: 'start', role: 'textbox', name: 'Title', field: 'title' });
const EVENTS = [session, existing, click, load, title, link, outline, mark, gap, secret, typing];

const row = (n, t, fields) => ({ n, at: iso(T + t), ms: 20, status: 200, method: 'GET', tab: 3, frame: 'F1', page: 'page_2', ...fields });
const ROWS = [
  row(0, 0, { url: `${BLOG}/admin/posts`, type: 'Document', page: 'page_1' }),
  row(1, 1050, { url: `${BLOG}/admin/posts/42/edit`, type: 'Document', req: 'D1' }),
  row(2, 1200, { url: `${BLOG}/app.css`, type: 'Stylesheet' }),
  row(3, 3050, { url: `${BLOG}/api/autosave`, type: 'Fetch', method: 'PUT', req: 'A1', initiator: 'script', posted: true }),
  row(4, 3600, { url: `${BLOG}/graphql`, type: 'Fetch', method: 'POST', op: 'graphql:SearchPosts', initiator: 'script' }),
  // A WebSocket's handshake and a segment of its frames: one channel.
  row(5, 3700, { url: 'wss://blog.example.com/live', type: 'WebSocket', status: 101, req: 'W1' }),
  row(6, 3700, { url: 'wss://blog.example.com/live', type: 'WebSocket', status: 101, req: 'W1', ms: 900 }),
];
const timeline = buildTimeline(EVENTS, ROWS);
const all = { requests: 'api', kinds: null, text: '', limit: 2000 };

// --- the tab it opens on -----------------------------------------------------------
// The second argument is the capture's event rows as view=events gave them,
// or null on a server without the events views.
check('a capture opens on Timeline when its policy has Actions on, or it holds events, on a server with the events views', () => {
  assert.equal(view.openingTab({ policy: { preset: 'light', actions: true } }, []), 'timeline');
  assert.equal(view.openingTab({ events: 4 }, []), 'timeline');
});
check('as the summary above its lines says page activity was recorded: by the rows read, on a capture whose metadata says nothing yet', () => {
  // A Light capture still recording to a server that keeps events and no
  // policy: no policy, and no count until its finish.
  const rows = [session, click];
  assert.equal(activityRecorded({}, rows), true);
  assert.equal(view.openingTab({}, rows), 'timeline');
  assert.equal(view.openingTab({ status: 'recording' }, [session, existing]), 'timeline');
});
check('and on Requests otherwise, as before: no policy, Network only, Actions turned off, or no events views', () => {
  assert.equal(view.openingTab({}, []), 'requests');
  assert.equal(view.openingTab({ policy: { preset: 'network' }, events: 0 }, []), 'requests');
  assert.equal(view.openingTab({ policy: { actions: true, off: { actions: 'server' } } }, []), 'requests');
  assert.equal(view.openingTab({ policy: { actions: true }, events: 4 }, null), 'requests');
  assert.equal(view.openingTab(null, []), 'requests');
  // A session or a gap alone, which a capture recorded Network only can hold, is no page activity.
  assert.equal(view.openingTab({ policy: { preset: 'network' } }, [session]), 'requests');
});

// --- the lines ----------------------------------------------------------------------
const shown = view.viewLines(timeline, all);
check("unfiltered, the Timeline's lines are the CLI's, in its order, with its text", () => {
  assert.deepEqual(shown.lines.map((l) => l.text), timelineLines(timeline, { requests: 'api' }).map((l) => l.text));
  assert.equal(shown.total, shown.lines.length);
  assert.equal(shown.cut, false);
});
check('all requests, or none, as --requests all and none', () => {
  assert.deepEqual(view.viewLines(timeline, { ...all, requests: 'all' }).lines.map((l) => l.text), timelineLines(timeline, { requests: 'all' }).map((l) => l.text));
  assert.ok(view.viewLines(timeline, { ...all, requests: 'none' }).lines.every((l) => l.type !== 'request' && l.type !== 'background'));
});
check('the kinds of event a capture holds, for the kind filter: each with its count, by name, links not among them', () =>
  assert.deepEqual(view.eventKinds(timeline), [
    { kind: 'click', label: 'click', count: 1 },
    { kind: 'gap', label: 'gap', count: 1 },
    { kind: 'input', label: 'input', count: 3 },
    { kind: 'mark', label: 'mark', count: 1 },
    { kind: 'navigate', label: 'navigate', count: 2 },
    { kind: 'outline', label: 'outline', count: 1 },
    { kind: 'session', label: 'session', count: 1 },
  ]));
check("a kind another recorder wrote is named as the CLI names one: as it is when it is one plain word, quoted and escaped otherwise", () =>
  assert.deepEqual(
    view.eventKinds(buildTimeline([{ n: 0, kind: 'acme.click', t: T }, { n: 1, kind: '<b>x</b> \u001b[2J', t: T }], [])).map((k) => [k.kind, k.label]),
    [['<b>x</b> \u001b[2J', '"<b>x</b> \\u001b[2J"'], ['acme.click', 'acme.click']],
  ));
check('a kind filter keeps the blocks of events of those kinds, each whole with the requests listed under it', () => {
  const inputs = view.viewLines(timeline, { ...all, kinds: new Set(['input']) }).lines;
  assert.deepEqual(inputs.filter((l) => l.depth === 0).map((l) => l.item?.row?.kind), ['input', 'input', 'input']);
  assert.ok(inputs.some((l) => l.depth === 1 && l.request?.r === 3), inputs.map((l) => l.text).join('\n'));
  const navs = view.viewLines(timeline, { ...all, kinds: new Set(['navigate', 'mark']) }).lines.filter((l) => l.depth === 0);
  assert.deepEqual(navs.map((l) => l.item?.row?.kind), ['navigate', 'navigate', 'mark']);
});
check('a text filter finds lines as --grep does, case aside, the line a request is listed under kept with it, and the text taken as it is', () => {
  const found = view.viewLines(timeline, { ...all, text: 'AUTOSAVE' }).lines;
  assert.deepEqual(found.map((l) => [l.depth, l.item?.e ?? null, l.request?.r ?? null]), [[0, title.n, null], [1, title.n, 3]]);
  assert.deepEqual(view.viewLines(timeline, { ...all, text: 'graphql:SearchPosts' }).lines.map((l) => l.request?.r ?? null), [null, 4]);
  // Not a regular expression: these find nothing, and throw nothing.
  for (const text of ['((', '[x', '.*', '?+']) assert.equal(view.viewLines(timeline, { ...all, text }).lines.length, 0, text);
  assert.ok(view.viewLines(timeline, { ...all, text: '\\u001b' }).lines.some((l) => l.item?.e === mark.n));
});
check('the lines are cut at the limit, which says so, where `timeline --limit` ends its page, and where to read on', () => {
  const cut = view.viewLines(timeline, { ...all, limit: 3 });
  const cli = selectLines(timelineLines(timeline, { requests: 'api' }), { limit: 3 });
  assert.deepEqual(cut.lines.map((l) => l.text), cli.lines.map((l) => l.text));
  assert.ok(cut.lines.length <= 3 + 1 && cut.lines.length > 0, `${cut.lines.length} lines`);
  assert.equal(cut.total, shown.lines.length);
  assert.equal(cut.cut, true);
  assert.deepEqual([cut.next, cut.around], [cli.next, cli.around]);
  assert.ok(cut.next !== null || cut.around !== null);
});
check('and the command it says reads on runs as printed: the capture, its project, and --from or --around with a value', () => {
  const cut = view.viewLines(timeline, { ...all, limit: 3 });
  const command = view.readOnCommand({ id: '20261026-101500-edit-post', project: 'blog', requests: 'api', next: cut.next, around: cut.around });
  assert.ok(command.startsWith('netcapture timeline 20261026-101500-edit-post --project blog '), command);
  const args = parseArgs(command.split(' ').slice(1));
  assert.equal(args.command, 'timeline');
  assert.deepEqual(args.positional, ['20261026-101500-edit-post']);
  assert.equal(args.flag('project'), 'blog');
  const from = args.flag('from');
  const around = args.flag('around');
  assert.ok((from !== null && parseClock(from, 0) !== null) || (around !== null && parseRef(around) !== null), command);
  if (cut.next !== null) assert.equal(from, clock(cut.next));
  // As the filters ask: requests other than the API's named, and around a reference when there is no time to read on from.
  assert.equal(
    view.readOnCommand({ id: 'x', project: 'acme-shop', requests: 'all', next: null, around: 'r12' }),
    'netcapture timeline x --project acme-shop --around r12 --requests all',
  );
  assert.equal(view.readOnCommand({ id: 'x', project: 'acme-shop', requests: 'api', next: null, around: null }), null);
});
check("each line has a key of its own, which is its own whatever the filters, so that what is open below it stays open", () => {
  for (const requests of ['api', 'all', 'none']) {
    const keys = view.viewLines(timeline, { ...all, requests }).lines.map(view.lineKey);
    assert.equal(new Set(keys).size, keys.length, `${requests}: ${keys.join(' ')}`);
  }
  const keyOf = new Map(shown.lines.map((line) => [line.text, view.lineKey(line)]));
  for (const options of [{ text: 'autosave' }, { kinds: new Set(['input']) }, { text: 'graphql' }]) {
    for (const line of view.viewLines(timeline, { ...all, ...options }).lines) assert.equal(view.lineKey(line), keyOf.get(line.text), `${JSON.stringify(options)}: ${line.text}`);
  }
  assert.equal(view.lineKey(shown.lines.find((l) => l.type === 'event' && l.item.e === click.n)), `e${click.n}`);
  assert.equal(view.lineKey(shown.lines.find((l) => l.type === 'request' && l.request.r === 4)), 'r4');
});
check('a navigation is a divider, a mark is highlighted, a gap a warning', () => {
  const look = (e) => view.lookOf(shown.lines.find((l) => l.type === 'event' && l.item.e === e.n));
  assert.deepEqual([existing, load, mark, gap, click, title].map(look), ['divider', 'divider', 'mark', 'gap', 'event', 'event']);
  assert.equal(view.lookOf(shown.lines.find((l) => l.type === 'request')), 'request');
  assert.equal(view.lookOf(shown.lines.find((l) => l.type === 'background')), 'background');
});
check("what a page wrote is in a line as the CLI quotes and escapes it, never as it was written", () => {
  const text = shown.lines.map((l) => l.text).join('\n');
  assert.ok(text.includes('"\\u001b[31m<script>x</script>"'), text);
  assert.ok(!text.includes('\u001b'), 'an escape character');
});

// --- an event's panel -------------------------------------------------------------------
check('the requests listed under an action, with their labels', () => {
  assert.deepEqual(view.listedUnder(timeline, title.n).map((q) => [q.r, q.label]), [[3, 'likely'], [4, 'likely'], [5, 'likely']]);
  assert.deepEqual(view.listedUnder(timeline, load.n).map((q) => [q.r, q.label]), [[1, 'exact'], [2, 'nearby']]);
  assert.deepEqual(view.listedUnder(timeline, 999), []);
});
check('where its value was sent: each request that carries it, the place, and how it matched', () => {
  const sent = view.sentIn(timeline, title.n);
  assert.deepEqual(sent.map(({ request, link, note }) => [request.r, link.at, note]), [[3, 'body:$.title', '(while typing)']]);
  assert.deepEqual(view.sentIn(timeline, click.n), []);
});
check('a request as a panel names it: its r, status, method, URL and operation, how long after the action it began, and its label', () => {
  const [autosave, search] = view.listedUnder(timeline, title.n);
  assert.equal(view.requestText(autosave), `r3  200 PUT ${BLOG}/api/autosave  +50ms  likely`);
  assert.equal(view.requestText(search), `r4  200 POST ${BLOG}/graphql  graphql:SearchPosts  +600ms  likely`);
  assert.equal(view.requestText(view.listedUnder(timeline, load.n)[0]), `r1  200 GET ${BLOG}/admin/posts/42/edit  -50ms  exact: navigation`);
  const odd = view.requestRows(buildTimeline([], [{ n: 0, at: iso(T), method: 'G E T', url: 'https://x.example.com/\u202e?<b>', status: '<i>' }]))[0];
  assert.equal(view.requestText(odd), 'r0  "<i>" "G E T" "https://x.example.com/\\u202e?<b>"');
});
check('where a value was sent, as a line: the request, then the place and how it matched', () =>
  assert.equal(view.sentText(view.sentIn(timeline, title.n)[0]), `r3  PUT ${BLOG}/api/autosave  body:$.title  (while typing)`));
check('the outline nearest an event: the one taken after it, or else the page as it was at its time', () => {
  assert.deepEqual(view.outlineFor(EVENTS, title), { row: outline, after: true });
  assert.deepEqual(view.outlineFor(EVENTS, mark), { row: outline, after: false });
  assert.equal(view.outlineFor(EVENTS, click), null);
  assert.deepEqual(view.outlineFor(EVENTS, outline), { row: outline, after: false });
});
check("an event's value: quoted, a masked one by its reason, typing that has none yet as such", () => {
  assert.equal(view.valueText(title), '"Spring <img src=x onerror=alert(1)>"');
  assert.equal(view.valueText(secret), '<masked password>');
  assert.equal(view.valueText(typing), '(typing)');
  assert.equal(view.valueText(click), null);
  assert.equal(view.valueText({ kind: 'dialog', dialog: 'prompt', value: 'line\none' }), '"line\\none"');
});
check('a descriptor as a table: each field, a list joined, a rect as its box, every value printable', () => {
  const rows = view.descriptorRows({
    role: 'button',
    name: 'Delete \u202epost \u001b[31mnow',
    state: ['disabled', 'expanded'],
    context: ['main', 'form "Edit post"'],
    form: { name: 'Edit post', method: 'POST', action: '/admin/posts/42' },
    rect: [10, 20, 120.5, 32],
    shadow: 'open',
    ignored: true,
    odd: { deep: ['x'] },
    skipped: null,
  });
  assert.deepEqual(rows, [
    ['role', 'button'],
    ['name', 'Delete \\u202epost \\u001b[31mnow'],
    ['state', 'disabled, expanded'],
    ['context', 'main › form "Edit post"'],
    ['form', 'name Edit post · method POST · action /admin/posts/42'],
    ['rect', '10, 20 · 120.5 × 32'],
    ['shadow', 'open'],
    ['ignored', 'true'],
    ['odd', '{"deep":["x"]}'],
  ]);
  assert.deepEqual(view.descriptorRows(null), []);
  assert.deepEqual(view.descriptorRows('a string'), []);
});
check("an event row's own members, for the table above its descriptor: its envelope and kind's fields, not its value or numbering", () => {
  const rows = view.eventRows(title);
  assert.deepEqual(rows.map(([k]) => k), ['kind', 'time', 'tab', 'frame', 'top', 'page', 'id', 'state', 'role', 'name', 'field']);
  assert.equal(Object.fromEntries(rows).time, '10:15:03.000');
});

// --- the Requests tab -----------------------------------------------------------------
const requests = view.requestRows(timeline);
check("the Requests tab lists each request once, in the index's order, a live channel's handshake and segments as one row", () => {
  assert.deepEqual(requests.map((q) => [q.r, q.rows]), [[0, [0]], [1, [1]], [2, [2]], [3, [3]], [4, [4]], [5, [5, 6]]]);
  assert.equal(requests[5].channel, true);
});
check("its filter finds a request by method, status, URL or operation", () => {
  assert.deepEqual(requests.filter((q) => view.requestMatches(q, 'searchposts')).map((q) => q.r), [4]);
  assert.deepEqual(requests.filter((q) => view.requestMatches(q, 'put')).map((q) => q.r), [3]);
  assert.deepEqual(requests.filter((q) => view.requestMatches(q, '101')).map((q) => q.r), [5]);
  assert.equal(requests.filter((q) => view.requestMatches(q, '')).length, requests.length);
});

// --- Refresh ------------------------------------------------------------------------------
check('Refresh adds the rows after the last it had, and none twice', () => {
  const more = [{ ...mark, n: 9 }, { n: 11, kind: 'click', t: T + 9000, tab: 3 }, { n: 12, kind: 'mark', t: T + 9500, text: 'y' }];
  assert.deepEqual(view.mergeEvents(EVENTS, more).map((r) => r.n), [...EVENTS.map((r) => r.n), 11, 12]);
  assert.equal(view.lastEvent(EVENTS), 10);
  assert.equal(view.lastEvent([]), null);
});

console.log('timeline view');
console.log(results.join('\n'));
