// Outlines as page.js records them from what the page agent sends
// (page/outline.js takes them, page/agent.js sends them): each member read
// and checked, the event an outline follows named, a load's and a route's
// outline after its navigation, an outline the same as its frame's last,
// the cap, the size, masking again with the values typed into credential
// fields, and Outlines without Actions. page.js takes every Chrome
// dependency as an argument, so it runs in Node.
//
//   node extension/tests/outline.test.mjs

import assert from 'node:assert/strict';

import { ACTION_KINDS, OUTLINE_LIMITS, OUTLINE_MAX_BYTES, PageRecorder } from '../page.js';
// A classic script that defines globalThis.netcaptureMask.
import '../mask.js';

const MASK = globalThis.netcaptureMask;

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the events, then check.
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

const TAB = { tabId: 7 };
const TOP = { tabId: 7, frameId: 0, url: 'https://blog.example.com/admin/posts', origin: 'https://blog.example.com' };
const FRAME = { tabId: 7, frameId: 4, url: 'https://pay.example.test/card', origin: 'https://pay.example.test', topUrl: 'https://blog.example.com/admin/posts' };
const SERVER = 'https://captures.example.com';
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const rowOf = ({ detail, ...row }) => row;

/** A recorder with Outlines and, unless told otherwise, Actions on, recording tab 7 at the posts page. */
function makeRecorder(overrides = {}) {
  const events = [];
  const routes = [];
  const env = {
    tabs: new Map([[7, { url: 'https://blog.example.com/admin/posts', title: 'Posts' }]]),
    clock: 1_789_208_120_000,
  };
  // URLs are masked as the capture masks them, with the live values the recorder keeps.
  const recorder = new PageRecorder({
    boot: 'k3f9qa',
    maskUrl: (url) => MASK.maskUrl(url, MASK.liveValues(recorder.secrets() ?? [])),
    mask: MASK,
    pageRef: () => 'page_a1b2c3d4_1',
    onServer: (url) => typeof url === 'string' && url.startsWith(SERVER),
    excluded: (url) => typeof url === 'string' && url.includes('/analytics/'),
    pages: ['blog.example.com'],
    agents: true,
    outlines: true,
    onRoute: (tabId) => routes.push(tabId),
    tabInfo: async (tabId) => env.tabs.get(tabId) ?? null,
    send: async () => ({}),
    onEvent: (event) => events.push(event),
    now: () => env.clock,
    waits: { load: 40, sameDocument: 20 },
    ...overrides,
  });
  recorder.track(7);
  recorder.tab(7).url = 'https://blog.example.com/admin/posts';
  recorder.tab(7).mainFrame = 'MAIN';
  recorder.tab(7).frames.set('PAY', 'https://pay.example.test/card');
  return { recorder, events, routes, env };
}

/** An outline as page/agent.js sends it. */
const outlineItem = (overrides = {}) => ({
  at: 1_789_208_119_800.5,
  url: 'https://blog.example.com/admin/posts',
  reason: 'action',
  title: 'Posts – Blog admin',
  viewport: { w: 1280, h: 800, dpr: 2, x: 0, y: 120 },
  total: 1208,
  nodes: [
    { d: 0, role: 'main' },
    { d: 1, role: 'heading', name: 'Posts', level: 1 },
    { d: 1, role: 'form', name: 'Search', method: 'GET', action: '/admin/posts' },
    { d: 2, role: 'searchbox', name: 'Search posts', field: 'q', value: 'draft', rect: [10, 20, 200, 24] },
    { d: 2, role: 'button', name: 'Search', type: 'submit', rect: [220, 20, 60, 24] },
    { d: 1, text: 'Three drafts' },
  ],
  ...overrides,
});
const SAVE = { role: 'button', name: 'Save', tag: 'button', rect: [120, 340, 64, 28] };

{
  // An outline after a click: it names the click by the event id it was recorded under.
  const { recorder, events } = makeRecorder();
  const click = recorder.agentAction(TOP, { kind: 'click', at: 1_789_208_119_500, button: 0, count: 1, x: 1, y: 2, a: 'ab12cd:3', target: SAVE });
  const outline = await recorder.agentOutline(TOP, outlineItem({ of: 'ab12cd:3' }));
  check('an outline after an action is an outline event that names the action, its nodes in its detail', () => {
    assert.equal(events.length, 2);
    assert.deepEqual(rowOf(outline), {
      id: 'k3f9qa.2',
      kind: 'outline',
      t: 1_789_208_119_800.5,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: 'https://blog.example.com/admin/posts',
      page: 'page_a1b2c3d4_1',
      reason: 'action',
      of: click.id,
      title: 'Posts – Blog admin',
      nodes: 6,
      total: 1208,
    });
    assert.deepEqual(outline.detail, { format: 'outline/1', viewport: { w: 1280, h: 800, x: 0, y: 120, dpr: 2 }, nodes: outlineItem().nodes });
  });

  // What is not a node's, or is not one, is left out; strings are clipped.
  const odd = await recorder.agentOutline(TOP, outlineItem({
    reason: 'stop',
    of: 'ab12cd:3',
    truncated: 'time',
    nodes: [
      { d: 0, role: 'main', onclick: 'x', style: 'color:red' },
      { d: 1, role: 'heading', name: 'x'.repeat(500), level: 12 },
      { d: 1, role: 'Bad Role', text: 'kept text' },
      { d: -1, role: 'button' },
      { d: 1 },
      'not a node',
      { d: 1, role: 'row', more: 480 },
      { d: 1, role: 'link', name: 'Edit', href: 'javascript:alert(1)', rect: [1, 2, 3, 'x'] },
      { d: 1, role: 'textbox', value: { masked: 'password', length: 9 }, state: ['required', 'hovered'] },
      { d: 1, ignored: true, name: 'Account 4412' },
    ],
  }));
  check('a stop outline names nothing it followed, and says the walk was cut', () => assert.deepEqual([odd.reason, 'of' in odd, odd.truncated], ['stop', false, 'time']));
  check('members a node does not have, and nodes that are not, are left out; strings are clipped', () =>
    assert.deepEqual(odd.detail.nodes, [
      { d: 0, role: 'main' },
      { d: 1, role: 'heading', name: 'x'.repeat(160) },
      { d: 1, text: 'kept text' },
      { d: 1, role: 'row', more: 480 },
      { d: 1, role: 'link', name: 'Edit', href: 'javascript:alert(1)' },
      { d: 1, role: 'textbox', value: { masked: 'password' }, state: ['required'] },
      { d: 1, ignored: true },
    ]));

  // A trigger the agent took with a later one's outline: skipped for the rate, naming what it followed.
  const second = recorder.agentAction(TOP, { kind: 'click', at: 1_789_208_119_600, button: 0, count: 1, x: 1, y: 2, a: 'ab12cd:4', target: SAVE });
  const rate = await recorder.agentOutline(TOP, { at: 1_789_208_119_700, url: 'https://blog.example.com/admin/posts', reason: 'action', of: 'ab12cd:4', skipped: 'rate', nodes: [{ d: 0, role: 'main' }] });
  check('a trigger whose outline was taken with a later one is an outline skipped for the rate, naming what it followed, with no detail', () =>
    assert.deepEqual(rate, { id: rate.id, kind: 'outline', t: 1_789_208_119_700, tab: 7, frame: 'MAIN', top: true, url: 'https://blog.example.com/admin/posts', page: 'page_a1b2c3d4_1', reason: 'action', of: second.id, skipped: 'rate' }));
  check('and counts toward no cap', () => assert.equal(recorder.outlineCount, 2));

  // An unknown reason, or no nodes, is no outline.
  const before = events.length;
  await recorder.agentOutline(TOP, outlineItem({ reason: 'hover' }));
  await recorder.agentOutline(TOP, { ...outlineItem(), nodes: 'x' });
  check('an outline of no reason the agent has, or without nodes, is not recorded', () => assert.equal(events.length, before));
}

{
  // A load's outline waits for its navigation, held for its title, and names it.
  const { recorder, events, env } = makeRecorder();
  env.tabs.set(7, { url: 'https://blog.example.com/admin/posts/42', title: 'Spring update' });
  await recorder.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'MAIN', loaderId: 'L1', url: 'https://blog.example.com/admin/posts/42' }, type: 'Navigation' });
  const pending = recorder.agentOutline(TOP, outlineItem({ reason: 'load', url: 'https://blog.example.com/admin/posts/42' }));
  const meanwhile = events.length;
  await recorder.handleEvent(TAB, 'Page.domContentEventFired', {});
  const outline = await pending;
  const [navigate] = events;
  check("a load's outline is recorded after the navigation it follows, which it names", () => {
    assert.equal(meanwhile, 0);
    assert.deepEqual(events.map((e) => e.kind), ['navigate', 'outline']);
    assert.deepEqual([outline.reason, outline.of], ['load', navigate.id]);
  });

  // A route: the agent is told to take the new view's outline, which names the route's navigate.
  const { recorder: spa, events: spaEvents, routes } = makeRecorder();
  await spa.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://blog.example.com/admin/posts?page=2', navigationType: 'historyApi' });
  const routed = spa.agentOutline(TOP, outlineItem({ reason: 'route', url: 'https://blog.example.com/admin/posts?page=2' }));
  const before = spaEvents.length;
  const outlined = await routed;
  await spa.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://blog.example.com/analytics/x', navigationType: 'historyApi' });
  await spa.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'FRAME2', url: 'https://blog.example.com/frame', navigationType: 'historyApi' });
  await spa.settled();
  check("a route of the top frame on a view recorded has its agent take the new view's outline", () => assert.deepEqual(routes, [7]));
  check("and that outline is recorded after the route's navigate, held for its title, which it names", () => {
    assert.equal(before, 0);
    assert.deepEqual([spaEvents[0].kind, spaEvents[0].how, outlined.of], ['navigate', 'same-document', spaEvents[0].id]);
  });
}

{
  // The same outline again, in the same frame: named rather than sent again.
  const { recorder } = makeRecorder();
  const first = await recorder.agentOutline(TOP, outlineItem());
  const again = await recorder.agentOutline(TOP, outlineItem({ reason: 'stop', at: 1_789_208_119_900 }));
  const inFrame = await recorder.agentOutline(FRAME, outlineItem({ url: 'https://pay.example.test/card' }));
  const frameAgain = await recorder.agentOutline(FRAME, outlineItem({ url: 'https://pay.example.test/card' }));
  const changed = await recorder.agentOutline(TOP, outlineItem({ nodes: [...outlineItem().nodes, { d: 1, role: 'status', text: 'Saved' }] }));
  const back = await recorder.agentOutline(TOP, outlineItem());
  check('an outline the same as the last of its frame says which it is the same as, with its own row', () => {
    assert.deepEqual(again.detail, { same: first.id });
    assert.deepEqual([again.reason, again.nodes, again.total, again.title], ['stop', 6, 1208, 'Posts – Blog admin']);
  });
  check("a frame's outline is compared with that frame's, from the debugger's frame of it", () => {
    assert.ok(Array.isArray(inFrame.detail.nodes));
    assert.equal(inFrame.frame, 'PAY');
    assert.equal(inFrame.top, undefined);
    assert.deepEqual(frameAgain.detail, { same: inFrame.id });
  });
  check('an outline that differs is sent whole, and the next is compared with it', () => {
    assert.equal(changed.nodes, 7);
    assert.ok(Array.isArray(back.detail.nodes));
  });
  // A viewport scrolled is another outline: the nodes' boxes are in it.
  const scrolled = await recorder.agentOutline(TOP, outlineItem({ viewport: { w: 1280, h: 800, dpr: 2, x: 0, y: 900 } }));
  check('so is one whose viewport moved', () => assert.ok(Array.isArray(scrolled.detail.nodes)));
}

{
  // The cap: after OUTLINE_LIMITS.perCapture, one is recorded as skipped.
  const { recorder, events, env } = makeRecorder();
  for (let i = 0; i < OUTLINE_LIMITS.perCapture; i++) await recorder.agentOutline(TOP, outlineItem({ total: i }));
  const over = await recorder.agentOutline(TOP, outlineItem({ total: 9999 }));
  check(`after ${OUTLINE_LIMITS.perCapture} outlines a capture records one as skipped, with no detail`, () => {
    assert.equal(events.filter((e) => e.kind === 'outline' && e.detail).length, OUTLINE_LIMITS.perCapture);
    assert.deepEqual(over, { id: over.id, kind: 'outline', t: over.t, tab: 7, frame: 'MAIN', top: true, url: 'https://blog.example.com/admin/posts', page: 'page_a1b2c3d4_1', reason: 'action', skipped: 'cap' });
  });
  // More past the cap: a frame's are said to be skipped once a minute, each frame's on its own.
  const at = outlineItem().at;
  const within = [];
  for (let i = 1; i <= 5; i++) within.push(await recorder.agentOutline(TOP, outlineItem({ at: at + i * 1000 })));
  const inFrame = await recorder.agentOutline(FRAME, outlineItem({ url: 'https://pay.example.test/card', at: at + 6000 }));
  env.clock += OUTLINE_LIMITS.skippedMs;
  const later = await recorder.agentOutline(TOP, outlineItem({ at: at + OUTLINE_LIMITS.skippedMs }));
  const rateAfterCap = await recorder.agentOutline(TOP, { at: at + 7000, url: 'https://blog.example.com/admin/posts', reason: 'action', skipped: 'rate' });
  check('one skipped for the rate past the cap is not recorded either', () => assert.equal(rateAfterCap, null));
  check(`past the cap, at most one outline of a frame every ${OUTLINE_LIMITS.skippedMs / 1000} s is recorded as skipped`, () => {
    assert.deepEqual(within, [null, null, null, null, null]);
    assert.equal(inFrame?.skipped, 'cap');
    assert.equal(later?.skipped, 'cap');
  });
}

{
  // The size of the kind: nodes past it go, last first.
  const { recorder } = makeRecorder();
  const big = Array.from({ length: 1900 }, (_, i) => ({ d: 1, role: 'listitem', text: `${i} ${'y'.repeat(115)}` }));
  const outline = await recorder.agentOutline(TOP, outlineItem({ nodes: big, total: 40_000 }));
  check(`an outline is kept within ${OUTLINE_MAX_BYTES} bytes, its last nodes left out, and says it was cut`, () => {
    assert.ok(bytes(outline) <= OUTLINE_MAX_BYTES, String(bytes(outline)));
    assert.ok(outline.nodes > 1000 && outline.nodes < 1900, String(outline.nodes));
    assert.equal(outline.detail.nodes.length, outline.nodes);
    assert.equal(outline.detail.nodes.at(-1).text, big[outline.nodes - 1].text);
    assert.equal(outline.truncated, 'bytes');
  });
  const many = await recorder.agentOutline(TOP, outlineItem({ nodes: Array.from({ length: 2500 }, () => ({ d: 0, role: 'button', name: 'B' })) }));
  check(`and to ${OUTLINE_LIMITS.nodes} nodes`, () => assert.equal(many.nodes, OUTLINE_LIMITS.nodes));
  // Nodes of every size near the limit, so that one cut lands a few bytes
  // past it: the event is measured whole, its id and the mark that it was cut included.
  const over = [];
  for (let i = 0; i < 160; i++) {
    const nodes = Array.from({ length: 1990 }, (_, k) => ({ d: 1, role: 'listitem', text: 'z'.repeat(100 + ((k * 7 + i * 13) % 21)) }));
    const cut = await recorder.agentOutline(TOP, outlineItem({ nodes, total: 50_000 + i, title: `Posts ${'t'.repeat(i % 40)}` }));
    if (bytes(cut) > OUTLINE_MAX_BYTES) over.push(bytes(cut) - OUTLINE_MAX_BYTES);
  }
  check(`whatever the size of its nodes, no outline is over ${OUTLINE_MAX_BYTES} bytes whole`, () => assert.deepEqual(over, []));
}

{
  // Masked again in the service worker: card numbers, and values typed into credential fields.
  const { recorder, env } = makeRecorder();
  // As the agent reports the values of the credential fields being edited.
  recorder.agentLive(TOP, [
    { f: 'ab12cd:1', v: 'Tr0ub4dor&3', r: 'password', at: env.clock },
    { f: 'ab12cd:2', v: '493817', r: 'one-time-code', at: env.clock },
  ]);
  const outline = await recorder.agentOutline(TOP, outlineItem({
    title: 'Code 493817 sent',
    nodes: [
      { d: 0, role: 'textbox', name: 'Note', field: 'note', value: '4111 1111 1111 1111' },
      { d: 0, role: 'textbox', name: 'Order', field: 'orderId', value: '4111111111111111' },
      { d: 0, role: 'textbox', name: 'Echo', value: 'Tr0ub4dor&3' },
      { d: 0, text: 'Your code is 493817, it expires soon' },
      { d: 0, role: 'link', name: 'Verify', href: 'https://blog.example.com/verify?c=493817' },
      { d: 0, role: 'form', method: 'GET', action: '/verify?code=493817' },
      { d: 0, role: 'status', text: 'Typed 4321' },
    ],
  }));
  const [card, order, echo, text, link, form, short] = outline.detail.nodes;
  check("a node's value that is a card number is masked, but under an identifier's name", () => {
    assert.deepEqual(card.value, { masked: 'card' });
    assert.equal(order.value, '4111111111111111');
  });
  check('a value typed into a credential field is masked wherever an outline holds it: a value, text, a link, a title', () => {
    assert.deepEqual(echo.value, { masked: 'password' });
    assert.equal(text.text, 'Your code is [masked:one-time-code], it expires soon');
    assert.equal(link.href, 'https://blog.example.com/verify?c=%5Bmasked%3Aone-time-code%5D');
    assert.equal(form.action, '/verify?code=%5Bmasked%3Aone-time-code%5D');
    assert.equal(outline.title, 'Code [masked:one-time-code] sent');
  });
  check('a value shorter than 6 characters is not looked for inside text', () => assert.equal(short.text, 'Typed 4321'));
  // A PIN, shorter than that, that the page shows as the whole of a string.
  recorder.agentLive(TOP, [{ f: 'ab12cd:3', v: '4821', r: 'pin', at: env.clock }]);
  const pin = await recorder.agentOutline(TOP, outlineItem({
    title: ' 4821 ',
    nodes: [
      { d: 0, role: 'dialog', name: '4821' },
      { d: 1, text: '4821' },
      { d: 1, role: 'status', name: 'PIN', text: ' 4821' },
      { d: 1, text: 'PIN 4821 set' },
    ],
  }));
  check('a shorter one is masked where it is the whole of a string, a name, text or a title, and not inside one', () => {
    assert.deepEqual(pin.detail.nodes.map((n) => n.name ?? n.text), ['[masked:pin]', '[masked:pin]', 'PIN', 'PIN 4821 set']);
    assert.equal(pin.detail.nodes[2].text, '[masked:pin]');
    assert.equal(pin.title, '[masked:pin]');
  });
  const { recorder: off } = makeRecorder({ mask: null, maskUrl: (url) => url });
  const clear = await off.agentOutline(TOP, outlineItem({ nodes: [{ d: 0, role: 'textbox', value: '4111 1111 1111 1111' }] }));
  check('with Mask credentials off, what the agent sends is kept', () => assert.equal(clear.detail.nodes[0].value, '4111 1111 1111 1111'));
}

{
  // What is not recorded: as for actions.
  const { recorder, events } = makeRecorder();
  await recorder.agentOutline({ ...TOP, tabId: 9 }, outlineItem());
  recorder.tab(7).url = 'https://shop.example.org/';
  await recorder.agentOutline({ ...TOP, url: 'https://shop.example.org/' }, outlineItem({ url: 'https://shop.example.org/' }));
  recorder.tab(7).url = 'https://blog.example.com/admin/posts';
  await recorder.agentOutline({ ...FRAME, url: `${SERVER}/captures` }, outlineItem({ url: `${SERVER}/captures` }));
  await recorder.agentOutline({ ...FRAME, url: 'https://blog.example.com/analytics/frame' }, outlineItem({ url: 'https://blog.example.com/analytics/frame' }));
  const { recorder: noOutlines, events: none } = makeRecorder({ outlines: false });
  await noOutlines.agentOutline(TOP, outlineItem());
  await recorder.drain();
  await recorder.agentOutline(TOP, outlineItem());
  check('no outline from a tab not recorded, a view off the sites, the server or an excluded frame, with Outlines off, or after Stop', () => {
    assert.deepEqual(events, []);
    assert.deepEqual(none, []);
  });
}

{
  // Outlines without Actions: page activity is the outlines and the recording's own events.
  const { recorder, events, env } = makeRecorder({ actions: false });
  env.tabs.set(7, { url: 'https://blog.example.com/admin/posts/42', title: 'Spring update' });
  recorder.session({ policy: { v: 1 } });
  await recorder.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'MAIN', loaderId: 'L1', url: 'https://blog.example.com/admin/posts/42' }, type: 'Navigation' });
  const pending = recorder.agentOutline(TOP, outlineItem({ reason: 'load', url: 'https://blog.example.com/admin/posts/42' }));
  await recorder.handleEvent(TAB, 'Page.domContentEventFired', {});
  const load = await pending;
  const click = recorder.agentAction(TOP, { kind: 'click', at: 1_789_208_119_500, button: 0, count: 1, a: 'ab12cd:1', target: SAVE });
  await recorder.mark({ tabId: 7, text: 'here' });
  recorder.gap({ reason: 'worker-restart' });
  check('with Actions off, no event of the Actions stream is recorded: no navigation, action or mark', () => {
    assert.equal(click, null);
    assert.deepEqual(events.map((e) => e.kind), ['session', 'outline', 'gap']);
    assert.ok(!events.some((e) => ACTION_KINDS.has(e.kind)));
  });
  check('a load outline then names no navigation', () => assert.deepEqual([load.reason, 'of' in load], ['load', false]));
}

{
  // Snapshot now: a mark, and the outlines its tab's agents take now name it.
  const { recorder, env, events } = makeRecorder();
  const asked = await recorder.snapshotNow({ tabId: 7, text: 'checkout' });
  const manual = await recorder.agentOutline(TOP, outlineItem({ reason: 'manual' }));
  env.clock += OUTLINE_LIMITS.manualMs + 1;
  const late = await recorder.agentOutline(TOP, outlineItem({ reason: 'manual', total: 1 }));
  const marks = () => events.filter((e) => e.kind === 'mark').length;
  const marked = marks();
  const notRecorded = await recorder.snapshotNow({ tabId: 9 });
  recorder.tab(7).url = 'https://shop.example.org/';
  const offSite = await recorder.snapshotNow({ tabId: 7 });
  const markedSince = marks() - marked;
  check('Snapshot now marks the moment and asks the tab for its outlines, which name the mark', () => {
    assert.equal(asked, 7);
    assert.equal(manual.reason, 'manual');
    assert.match(manual.of, /^k3f9qa\.\d+$/);
  });
  check('one taken long after names none, and a tab not recorded, or off the sites, is not asked, nor marked', () => {
    assert.equal('of' in late, false);
    assert.deepEqual([notRecorded, offSite], [null, null]);
    assert.equal(markedSince, 0);
  });
}

console.log('outline');
console.log(results.join('\n'));
