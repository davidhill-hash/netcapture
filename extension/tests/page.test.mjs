// Replays DevTools protocol sequences, and the tab, mark and session calls
// background.js makes, through page.js, and checks the events that come out.
// page.js takes every Chrome dependency as an argument, so it runs in Node
// with no browser.
//
//   node extension/tests/page.test.mjs

import assert from 'node:assert/strict';

import { Capture } from '../capture.js';
import { DEFAULTS } from '../config.js';
import { ValueLinker } from '../links.js';
import { AGENT_LIMITS, DESCRIPTOR_MAX_BYTES, EVENT_MAX_BYTES, EVENT_ROW_MAX_BYTES, PAGE_EVENTS, PageRecorder, newBoot } from '../page.js';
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TAB = { tabId: 7 };
const SERVER = 'https://captures.example.com';

/**
 * A recorder with stand-ins for Chrome: `tabs` is what chrome.tabs.get
 * answers, `documents` the document requests the capture holds by loader id,
 * `pages` the HAR page current in each tab, `frameTree` what Page.getFrameTree
 * answers, and `clock` the time now() reads.
 */
function makeRecorder(overrides = {}) {
  const events = [];
  const sent = [];
  const env = {
    tabs: new Map([[7, { url: 'https://blog.example.com/admin/posts', title: 'Posts – Blog admin' }]]),
    documents: new Map(),
    pages: new Map([[7, 'page_a1b2c3d4_1']]),
    frameTree: { frameTree: { frame: { id: 'MAIN' } } },
    clock: 1_789_208_120_000,
  };
  const recorder = new PageRecorder({
    boot: 'k3f9qa',
    maskUrl: MASK.maskUrl,
    mask: MASK,
    pageRef: (tabId) => env.pages.get(tabId) ?? null,
    documentRequest: (source, loaderId) => env.documents.get(`${source.tabId}:${loaderId}`) ?? null,
    onServer: (url) => typeof url === 'string' && url.startsWith(SERVER),
    excluded: (url) => typeof url === 'string' && url.includes('/analytics/'),
    tabInfo: async (tabId) => env.tabs.get(tabId) ?? null,
    send: async (target, method, params) => {
      sent.push({ target, method, params });
      if (method === 'Page.getFrameTree') return env.frameTree;
      return {};
    },
    onEvent: (event) => events.push(event),
    now: () => env.clock,
    waits: { load: 40, sameDocument: 20 },
    ...overrides,
  });
  return { recorder, events, sent, env };
}

/** The frames Chrome reports for a top-level navigation of tab 7. */
const navigated = (recorder, { url, loaderId = 'L1', id = 'MAIN', type = 'Navigation', urlFragment } = {}) =>
  recorder.handleEvent(TAB, 'Page.frameNavigated', { frame: { id, loaderId, url, urlFragment }, type });
const contentLoaded = (recorder) => recorder.handleEvent(TAB, 'Page.domContentEventFired', { timestamp: 5 });
const rowOf = ({ detail, ...row }) => row;
const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

// --- navigate: a document load ---------------------------------------------------
{
  const { recorder, events, env } = makeRecorder();
  env.documents.set('7:L1', { requestId: 'L1', wallTime: 1_789_208_121.5 });
  env.tabs.set(7, { url: 'https://blog.example.com/admin/posts/42?tab=edit', title: 'Spring update – Blog admin' });
  await recorder.handleEvent(TAB, 'Page.frameStartedNavigating', { frameId: 'MAIN', url: 'https://blog.example.com/admin/posts/42?tab=edit', loaderId: 'L1', navigationType: 'differentDocument' });
  env.clock += 30;
  await recorder.handleEvent(TAB, 'Page.frameRequestedNavigation', { frameId: 'MAIN', reason: 'formSubmissionPost', url: 'https://blog.example.com/admin/posts/42', disposition: 'currentTab' });
  env.clock += 400;
  env.pages.set(7, 'page_a1b2c3d4_2');
  await navigated(recorder, { url: 'https://blog.example.com/admin/posts/42?tab=edit' });
  const beforeContent = events.length;
  await contentLoaded(recorder);
  await recorder.settled();
  const [navigate] = events;

  check('a top-level navigation is held until its document has loaded, for its title', () => assert.equal(beforeContent, 0));
  check('then it is a navigate event, with how, type, cause, req and title', () => {
    assert.deepEqual(navigate, {
      id: 'k3f9qa.1',
      kind: 'navigate',
      t: 1_789_208_121_500,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: 'https://blog.example.com/admin/posts/42?tab=edit',
      page: 'page_a1b2c3d4_2',
      how: 'load',
      type: 'differentDocument',
      cause: 'formSubmissionPost',
      req: 'L1',
      title: 'Spring update – Blog admin',
    });
  });
  check('a navigate with a document request is placed at the start of that request', () =>
    assert.equal(navigate.t, env.documents.get('7:L1').wallTime * 1000));
}

{
  // No document request (filtered out, or never seen), no reason, no type,
  // no DOMContentLoaded: the wait runs out and the title is read then.
  const { recorder, events, env } = makeRecorder();
  await recorder.handleEvent(TAB, 'Page.frameRequestedNavigation', { frameId: 'MAIN', reason: 'anchorClick', url: 'https://blog.example.com/admin' });
  env.clock += 5_001;
  env.tabs.set(7, { url: 'https://blog.example.com/admin', title: 'Admin' });
  await navigated(recorder, { url: 'https://blog.example.com/admin' });
  await sleep(80);
  await recorder.settled();
  check('a cause older than five seconds is not taken, and a navigate without a request is placed when it committed', () => {
    assert.equal(events.length, 1);
    assert.equal(events[0].cause, undefined);
    assert.equal(events[0].req, undefined);
    assert.equal(events[0].type, undefined);
    assert.equal(events[0].t, env.clock);
  });
  check('without DOMContentLoaded the title is read once the wait runs out', () => assert.equal(events[0].title, 'Admin'));
}

{
  // The tab is on another document by the time the title is read.
  const { recorder, events, env } = makeRecorder();
  await navigated(recorder, { url: 'https://blog.example.com/one', loaderId: 'L1' });
  env.tabs.set(7, { url: 'https://blog.example.com/two', title: 'Two' });
  await navigated(recorder, { url: 'https://blog.example.com/two', loaderId: 'L2' });
  await contentLoaded(recorder);
  await recorder.settled();
  check('a navigation followed by another before its title is read has none, rather than the next one\'s', () => {
    assert.deepEqual(events.map((e) => [e.url, e.title]), [['https://blog.example.com/one', undefined], ['https://blog.example.com/two', 'Two']]);
  });
}

{
  // Chrome titles a page without a <title> with its URL.
  const { recorder, events, env } = makeRecorder();
  env.tabs.set(7, { url: 'https://blog.example.com/plain', title: 'blog.example.com/plain' });
  await navigated(recorder, { url: 'https://blog.example.com/plain' });
  await contentLoaded(recorder);
  await recorder.settled();
  check('a page with no title has none, rather than its URL again', () => assert.equal(events[0].title, undefined));
}

{
  // Chrome shows a URL without http://, with its escapes of UTF-8 and of
  // spaces decoded: the title headless Chrome gives an untitled page at
  // this URL, which is no title either. A title of a page's own that
  // begins with a host and a port is masked as a URL all the same.
  const { recorder, events, env } = makeRecorder();
  const untitled = 'http://localhost:3000/login?user=a&password=p%C3%A4ss%21word&note=a%20b';
  env.tabs.set(7, { url: untitled, title: 'localhost:3000/login?user=a&password=päss%21word&note=a b' });
  await navigated(recorder, { url: untitled });
  await contentLoaded(recorder);
  await recorder.settled();
  const own = 'http://localhost:3000/reset?step=2';
  env.tabs.set(7, { url: own, title: 'localhost:3000/reset?step=2&password=hunter22' });
  await navigated(recorder, { url: own, loaderId: 'L2' });
  await contentLoaded(recorder);
  await recorder.settled();
  check('an untitled page at http://localhost has no title, and its password is nowhere', () => {
    assert.equal(events[0].title, undefined);
    assert.equal(events[0].url, 'http://localhost:3000/login?user=a&password=%5Bmasked%3Apassword%5D&note=a%20b');
    assert.ok(!/päss|p%C3%A4ss|hunter22/.test(JSON.stringify(events)), JSON.stringify(events));
  });
  check('a title that begins with a host and a port has the credentials of its query masked', () =>
    assert.equal(events[1].title, 'localhost:3000/reset?step=2&password=%5Bmasked%3Apassword%5D'));
}

{
  // Credentials in the URL, and a title that holds one.
  const { recorder, events, env } = makeRecorder();
  const url = 'https://blog.example.com/session?user=jane&password=hunter22';
  env.tabs.set(7, { url, title: 'Session ?user=jane&password=hunter22' });
  await navigated(recorder, { url, urlFragment: '#top' });
  await contentLoaded(recorder);
  await recorder.settled();
  check('the URL is masked as entries mask URLs, its fragment kept', () =>
    assert.equal(events[0].url, 'https://blog.example.com/session?user=jane&password=%5Bmasked%3Apassword%5D#top'));
  check('and so is a title, like a URL', () => {
    assert.equal(events[0].title, 'Session ?user=jane&password=%5Bmasked%3Apassword%5D');
    assert.ok(!JSON.stringify(events).includes('hunter22'), JSON.stringify(events[0]));
  });
}

{
  // A title is masked as a URL is, as SECURITY.md and docs/events.md say:
  // the credentials of a query string in it, and nothing else of its text.
  const { recorder, events, env } = makeRecorder();
  const titles = ['Sign in ?otp=123456', 'Your code is 123456', 'Search ?q=4111111111111111'];
  for (const [i, title] of titles.entries()) {
    env.tabs.set(7, { url: `https://blog.example.com/t${i}`, title });
    await navigated(recorder, { url: `https://blog.example.com/t${i}`, loaderId: `T${i}` });
    await contentLoaded(recorder);
    await recorder.settled();
  }
  check("a title's query string has its credentials masked, and the rest of its text is kept", () =>
    assert.deepEqual(events.map((e) => e.title), [
      'Sign in ?otp=%5Bmasked%3Aone-time-code%5D',
      'Your code is 123456',
      'Search ?q=%5Bmasked%3Acard%5D',
    ]));
}

{
  const { recorder, events, env } = makeRecorder();
  await navigated(recorder, { url: `${SERVER}/captures` });
  await navigated(recorder, { url: 'https://blog.example.com/analytics/beacon.html' });
  await navigated(recorder, { url: 'about:blank' });
  await recorder.handleEvent(TAB, 'Page.frameNavigated', { frame: { id: 'SUB', parentId: 'MAIN', loaderId: 'L9', url: 'https://pay.example.test/card' }, type: 'Navigation' });
  await recorder.handleEvent({ tabId: 7, sessionId: 'S1' }, 'Page.frameNavigated', { frame: { id: 'OOPIF', loaderId: 'L8', url: 'https://pay.example.test/card' }, type: 'Navigation' });
  await contentLoaded(recorder);
  await sleep(80);
  await recorder.settled();
  check('no navigate for the netcapture server, an excluded document, about:blank or a subframe', () =>
    assert.deepEqual(events, [], JSON.stringify(events)));
  env.tabs.clear();
}

{
  // A single-page app's router moves to a view the exclude filter leaves out
  // (the stand-in excludes /analytics/) while the load before it waits for
  // its title: the title the tab shows by then is the excluded view's.
  const { recorder, events, env } = makeRecorder({ waits: { load: 60_000, sameDocument: 60_000 } });
  env.tabs.set(7, { url: 'https://app.example.test/', title: 'App' });
  await navigated(recorder, { url: 'https://app.example.test/' });
  env.tabs.set(7, { url: 'https://app.example.test/analytics/settings', title: 'Account settings - Jane Doe' });
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://app.example.test/analytics/settings', navigationType: 'historyApi' });
  await contentLoaded(recorder);
  await recorder.settled();
  check('a load whose page moves to an excluded view before its title is read is recorded without a title', () =>
    assert.deepEqual(events.map((e) => [e.how, e.url, e.title ?? null]), [['load', 'https://app.example.test/', null]]));

  // A route change waiting for its title, then another route change to an
  // excluded view within the wait.
  env.tabs.set(7, { url: 'https://app.example.test/orders', title: 'Orders' });
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://app.example.test/orders', navigationType: 'historyApi' });
  env.tabs.set(7, { url: 'https://app.example.test/analytics/profile', title: 'Profile - Jane Doe' });
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://app.example.test/analytics/profile', navigationType: 'historyApi' });
  await recorder.drain();
  check('so is a route change, and no title or URL of the excluded view is recorded', () => {
    assert.deepEqual(events.map((e) => [e.how, e.url, e.title ?? null]), [
      ['load', 'https://app.example.test/', null],
      ['same-document', 'https://app.example.test/orders', null],
    ]);
    assert.ok(!JSON.stringify(events).includes('Jane Doe'), JSON.stringify(events));
  });
}

// --- navigate: the back/forward cache, the same document, tabs open at Start --------
{
  const { recorder, events, env } = makeRecorder();
  env.tabs.set(7, { url: 'https://blog.example.com/admin/posts', title: 'Posts – Blog admin' });
  await recorder.handleEvent(TAB, 'Page.frameStartedNavigating', { frameId: 'MAIN', url: 'https://blog.example.com/admin/posts', loaderId: 'L5', navigationType: 'historyDifferentDocument' });
  await navigated(recorder, { url: 'https://blog.example.com/admin/posts', loaderId: 'L5', type: 'BackForwardCacheRestore' });
  await recorder.settled();
  check('a page restored from the back/forward cache is navigate how back-forward, with its title at once', () => {
    assert.equal(events.length, 1);
    assert.equal(events[0].how, 'back-forward');
    assert.equal(events[0].type, 'historyDifferentDocument');
    assert.equal(events[0].title, 'Posts – Blog admin');
  });
}

{
  const { recorder, events, sent, env } = makeRecorder();
  // The main frame is not known yet, as for a tab open before Start.
  env.tabs.set(7, { url: 'https://app.example.test/orders/42', title: 'Order 42' });
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://app.example.test/orders/42', navigationType: 'historyApi' });
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'CHILD', url: 'https://app.example.test/widget#x', navigationType: 'fragment' });
  await sleep(40);
  await recorder.settled();
  check('a route change in the top frame is navigate how same-document, with its type and title', () => {
    assert.equal(events.length, 1, JSON.stringify(events));
    const [route] = events;
    assert.deepEqual(
      [route.how, route.type, route.url, route.title, route.frame, route.top, route.req],
      ['same-document', 'historyApi', 'https://app.example.test/orders/42', 'Order 42', 'MAIN', true, undefined],
    );
  });
  check('the top frame is asked for once, when not known, with a time limit', () => {
    const asked = sent.filter((c) => c.method === 'Page.getFrameTree');
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].target, { tabId: 7 });
  });
}

{
  const { recorder, events, env } = makeRecorder();
  env.tabs.set(7, { url: 'https://blog.example.com/admin/posts?q=draft', title: 'Posts – Blog admin' });
  env.tabs.set(9, { url: 'about:blank', title: '' });
  env.tabs.set(11, { url: `${SERVER}/captures`, title: 'netcapture' });
  env.pages.delete(7);
  for (const tabId of [7, 9, 11, 404]) await recorder.existing(tabId);
  check('a tab open at Start is navigate how existing, with its URL and title', () => {
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.deepEqual(rowOf(events[0]), {
      id: 'k3f9qa.1',
      kind: 'navigate',
      t: env.clock,
      tab: 7,
      top: true,
      url: 'https://blog.example.com/admin/posts?q=draft',
      how: 'existing',
      title: 'Posts – Blog admin',
    });
  });
}

// --- prerendering -------------------------------------------------------------------
{
  const { recorder, events, env } = makeRecorder();
  const PRE = { tabId: 7, sessionId: 'PRE' };
  await recorder.handleEvent(TAB, 'Target.attachedToTarget', {
    sessionId: 'PRE',
    targetInfo: { targetId: 'T-PRE', type: 'page', subtype: 'prerender', url: 'https://blog.example.com/posts/next' },
  });
  await recorder.handleEvent(PRE, 'Network.requestWillBeSent', { requestId: 'D-PRE', loaderId: 'D-PRE', frameId: 'T-PRE', type: 'Document', request: { url: 'https://blog.example.com/posts/next' } });
  await recorder.handleEvent(PRE, 'Network.requestWillBeSent', { requestId: 'X-1', loaderId: 'D-PRE', frameId: 'T-PRE', type: 'Script', request: { url: 'https://blog.example.com/app.js' } });
  await recorder.handleEvent(PRE, 'Page.frameNavigated', { frame: { id: 'T-PRE', loaderId: 'D-PRE', url: 'https://blog.example.com/posts/next' }, type: 'Navigation' });
  await recorder.handleEvent(PRE, 'Page.domContentEventFired', { timestamp: 9 });
  await sleep(60);
  const whilePrerendering = events.length;
  env.clock += 2_000;
  env.tabs.set(7, { url: 'https://blog.example.com/posts/next', title: 'Next post – Blog' });
  await recorder.handleEvent(TAB, 'Target.targetInfoChanged', {
    targetInfo: { targetId: 'T-PRE', type: 'page', url: 'https://blog.example.com/posts/next' },
  });
  await recorder.settled();

  check('a page being prerendered produces no navigate', () => assert.equal(whilePrerendering, 0));
  check('its activation is navigate how prerender, at the activation, with its document request', () => {
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.deepEqual(
      [events[0].how, events[0].t, events[0].req, events[0].url, events[0].title, events[0].top],
      ['prerender', env.clock, 'D-PRE', 'https://blog.example.com/posts/next', 'Next post – Blog', true],
    );
  });

  // A prerender Chrome discards is never shown.
  await recorder.handleEvent(TAB, 'Target.attachedToTarget', { sessionId: 'PRE2', targetInfo: { targetId: 'T-PRE2', type: 'page', subtype: 'prerender', url: 'https://blog.example.com/other' } });
  await recorder.handleEvent(TAB, 'Target.detachedFromTarget', { sessionId: 'PRE2', targetId: 'T-PRE2' });
  await recorder.handleEvent(TAB, 'Target.targetInfoChanged', { targetInfo: { targetId: 'T-PRE2', type: 'page', url: 'https://blog.example.com/other' } });
  await recorder.settled();
  check('a prerender discarded before it was shown leaves nothing', () => assert.equal(events.length, 1));
}

// --- dialogs --------------------------------------------------------------------------
{
  const { recorder, events, env } = makeRecorder();
  const open = (type, message, extra = {}) =>
    recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url: 'https://blog.example.com/admin/posts/42?token=x', message, type, hasBrowserHandler: true, defaultPrompt: '', ...extra });
  const close = (result, userInput = '') => recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result, userInput });

  await navigated(recorder, { url: 'https://blog.example.com/admin/posts/42' });
  await contentLoaded(recorder);
  await recorder.settled();
  events.length = 0;

  await open('confirm', 'Delete this post?');
  env.clock += 1_200;
  await close(true);
  await open('confirm', 'Discard changes?');
  await close(false);
  await open('prompt', 'New title');
  await close(true, 'Spring update (revised)');
  await open('prompt', 'Enter your password to continue');
  await close(true, 'hunter22');
  await open('prompt', 'Gift card');
  await close(true, '4111 1111 1111 1111');
  await open('alert', 'x'.repeat(900));
  await close(true);
  await open('beforeunload', '');
  // Still open when recording stops.
  await recorder.drain();

  const [confirmed, cancelled, answered, password, card, alert, unload] = events;
  check('a dialog is recorded when it closes, with its kind, message and answer', () => {
    assert.deepEqual(rowOf(confirmed), {
      id: confirmed.id,
      kind: 'dialog',
      t: env.clock,
      tab: 7,
      url: 'https://blog.example.com/admin/posts/42?token=x',
      page: 'page_a1b2c3d4_1',
      dialog: 'confirm',
      message: 'Delete this post?',
      result: true,
    });
    assert.equal(cancelled.result, undefined, 'false is left out');
    assert.equal(answered.value, 'Spring update (revised)');
  });
  check("a prompt's answer is masked when the prompt asks for a credential, or it is a card number", () => {
    assert.deepEqual(password.value, { masked: 'password' });
    assert.deepEqual(card.value, { masked: 'card' });
    assert.ok(!JSON.stringify(events).includes('hunter22'));
  });
  check('a message is clipped to 500 characters', () => assert.equal(alert.message.length, 500));
  check('a dialog still open at Stop is recorded as open', () =>
    assert.deepEqual([unload.dialog, unload.open, unload.result], ['beforeunload', true, undefined]));
  const atStop = events.length;
  await open('alert', 'late');
  await close(true);
  check('nothing is recorded after Stop', () => assert.equal(events.length, atStop));
}

{
  // A dialog of the netcapture server's own pages, or of a document the
  // exclude filter leaves out (the stand-in excludes /analytics/), is not
  // recorded, open or closed; one of a recorded page, in the same tab, is.
  const { recorder, events } = makeRecorder();
  const dialog = async (url, message) => {
    await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url, message, type: 'prompt', defaultPrompt: '' });
    await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true, userInput: `${message} answer` });
  };
  await dialog(`${SERVER}/captures?token=x`, 'Delete this capture?');
  await dialog('https://blog.example.com/analytics/report?user=jane', 'Your account number');
  await dialog('https://blog.example.com/admin/posts', 'New title');
  // Open at Stop, on the server and on an excluded page.
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url: `${SERVER}/captures`, message: 'Leave the server?', type: 'confirm' });
  await recorder.handleEvent({ tabId: 8 }, 'Page.javascriptDialogOpening', { url: 'https://blog.example.com/analytics/', message: 'Still there?', type: 'alert' });
  await recorder.drain();
  check('a dialog on the netcapture server or an excluded page is not recorded, closed or open at Stop', () => {
    assert.deepEqual(events.map((e) => [e.kind, e.message, e.value]), [['dialog', 'New title', 'New title answer']]);
    for (const hidden of ['captures', 'analytics', 'Delete this capture', 'account number', 'Leave the server', 'Still there']) {
      assert.ok(!JSON.stringify(events).includes(hidden), hidden);
    }
  });
}

// --- tabs -----------------------------------------------------------------------------
{
  const { recorder, events, env } = makeRecorder();
  env.tabs.set(8, { url: 'https://pay.example.test/checkout', title: 'Pay' });
  recorder.track(7);
  await recorder.tabOpened({ id: 8, openerTabId: 7, pendingUrl: 'https://pay.example.test/checkout' }, { recorded: true });
  await recorder.tabOpened({ id: 20, openerTabId: 99, url: 'chrome://newtab/' }, { recorded: false });
  await recorder.tabOpened({ id: 21, openerTabId: 7, pendingUrl: `${SERVER}/captures` }, { recorded: false });
  // Opened by window.open(): created with no URL, which it shows afterwards.
  await recorder.tabOpened({ id: 22, openerTabId: 7, url: '' }, { recorded: true });
  recorder.tabUpdated(22, 'https://blog.example.com/popup');
  recorder.tabUpdated(20, 'https://elsewhere.example.com/');
  await recorder.tabClosed(22);
  await recorder.tabActivated(8);
  await recorder.tabActivated(20);
  await recorder.tabClosed(8);
  await recorder.tabClosed(20);
  check('a tab a recorded tab opens is reported, with its opener and whether it is recorded', () => {
    assert.deepEqual(rowOf(events[0]), { id: events[0].id, kind: 'tab', t: env.clock, tab: 8, url: 'https://pay.example.test/checkout', what: 'opened', opener: 7, recorded: true });
    // Not recorded: the field is left out, as false always is; nor is its URL, on the netcapture server.
    assert.deepEqual(rowOf(events[1]), { id: events[1].id, kind: 'tab', t: env.clock, tab: 21, what: 'opened', opener: 7 });
  });
  check('a tab opened with no URL is closed with the one it showed since', () => {
    assert.deepEqual(events.slice(2, 4).map((e) => [e.what, e.tab, e.url]), [
      ['opened', 22, undefined],
      ['closed', 22, 'https://blog.example.com/popup'],
    ]);
  });
  check('so are its activation and its closing, with the URL it last showed', () => {
    assert.deepEqual(events.slice(4).map((e) => [e.what, e.tab, e.url]), [
      ['activated', 8, 'https://pay.example.test/checkout'],
      ['closed', 8, 'https://pay.example.test/checkout'],
    ]);
  });
  check('a tab neither recorded nor opened by one is not', () => assert.ok(!events.some((e) => e.tab === 20)));
}

{
  // With Tabs set to the active tab: tab 7 is recorded, the tab it opens is
  // reported and not recorded, and what that tab opens in turn, the person's
  // webmail or bank, is neither.
  const { recorder, events, env } = makeRecorder();
  env.tabs.set(8, { url: 'https://pay.example.test/checkout', title: 'Pay' });
  env.tabs.set(9, { url: 'https://bank.example.test/accounts', title: 'Accounts' });
  recorder.track(7);
  await recorder.tabOpened({ id: 8, openerTabId: 7, pendingUrl: 'https://pay.example.test/checkout' }, { recorded: false });
  await recorder.tabOpened({ id: 9, openerTabId: 8, pendingUrl: 'https://bank.example.test/login' }, { recorded: false });
  recorder.tabUpdated(9, 'https://bank.example.test/accounts');
  await recorder.tabActivated(9);
  await recorder.mark({ tabId: 8, text: 'over the reported tab' });
  await recorder.tabClosed(9);
  await recorder.tabActivated(8);
  await recorder.tabClosed(8);
  check('a tab opened by a tab reported only for its opener is not reported, nor anything of it', () => {
    assert.ok(!events.some((e) => e.tab === 9), JSON.stringify(events));
    assert.ok(!JSON.stringify(events).includes('bank.example.test'), JSON.stringify(events));
  });
  check('the reported tab itself is opened, activated and closed', () =>
    assert.deepEqual(events.filter((e) => e.kind === 'tab').map((e) => [e.what, e.tab, e.recorded ?? false]), [
      ['opened', 8, false],
      ['activated', 8, false],
      ['closed', 8, false],
    ]));
  check('a Mark over a tab reported and not recorded names no tab, URL or page', () => {
    const mark = events.find((e) => e.kind === 'mark');
    assert.deepEqual(rowOf(mark), { id: mark.id, kind: 'mark', t: env.clock, text: 'over the reported tab' });
  });
}

{
  // With Tabs set to every tab, a tab a recorded tab opens is recorded, and
  // so the tabs it opens are reported.
  const { recorder, events } = makeRecorder();
  recorder.track(7);
  await recorder.tabOpened({ id: 8, openerTabId: 7, pendingUrl: 'https://pay.example.test/checkout' }, { recorded: true });
  await recorder.tabOpened({ id: 9, openerTabId: 8, pendingUrl: 'https://pay.example.test/receipt' }, { recorded: false });
  check('a tab opened by a recorded tab that was opened in turn is reported', () =>
    assert.deepEqual(events.map((e) => [e.what, e.tab, e.opener]), [['opened', 8, 7], ['opened', 9, 8]]));
}

{
  // A tab the capture stops recording: its debugging banner turned down, or
  // gone to the netcapture server. Nothing more is recorded of it until it
  // is recorded again.
  const { recorder, events, env } = makeRecorder({ waits: { load: 60_000, sameDocument: 60_000 } });
  recorder.track(7);
  env.tabs.set(7, { url: 'https://blog.example.com/drafts', title: 'Drafts' });
  await navigated(recorder, { url: 'https://blog.example.com/drafts' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Saved', url: 'https://blog.example.com/drafts' });
  recorder.untrack(7);
  await recorder.settled();
  const atUntrack = events.length;
  await recorder.tabActivated(7);
  await recorder.mark({ tabId: 7, text: 'over a tab no longer recorded' });
  await recorder.tabClosed(7);
  await recorder.settled();
  check('a tab no longer recorded: what waited for its title is recorded without it, and nothing after', () => {
    assert.deepEqual(events.slice(0, atUntrack).map((e) => [e.kind, e.title ?? null]), [['navigate', null]]);
    assert.deepEqual(events.slice(atUntrack).map((e) => e.kind), ['mark']);
  });
  check('a mark over a tab the capture does not record names no tab, URL or page', () =>
    assert.deepEqual(rowOf(events.at(-1)), { id: events.at(-1).id, kind: 'mark', t: env.clock, text: 'over a tab no longer recorded' }));
  recorder.track(7);
  await recorder.tabActivated(7);
  await recorder.drain();
  check('and it is reported again once recorded again', () => assert.deepEqual([events.at(-1).kind, events.at(-1).what], ['tab', 'activated']));
}

{
  // Reasons for navigations that never commit, as for frames that ask for
  // one and then go, are not kept without bound.
  const { recorder } = makeRecorder();
  for (let i = 0; i < 500; i++) await recorder.handleEvent(TAB, 'Page.frameRequestedNavigation', { frameId: `AD${i}`, reason: 'scriptInitiated', url: 'https://ads.example.com/' });
  check('the reasons for navigations not committed are kept for the latest frames only', () => assert.ok(recorder.requested.size <= 50, String(recorder.requested.size)));
}

// --- page sites --------------------------------------------------------------------------
{
  // Page activity is recorded only in tabs whose page is on the sites chosen
  // at Start: blog.example.com, and so www.blog.example.com too.
  const left = [];
  const { recorder, events, env } = makeRecorder({ pages: ['blog.example.com'], onLeave: (tabId) => left.push(tabId) });
  recorder.track(7);
  env.tabs.set(7, { url: 'https://blog.example.com/drafts', title: 'Drafts' });
  await navigated(recorder, { url: 'https://blog.example.com/drafts', loaderId: 'S1' });
  await contentLoaded(recorder);
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Saved', url: 'https://blog.example.com/drafts' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true });
  // Off to another site: no navigate, no dialog, no route change.
  env.tabs.set(7, { url: 'https://shop.example.org/cart', title: 'Cart' });
  await navigated(recorder, { url: 'https://shop.example.org/cart', loaderId: 'S2' });
  await contentLoaded(recorder);
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://shop.example.org/cart#pay', navigationType: 'fragment' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Pay now?', url: 'https://shop.example.org/cart' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true });
  await recorder.mark({ tabId: 7, text: 'over the shop' });
  // And back, under a name of the site's.
  env.tabs.set(7, { url: 'https://www.blog.example.com/posts', title: 'Posts' });
  await navigated(recorder, { url: 'https://www.blog.example.com/posts', loaderId: 'S3' });
  await contentLoaded(recorder);
  await recorder.mark({ tabId: 7, text: 'over the blog' });
  await recorder.settled();

  check('navigations and dialogs are recorded on the page sites and their subdomains only', () =>
    assert.deepEqual(
      events
        .filter((e) => e.kind !== 'mark')
        .map((e) => [e.kind, e.url])
        .sort(),
      [
        ['dialog', 'https://blog.example.com/drafts'],
        ['navigate', 'https://blog.example.com/drafts'],
        ['navigate', 'https://www.blog.example.com/posts'],
      ],
    ));
  check('nothing of the other site is recorded, its title and messages included', () => {
    const text = JSON.stringify(events);
    for (const word of ['shop.example.org', 'Cart', 'Pay now']) assert.ok(!text.includes(word), word);
  });
  check('a Mark over a page of another site names no tab, URL or page', () => {
    const [shop, blog] = events.filter((e) => e.kind === 'mark');
    assert.deepEqual(rowOf(shop), { id: shop.id, kind: 'mark', t: env.clock, text: 'over the shop' });
    assert.equal(blog.tab, 7);
    assert.equal(blog.url, 'https://www.blog.example.com/posts');
  });
  check('a tab whose page leaves the sites is said to, for its agents to be disarmed', () => assert.deepEqual(left, [7]));
}

{
  const { recorder, events, env } = makeRecorder({ pages: ['blog.example.com'] });
  env.tabs.set(7, { url: 'https://blog.example.com/admin', title: 'Admin' });
  env.tabs.set(8, { url: 'https://shop.example.org/', title: 'Shop' });
  env.tabs.set(9, { url: 'chrome://newtab/', title: 'New Tab' });
  recorder.track(7);
  recorder.track(8);
  await recorder.existing(7);
  await recorder.existing(8);
  // A tab the blog opens, for another site; one the person opens; a tab of
  // the other site that opens one of the blog.
  await recorder.tabOpened({ id: 10, openerTabId: 7, pendingUrl: 'https://pay.example.test/checkout' }, { recorded: true });
  await recorder.tabOpened({ id: 9, url: 'chrome://newtab/' }, { recorded: true });
  await recorder.tabOpened({ id: 11, openerTabId: 8, pendingUrl: 'https://blog.example.com/share' }, { recorded: true });
  await recorder.tabActivated(8);
  await recorder.tabActivated(10);
  await recorder.tabActivated(7);
  recorder.tabUpdated(9, 'https://blog.example.com/new');
  env.tabs.set(9, { url: 'https://blog.example.com/new', title: 'New' });
  await recorder.tabActivated(9);
  await recorder.tabClosed(10);
  await recorder.tabClosed(8);
  await recorder.tabClosed(7);

  check('a tab open at Start is navigate how existing only when its page is on the sites', () =>
    assert.deepEqual(events.filter((e) => e.kind === 'navigate').map((e) => [e.tab, e.how]), [[7, 'existing']]));
  check('tab events are recorded for tabs on the sites, and for tabs their pages open, without another site\'s URL', () =>
    assert.deepEqual(
      events.filter((e) => e.kind === 'tab').map((e) => [e.what, e.tab, e.url ?? null]),
      [
        ['opened', 10, null],
        ['opened', 11, 'https://blog.example.com/share'],
        ['activated', 7, 'https://blog.example.com/admin'],
        ['activated', 9, 'https://blog.example.com/new'],
        ['closed', 7, 'https://blog.example.com/admin'],
      ],
    ));
}

{
  // Every site, as a capture of an earlier version recorded, and the
  // default: what the tests above check.
  const { recorder, events, env } = makeRecorder({ pages: 'all' });
  env.tabs.set(8, { url: 'https://shop.example.org/', title: 'Shop' });
  recorder.track(8);
  await recorder.existing(8);
  check('with all sites, every site is recorded', () => assert.deepEqual(events.map((e) => [e.kind, e.url]), [['navigate', 'https://shop.example.org/']]));
}

{
  // No site at all, as when recording started on a new tab page: nothing of
  // any page, and the recording itself still.
  const { recorder, events, env } = makeRecorder({ pages: [] });
  recorder.track(7);
  await recorder.existing(7);
  await navigated(recorder, { url: 'https://blog.example.com/drafts' });
  await contentLoaded(recorder);
  recorder.session({ extension: '1.1.0' });
  await recorder.settled();
  check('with no site, no page activity is recorded, and the session is', () => assert.deepEqual(events.map((e) => e.kind), ['session']));
}

{
  // A capture resumed after a worker restart or an extension reload, with
  // sites chosen: the tabs it takes over are attached again, with the URL
  // chrome.tabs gives, and the debugger has reported nothing of their pages,
  // nor is any navigate how existing recorded for them.
  const { recorder, events } = makeRecorder({ pages: ['blog.example.com'] });
  recorder.track(7, 'https://blog.example.com/admin/posts');
  recorder.track(8, 'https://shop.example.org/cart');
  await recorder.learnFrames(7);
  // A popup the blog opens at about:blank, and a dialog of a frame of another site in it.
  await recorder.tabOpened({ id: 9, openerTabId: 7, url: '' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Card saved', url: 'https://pay.example.test/card', frameId: 'PAY' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true });
  await recorder.tabClosed(8);
  await recorder.tabClosed(7);
  check('tabs taken over after a restart are recorded by the URL they showed when attached: their popups, dialogs and closing', () =>
    assert.deepEqual(
      events.map((e) => [e.kind, e.what ?? e.dialog, e.tab, e.url ?? null]),
      [
        ['tab', 'opened', 9, null],
        ['dialog', 'alert', 7, 'https://pay.example.test/card'],
        ['tab', 'closed', 7, 'https://blog.example.com/admin/posts'],
      ],
    ));

  // A page the debugger reported before the attach was done: the newer URL.
  const later = makeRecorder({ pages: ['blog.example.com'] });
  await navigated(later.recorder, { url: 'https://shop.example.org/' });
  later.recorder.track(7, 'https://blog.example.com/admin/posts');
  await later.recorder.tabClosed(7);
  check('a URL the debugger reported before the attach was done is kept over the one the attach was given', () => assert.deepEqual(later.events, []));
}

// --- the agent's actions -------------------------------------------------------------------
//
// What page/agent.js reports from a frame, as background.js hands it over:
// the frame it came from (Chrome's frame id, 0 for the top frame, and its
// URL) and one item. The recorder makes the event: its envelope, the row
// fields its kind has, and the descriptors in its detail, each checked.

const TOP = { tabId: 7, frameId: 0, url: 'https://blog.example.com/admin/posts' };
const SAVE = {
  role: 'button',
  name: 'Save',
  nameFrom: 'contents',
  tag: 'button',
  type: 'submit',
  testId: 'save-post',
  form: { name: 'Edit post', method: 'POST', action: 'https://blog.example.com/admin/posts/42' },
  context: ['main', 'form "Edit post"'],
  rect: [120, 340, 64, 28],
};
const agentRecorder = (overrides = {}) => {
  const made = makeRecorder({ agents: true, pages: ['blog.example.com'], ...overrides });
  made.recorder.track(7);
  made.recorder.tab(7).url = 'https://blog.example.com/admin/posts';
  made.recorder.tab(7).mainFrame = 'MAIN';
  return made;
};

{
  // A single-page app that loads at a view the exclude filter leaves out
  // (the stand-in excludes /analytics/), as at a sign-in view, and moves on
  // within its document. The top frame's agent said hello at the load and
  // was turned away: the tab is said to have entered, for it to say hello
  // again, when the route comes to a view that is recorded from one that is
  // not, and only then.
  const entered = [];
  const { recorder } = agentRecorder({ onEnter: (tabId) => entered.push(tabId) });
  // chrome.tabs.onUpdated says so first, as it does in Chrome.
  const route = (url) => {
    recorder.tabUpdated(7, url);
    return recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url, navigationType: 'historyApi' });
  };
  await navigated(recorder, { url: 'https://blog.example.com/analytics/sign-in' });
  await route('https://blog.example.com/analytics/sign-in#code');
  const atLoad = entered.length;
  await route('https://blog.example.com/dashboard');
  await route('https://blog.example.com/dashboard/posts');
  await route('https://shop.example.org/');
  await route('https://blog.example.com/analytics/report');
  await route('https://blog.example.com/posts');
  // Another frame's route is not the page's.
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'PAY', url: 'https://blog.example.com/frame', navigationType: 'historyApi' });
  await recorder.drain();
  check('a page that moves within its document from a view not recorded to one that is is said to have entered, once each time', () =>
    assert.deepEqual([atLoad, entered], [0, [7, 7]]));
}

{
  const { recorder } = agentRecorder();
  const may = (topUrl, frameUrl = topUrl, frameOrigin = undefined) => recorder.agentMayArm({ topUrl, frameUrl, frameOrigin });
  check('an agent may arm in a page on the sites, and in any frame of it but the server and excluded ones', () => {
    assert.equal(may('https://blog.example.com/admin'), true);
    assert.equal(may('https://www.blog.example.com/admin'), true);
    assert.equal(may('https://blog.example.com/admin', 'https://pay.example.test/card'), true);
    assert.equal(may('https://blog.example.com/admin', 'about:blank', 'https://blog.example.com'), true);
    assert.equal(may('https://blog.example.com/admin', 'about:srcdoc'), true);
    assert.equal(may('https://shop.example.org/'), false);
    assert.equal(may('https://blog.example.com/analytics/x'), false);
    assert.equal(may('https://blog.example.com/admin', 'https://blog.example.com/analytics/frame'), false);
    assert.equal(may('https://blog.example.com/admin', `${SERVER}/captures`), false);
    // A frame of the server that shows about:blank is the server's all the same.
    assert.equal(may('https://blog.example.com/admin', 'about:blank', SERVER), false);
    assert.equal(may(`${SERVER}/captures`), false);
    assert.equal(may('about:blank'), false);
    assert.equal(may(undefined), false);
  });
  {
    // Frames that are not of the web show what the frame that made them wrote.
    const { recorder: shop, events } = agentRecorder({ excluded: (url) => typeof url === 'string' && url.includes('pay.example.test') });
    const inFrame = (frameUrl, frameOrigin, parentOrigin) => shop.agentMayArm({ topUrl: 'https://blog.example.com/admin', frameUrl, frameOrigin, parentOrigin });
    check("an about:blank, srcdoc, data: or blob: frame made by an excluded frame is excluded, by its origin or, opaque, by its parent's", () => {
      assert.equal(inFrame('about:srcdoc', 'https://pay.example.test'), false);
      assert.equal(inFrame('about:blank', 'https://pay.example.test', 'https://pay.example.test'), false);
      assert.equal(inFrame('data:text/html,<button>Pay</button>', 'null', 'https://pay.example.test'), false);
      assert.equal(inFrame('blob:https://pay.example.test/0f3c', 'https://pay.example.test'), false);
      assert.equal(inFrame('about:srcdoc', 'https://blog.example.com', 'https://blog.example.com'), true);
      assert.equal(inFrame('data:text/html,<p>x</p>', 'null', 'https://blog.example.com'), true);
      assert.equal(inFrame('data:text/html,<p>x</p>', 'null'), true);
      // One of the web is taken by its URL, whatever its parent.
      assert.equal(inFrame('https://maps.example.org/embed', 'https://maps.example.org', 'https://pay.example.test'), true);
    });
    shop.agentAction({ tabId: 7, frameId: 9, url: 'about:srcdoc', origin: 'https://pay.example.test' }, { kind: 'click', at: 1, url: 'about:srcdoc', target: SAVE });
    shop.agentAction({ tabId: 7, frameId: 10, url: 'data:text/html,x', origin: 'null', parent: 'https://pay.example.test' }, { kind: 'click', at: 1, target: SAVE });
    check('nor is an action of such a frame recorded, whenever it arrives', () => assert.deepEqual(events, []));
  }
  const { recorder: off } = makeRecorder({ agents: false });
  check('with no page stream that needs the agent, none arms', () => assert.equal(off.agentMayArm({ topUrl: 'https://blog.example.com/', frameUrl: 'https://blog.example.com/' }), false));
}

{
  const { recorder, events, env } = agentRecorder();
  const at = env.clock - 250.5;
  recorder.agentAction(TOP, { kind: 'click', at, button: 0, count: 1, x: 140.4, y: 352.6, target: SAVE });
  const [click] = events;
  check('a click is an event at the pointerdown, with the row fields of its kind and the target in its detail', () =>
    assert.deepEqual(click, {
      id: 'k3f9qa.1',
      kind: 'click',
      t: at,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: 'https://blog.example.com/admin/posts',
      page: 'page_a1b2c3d4_1',
      button: 0,
      count: 1,
      x: 140,
      y: 353,
      role: 'button',
      name: 'Save',
      detail: { target: SAVE },
    }));
  check('an event of an agent is within the sizes the protocol allows', () => {
    assert.ok(bytes(rowOf(click)) <= EVENT_ROW_MAX_BYTES);
    assert.ok(bytes(click) <= EVENT_MAX_BYTES);
  });

  // After a route change the top frame's URL is the one the tab shows now.
  recorder.tab(7).url = 'https://blog.example.com/admin/posts?page=2#list';
  recorder.agentAction(TOP, { kind: 'click', at, button: 2, x: 1, y: 2, target: { role: 'link', name: 'Next', tag: 'a', field: 'next' } });
  check("a click names the URL the tab shows, masked, and a right click's button", () => {
    const right = events.at(-1);
    assert.equal(right.url, 'https://blog.example.com/admin/posts?page=2#list');
    assert.deepEqual([right.button, right.count, right.field, right.role, right.name], [2, undefined, 'next', 'link', 'Next']);
  });
  recorder.tab(7).url = 'https://blog.example.com/admin/posts';

  // A click from the keyboard: no pointer, count 0, no position.
  recorder.agentAction(TOP, { kind: 'click', at, button: 0, count: 0, target: SAVE });
  check('a click made from the keyboard has count 0 and no position', () => {
    const e = events.at(-1);
    assert.deepEqual([e.count, 'x' in e, 'y' in e], [0, false, false]);
  });

  recorder.agentAction(TOP, {
    kind: 'submit',
    at,
    method: 'POST',
    action: '/admin/posts/42?password=%5Bmasked%3Apassword%5D',
    override: 'PATCH',
    target: { role: 'form', name: 'Edit post', tag: 'form', form: SAVE.form },
    submitter: SAVE,
  });
  check('a submit names the form, its method, its action and the method it asks for, with the form and the submitter', () => {
    const e = events.at(-1);
    assert.deepEqual(rowOf(e), {
      id: e.id,
      kind: 'submit',
      t: at,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: 'https://blog.example.com/admin/posts',
      page: 'page_a1b2c3d4_1',
      name: 'Edit post',
      method: 'POST',
      action: '/admin/posts/42?password=%5Bmasked%3Apassword%5D',
      override: 'PATCH',
    });
    assert.deepEqual(e.detail, { target: { role: 'form', name: 'Edit post', tag: 'form', form: SAVE.form }, submitter: SAVE });
  });

  for (const [key, mods] of [['Enter', []], ['Tab', ['shift']], ['s', ['ctrl']], ['K', ['meta', 'shift']], ['F5', []], ['ArrowDown', ['alt']]]) {
    recorder.agentAction(TOP, { kind: 'key', at, key, mods, target: { role: 'textbox', name: 'Title', tag: 'input', field: 'post[title]' } });
  }
  // Never a printable key on its own, a modifier, or a name of the page's making.
  for (const [key, mods] of [['a', []], ['a', ['shift']], ['Control', ['ctrl']], ['Backspace', []], ['x'.repeat(40), ['ctrl']], [42, []]]) {
    recorder.agentAction(TOP, { kind: 'key', at, key, mods, target: { role: 'textbox' } });
  }
  check('keys are the named ones and chords, with their modifiers in a fixed order; nothing a person types', () =>
    assert.deepEqual(
      events.filter((e) => e.kind === 'key').map((e) => [e.key, e.mods ?? [], e.role, e.name, e.detail.target.field]),
      [
        ['Enter', [], 'textbox', 'Title', 'post[title]'],
        ['Tab', ['shift'], 'textbox', 'Title', 'post[title]'],
        ['s', ['ctrl'], 'textbox', 'Title', 'post[title]'],
        ['K', ['shift', 'meta'], 'textbox', 'Title', 'post[title]'],
        ['F5', [], 'textbox', 'Title', 'post[title]'],
        ['ArrowDown', ['alt'], 'textbox', 'Title', 'post[title]'],
      ],
    ));

  recorder.agentAction(TOP, { kind: 'scroll', at, x: 0, y: 1200.7, maxY: 4000, target: { role: 'document' } });
  recorder.agentAction(TOP, { kind: 'scroll', at, x: -5, y: 'far', maxY: 10, target: { role: 'list', name: 'Posts' } });
  check('a scroll gives the position it came to and how far it can go, rounded; nothing that is no position', () =>
    assert.deepEqual(
      events.filter((e) => e.kind === 'scroll').map((e) => [e.x, e.y, e.maxY, e.role, e.name]),
      [
        [0, 1201, 4000, 'document', undefined],
        [undefined, undefined, 10, 'list', 'Posts'],
      ],
    ));

  const before = events.length;
  recorder.agentAction(TOP, { kind: 'click', at, target: { ignored: true, name: 'Account 1234', role: 'button' } });
  check('an ignored target is {ignored: true}, with nothing of it in the row', () => {
    const e = events.at(-1);
    assert.equal(events.length, before + 1);
    assert.deepEqual(e.detail, { target: { ignored: true } });
    assert.deepEqual(['role' in e, 'name' in e, 'field' in e], [false, false, false]);
  });

  // What an agent sends is checked, not taken as it is.
  recorder.agentAction(TOP, {
    kind: 'click',
    at: Number.NaN,
    button: 9,
    count: 'two',
    x: Infinity,
    target: {
      role: 'button<script>',
      name: 'n'.repeat(500),
      nameFrom: 'whatever',
      tag: 'button',
      state: ['checked', 'hacked', 'checked'],
      rect: [1, 2, 'x', 4],
      shadow: 'ajar',
      form: { name: 'f', method: 'PUT', action: 'a'.repeat(900), extra: 1 },
      context: ['main', 42, 'c'.repeat(300), 'd', 'e', 'f'],
      __proto__: { injected: true },
      onclick: 'alert(1)',
    },
  });
  const odd = events.at(-1);
  check("an agent's fields are checked: unknown ones dropped, strings clipped, enums kept to what they name", () => {
    assert.equal(odd.t, env.clock);
    assert.deepEqual(['button' in odd, 'count' in odd, 'x' in odd], [false, false, false]);
    const target = odd.detail.target;
    assert.deepEqual(Object.keys(target).sort(), ['context', 'form', 'name', 'state', 'tag']);
    assert.equal(target.name.length, 160);
    assert.deepEqual(target.state, ['checked']);
    assert.deepEqual(Object.keys(target.form).sort(), ['action', 'name']);
    assert.equal(target.context.length, 4);
    assert.ok(target.context.every((c) => typeof c === 'string' && c.length <= 120));
    assert.ok(bytes(target) <= DESCRIPTOR_MAX_BYTES);
    assert.equal(odd.role, undefined);
  });
  const many = { ...SAVE, context: Array.from({ length: 4 }, () => 'x'.repeat(120)), label: 'l'.repeat(160), placeholder: 'p'.repeat(160), id: 'i'.repeat(160), testId: 't'.repeat(160), field: 'f'.repeat(160), autocomplete: 'a'.repeat(100), name: 'n'.repeat(160) };
  recorder.agentAction(TOP, { kind: 'click', at, target: many });
  check('a descriptor larger than 1.5 KB gives up its least telling parts', () => {
    const target = events.at(-1).detail.target;
    assert.ok(bytes(target) <= DESCRIPTOR_MAX_BYTES, String(bytes(target)));
    assert.equal(target.role, 'button');
    assert.ok(target.name.length > 0);
  });

  const count = events.length;
  for (const item of [null, 'click', { kind: 'navigate', at }, { kind: 'click', at, target: 'button' }, { kind: 'submit', at, method: 'POST' }]) recorder.agentAction(TOP, item);
  check('an item of no kind an agent records, or with no target, is not recorded', () => assert.equal(events.length, count));
}

{
  // Frames: Chrome's frame ids are not the debugger's, so a frame's is found
  // by its URL among the frames the debugger reported in that tab.
  const { recorder, events } = agentRecorder();
  const frame = (id, url, parentId = 'MAIN') => recorder.handleEvent(TAB, 'Page.frameNavigated', { frame: { id, parentId, loaderId: `L${id}`, url }, type: 'Navigation' });
  await frame('PAY', 'https://pay.example.test/card');
  await frame('AD1', 'https://ads.example.net/slot');
  await frame('AD2', 'https://ads.example.net/slot');
  // An out-of-process frame reports itself on a session of its own.
  await recorder.handleEvent({ tabId: 7, sessionId: 'S-oop' }, 'Page.frameNavigated', { frame: { id: 'OOP', parentId: 'MAIN', loaderId: 'LO', url: 'https://maps.example.org/embed' }, type: 'Navigation' });
  const click = (url) => recorder.agentAction({ tabId: 7, frameId: 31, url }, { kind: 'click', at: 1, target: { role: 'button', name: 'Pay' } });
  click('https://pay.example.test/card#cvc');
  click('https://ads.example.net/slot');
  click('https://unknown.example.com/');
  click('https://maps.example.org/embed');
  await recorder.handleEvent(TAB, 'Page.frameDetached', { frameId: 'PAY', reason: 'remove' });
  click('https://pay.example.test/card');
  check('a frame is named when exactly one frame of the tab shows its URL, and is not the top', () =>
    assert.deepEqual(events.map((e) => [e.frame, e.top, e.url]), [
      ['PAY', undefined, 'https://pay.example.test/card#cvc'],
      [undefined, undefined, 'https://ads.example.net/slot'],
      [undefined, undefined, 'https://unknown.example.com/'],
      ['OOP', undefined, 'https://maps.example.org/embed'],
      [undefined, undefined, 'https://pay.example.test/card'],
    ]));
  // A new document in the top frame takes its frames with it.
  await navigated(recorder, { url: 'https://blog.example.com/next', loaderId: 'N2' });
  click('https://maps.example.org/embed');
  check("a top-level navigation forgets the old document's frames", () => assert.equal(events.at(-1).frame, undefined));
}

{
  // A tab open at Start, whose frames loaded before the debugger was
  // attached: the frame tree names them, the out-of-process ones among
  // them as the targets Chrome attaches.
  const { recorder, events, env, sent } = makeRecorder({ agents: true, pages: ['blog.example.com'] });
  env.frameTree = {
    frameTree: {
      frame: { id: 'MAIN', url: 'https://blog.example.com/admin' },
      childFrames: [
        { frame: { id: 'PAY', parentId: 'MAIN', url: 'https://pay.example.test/card' }, childFrames: [{ frame: { id: 'INNER', parentId: 'PAY', url: 'https://pay.example.test/inner' } }] },
      ],
    },
  };
  recorder.track(7);
  recorder.tab(7).url = 'https://blog.example.com/admin';
  await recorder.learnFrames(7);
  await recorder.handleEvent(TAB, 'Target.attachedToTarget', { sessionId: 'S-map', targetInfo: { targetId: 'MAP', type: 'iframe', url: 'https://maps.example.org/embed#z' }, waitingForDebugger: false });
  const click = (frameId, url) => recorder.agentAction({ tabId: 7, frameId, url }, { kind: 'click', at: env.clock, target: { role: 'button' } });
  click(0, 'https://blog.example.com/admin');
  click(3, 'https://pay.example.test/card');
  click(4, 'https://pay.example.test/inner');
  click(5, 'https://maps.example.org/embed');
  await recorder.handleEvent(TAB, 'Target.targetInfoChanged', { targetInfo: { targetId: 'MAP', type: 'iframe', url: 'https://maps.example.org/route' } });
  click(5, 'https://maps.example.org/route');
  await recorder.handleEvent(TAB, 'Target.detachedFromTarget', { sessionId: 'S-map', targetId: 'MAP' });
  click(5, 'https://maps.example.org/route');
  check('the frames of a page loaded before the attach are learnt from its frame tree and its targets', () =>
    assert.deepEqual(events.map((e) => e.frame), ['MAIN', 'PAY', 'INNER', 'MAP', 'MAP', undefined]));
  check('the frame tree is asked for once, with a time limit', () => assert.equal(sent.filter((c) => c.method === 'Page.getFrameTree').length, 1));

  // An out-of-process frame attached before it loaded, with no URL, whose
  // document request its parent's session reports, and that Chrome
  // redirects.
  await recorder.handleEvent(TAB, 'Target.attachedToTarget', { sessionId: 'S-late', targetInfo: { targetId: 'LATE', type: 'iframe', url: '' }, waitingForDebugger: false });
  await recorder.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'LATE', loaderId: 'LATE', frameId: 'LATE', type: 'Document', request: { url: 'https://login.example.net/start' } });
  await recorder.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'LATE', loaderId: 'LATE', frameId: 'LATE', type: 'Document', request: { url: 'https://login.example.net/form?x=1' }, redirectResponse: { status: 302 } });
  // The top frame's own next document is no subframe.
  await recorder.handleEvent(TAB, 'Network.requestWillBeSent', { requestId: 'TOP2', loaderId: 'TOP2', frameId: 'MAIN', type: 'Document', request: { url: 'https://blog.example.com/next' } });
  click(6, 'https://login.example.net/form?x=1');
  click(7, 'https://blog.example.com/next');
  check("a frame's document request names the URL it loads, its last hop's", () => assert.deepEqual(events.slice(-2).map((e) => e.frame), ['LATE', undefined]));
}

{
  // Recorded only while the tab's page is on the sites and not excluded,
  // whenever the agent's message arrives.
  const { recorder, events } = agentRecorder();
  recorder.tab(7).url = 'https://shop.example.org/cart';
  recorder.agentAction(TOP, { kind: 'click', at: 1, target: SAVE });
  recorder.tab(7).url = 'https://blog.example.com/analytics/view';
  recorder.agentAction(TOP, { kind: 'click', at: 1, target: SAVE });
  recorder.tab(7).url = 'https://blog.example.com/admin';
  recorder.agentAction({ ...TOP, frameId: 4, url: `${SERVER}/captures` }, { kind: 'click', at: 1, target: SAVE });
  recorder.agentAction({ ...TOP, frameId: 4, url: 'https://blog.example.com/analytics/frame' }, { kind: 'click', at: 1, target: SAVE });
  recorder.agentAction({ tabId: 8, frameId: 0, url: 'https://blog.example.com/' }, { kind: 'click', at: 1, target: SAVE });
  check('nothing is recorded from a page that left the sites, an excluded view or frame, the server, or a tab not recorded', () => assert.deepEqual(events, []));
  await recorder.drain();
  recorder.agentAction(TOP, { kind: 'click', at: 1, target: SAVE });
  check('nor after Stop', () => assert.deepEqual(events, []));
}

// --- the view origin -------------------------------------------------------------------
{
  // Where the server serves its snapshot viewer from, when it names another
  // origin: the capture's own check, as the recorder is given it, covers it
  // as it covers the server's origin (design 4.2).
  const VIEW = 'https://view.example.test';
  const capture = new Capture({ config: { ...DEFAULTS, serverBase: SERVER }, matches: () => true, excluded: () => false, send: async () => ({}), onEntry: () => {} });
  capture.addServerOrigin(VIEW);
  const onServer = (url) => capture.onServer(url);
  {
    const { recorder, events, env } = makeRecorder({ onServer });
    await navigated(recorder, { url: `${VIEW}/view/token/s/abc` });
    await contentLoaded(recorder);
    await sleep(80);
    await recorder.settled();
    env.tabs.set(11, { url: `${VIEW}/view/token/s/abc`, title: 'a snapshot' });
    await recorder.existing(11);
    check('no navigate for the view origin, in a tab or a tab open at Start', () => assert.deepEqual(events, []));
    recorder.track(7);
    await recorder.tabOpened({ id: 21, openerTabId: 7, pendingUrl: `${VIEW}/view/token/s/abc` }, { recorded: false });
    check('a tab opened there is reported as one not recorded, with no word of where it went', () =>
      assert.deepEqual(events.map(rowOf), [{ id: events[0].id, kind: 'tab', t: env.clock, tab: 21, what: 'opened', opener: 7 }]));
    env.tabs.clear();
  }
  {
    const { recorder, events } = agentRecorder({ onServer });
    const may = (topUrl, frameUrl = topUrl, frameOrigin = undefined) => recorder.agentMayArm({ topUrl, frameUrl, frameOrigin });
    recorder.agentAction({ ...TOP, frameId: 4, url: `${VIEW}/view/token/s/abc` }, { kind: 'click', at: 1, target: SAVE });
    check('no agent arms on the view origin, in a tab or a frame, and nothing it sends is recorded', () => {
      assert.equal(may(`${VIEW}/view/token/s/abc`), false);
      assert.equal(may('https://blog.example.com/admin', `${VIEW}/view/token/s/abc`), false);
      assert.equal(may('https://blog.example.com/admin', 'about:blank', VIEW), false);
      assert.equal(may('https://blog.example.com/admin', 'https://pay.example.test/card'), true);
      assert.deepEqual(events, []);
    });
    await recorder.drain();
  }
}

{
  // An action carries the URL its document had when it happened: it is
  // checked by that, and recorded with it.
  const { recorder, events } = agentRecorder();
  const embed = { ...TOP, frameId: 4, url: 'https://app.example.test/embed/' };
  // A frame whose route went to an excluded view after its port opened.
  recorder.agentAction(embed, { kind: 'click', at: 1, url: 'https://app.example.test/embed/analytics/card', target: SAVE });
  // A click held on an excluded view of the top frame, sent once the route went back.
  recorder.tab(7).url = 'https://blog.example.com/dashboard';
  recorder.agentAction(TOP, { kind: 'click', at: 1, url: 'https://blog.example.com/analytics/view', target: SAVE });
  check('an action is not recorded from a view or a frame excluded when it happened, wherever the page is now', () => assert.deepEqual(events, []));
  recorder.agentAction(TOP, { kind: 'click', at: 1, url: 'https://blog.example.com/admin/posts/42', target: SAVE });
  recorder.agentAction(embed, { kind: 'click', at: 1, url: 'https://app.example.test/embed/route', target: SAVE });
  recorder.agentAction(TOP, { kind: 'click', at: 1, url: 'not a url', target: SAVE });
  recorder.agentAction(embed, { kind: 'click', at: 1, url: 42, target: SAVE });
  check("and is recorded with that URL, or with the tab's or the frame's when it sent none that parses", () =>
    assert.deepEqual(events.map((e) => e.url), [
      'https://blog.example.com/admin/posts/42',
      'https://app.example.test/embed/route',
      'https://blog.example.com/dashboard',
      'https://app.example.test/embed/',
    ]));
}

{
  // A tab's agents may report 20 actions a second, in bursts of up to 100;
  // what is over is not recorded, and a gap says so, at most once a second.
  const { recorder, events, env } = agentRecorder({ limits: { ...AGENT_LIMITS, gapMs: 20 } });
  for (let i = 0; i < 130; i++) recorder.agentAction(TOP, { kind: 'key', at: env.clock, key: 'Tab', mods: [], target: { role: 'link' } });
  recorder.agentAction(TOP, { kind: 'scroll', at: env.clock, x: 0, y: 1, target: { role: 'document' } });
  await sleep(40);
  env.clock += 1000;
  for (let i = 0; i < 25; i++) recorder.agentAction(TOP, { kind: 'click', at: env.clock, target: SAVE });
  await sleep(40);
  const keys = events.filter((e) => e.kind === 'key').length;
  const clicks = events.filter((e) => e.kind === 'click').length;
  const gaps = events.filter((e) => e.kind === 'gap');
  check('a burst is recorded up to 100, and 20 a second after it', () => assert.deepEqual([keys, clicks], [100, 20]));
  check('what was over is a rate-limit gap per second, with how many and which kinds, in that tab', () =>
    assert.deepEqual(
      gaps.map((g) => [g.reason, g.tab, g.dropped, g.kinds, typeof g.since]),
      [
        ['rate-limit', 7, 31, ['key', 'scroll'], 'number'],
        ['rate-limit', 7, 5, ['click'], 'number'],
      ],
    ));
}

{
  // What the agent itself could not keep while the worker was away.
  const { recorder, events, env } = agentRecorder();
  recorder.agentAction(TOP, { kind: 'gap', reason: 'queue-full', since: env.clock - 5000, dropped: 12, kinds: ['click', 'scroll', 'evil kind!'] });
  recorder.agentAction(TOP, { kind: 'gap', reason: 'worker-restart', dropped: 1 });
  check("an agent's overflow is a queue-full gap, with when it began, how many and which kinds", () =>
    assert.deepEqual(events.map((e) => [e.kind, e.reason, e.tab, e.since, e.dropped, e.kinds]), [['gap', 'queue-full', 7, env.clock - 5000, 12, ['click', 'scroll']]]));
}

{
  const { recorder, events, env } = agentRecorder({ maskUrl: (url) => url, mask: null });
  recorder.tab(7).url = 'https://blog.example.com/login?password=hunter2';
  recorder.agentAction(TOP, { kind: 'click', at: env.clock, target: SAVE });
  const { recorder: masked, events: maskedEvents } = agentRecorder();
  masked.tab(7).url = 'https://blog.example.com/login?password=hunter2';
  masked.agentAction(TOP, { kind: 'click', at: env.clock, target: SAVE });
  check("an action's URL is masked as the capture masks URLs", () => {
    assert.equal(events[0].url, 'https://blog.example.com/login?password=hunter2');
    assert.equal(maskedEvents[0].url, 'https://blog.example.com/login?password=%5Bmasked%3Apassword%5D');
  });
}

{
  // A code typed into a credential field, which only the live-value rule
  // masks, can be in a URL the agent masked by the rules alone: the page a
  // GET form led to, to which a form without an action is sent.
  const live = MASK.liveValues([{ value: '493017', reason: 'one-time-code' }]);
  const { recorder, events, env } = agentRecorder({ maskUrl: (url) => MASK.maskUrl(url, live) });
  const form = { name: 'Again', method: 'GET', action: 'https://blog.example.com/welcome?c=493017' };
  const button = { role: 'button', name: 'Again', tag: 'button', form };
  recorder.agentAction(TOP, { kind: 'click', at: env.clock, button: 0, count: 1, target: button });
  recorder.agentAction(TOP, { kind: 'submit', at: env.clock, method: 'GET', action: '/welcome?c=493017', target: { role: 'form', name: 'Again', tag: 'form', form }, submitter: button });
  check("a form's action and a submit's are masked again as the capture masks URLs, a code typed elsewhere included", () => {
    const [click, submit] = events;
    const masked = 'https://blog.example.com/welcome?c=%5Bmasked%3Aone-time-code%5D';
    assert.equal(click.detail.target.form.action, masked);
    assert.equal(submit.action, '/welcome?c=%5Bmasked%3Aone-time-code%5D');
    assert.deepEqual([submit.detail.target.form.action, submit.detail.submitter.form.action], [masked, masked]);
    assert.equal(JSON.stringify(events).includes('493017'), false);
  });
}

{
  // A value cut inside an emoji holds half of it, a lone surrogate, which a
  // document, a message and a request all write as U+FFFD.
  const { recorder, env } = agentRecorder();
  const typed = 'hunter\ud83d2-pw';
  const sent = typed.toWellFormed();
  recorder.agentLive(TOP, [{ f: 'k2m9ax:3', v: typed, r: 'password', c: true, at: env.clock }]);
  check('a typed value with a lone surrogate is looked for as typed and as sent, in the whole of a string and inside text', () => {
    const live = recorder.liveText();
    assert.deepEqual([live.exact.get(typed), live.exact.get(sent)], ['password', 'password']);
    assert.deepEqual(live.within.map(([value]) => value).sort(), [typed, sent].sort());
  });
}

// --- inputs, files and drags -----------------------------------------------------------------
//
// What a person typed or chose, the files they picked or dropped, and what
// they dragged where, as page/agent.js reports them: the agent masks a
// credential's value itself, and the recorder checks every member again.

const TITLE = { role: 'textbox', name: 'Title', nameFrom: 'label', tag: 'input', field: 'post[title]', rect: [10, 20, 300, 24] };

{
  const { recorder, events, env } = agentRecorder();
  const at = env.clock - 900;
  recorder.agentAction(TOP, { kind: 'input', at, state: 'start', target: TITLE });
  recorder.agentAction(TOP, { kind: 'input', at: at + 400, state: 'commit', value: 'Spring update (revised)', target: TITLE });
  const [start, commit] = events;
  check('an input starts with no value, and is committed with the value typed, its target in the row', () => {
    assert.deepEqual(rowOf(start), { id: start.id, kind: 'input', t: at, tab: 7, frame: 'MAIN', top: true, url: TOP.url, page: 'page_a1b2c3d4_1', state: 'start', role: 'textbox', name: 'Title', field: 'post[title]' });
    assert.deepEqual(start.detail, { target: TITLE });
    assert.deepEqual([commit.state, commit.value, commit.t, 'truncated' in commit], ['commit', 'Spring update (revised)', at + 400, false]);
  });

  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'é'.repeat(1500), target: TITLE });
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'cut by the agent', truncated: true, target: TITLE });
  check('a value is at most 1,000 characters, and says truncated when it was clipped, here or by the agent; the row stays within its size', () => {
    const [long, cut] = events.slice(-2);
    assert.equal(long.truncated, true);
    assert.ok(long.value.length <= 1000 && long.value.length >= 64);
    assert.ok(bytes(rowOf(long)) <= EVENT_ROW_MAX_BYTES, String(bytes(rowOf(long))));
    assert.deepEqual([cut.value, cut.truncated], ['cut by the agent', true]);
  });

  const PASSWORD = { role: 'textbox', name: 'Password', tag: 'input', type: 'password', field: 'password', autocomplete: 'current-password' };
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: { masked: 'password' }, selected: ['x'], optionValue: 'y', target: PASSWORD });
  check("a credential's value is {masked: reason}, with no length and nothing of it beside", () => {
    const e = events.at(-1);
    assert.deepEqual(e.value, { masked: 'password' });
    assert.deepEqual(['selected' in e, 'optionValue' in e, 'truncated' in e], [false, false, false]);
  });

  const CHECKBOX = { role: 'checkbox', name: 'Remember me', tag: 'input', type: 'checkbox', field: 'remember' };
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'on', checked: true, target: CHECKBOX });
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'on', checked: false, target: CHECKBOX });
  const STATUS = { role: 'combobox', name: 'Status', tag: 'select', field: 'post[status]' };
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'published', selected: ['Published', 42, 'x'.repeat(300), ...Array(20).fill('More')], target: STATUS });
  check('a checkbox says checked, absent when not; a select its value and the names of the options chosen', () => {
    const [on, off, select] = events.slice(-3);
    assert.deepEqual([on.value, on.checked, off.value, 'checked' in off], ['on', true, 'on', false]);
    assert.equal(select.value, 'published');
    assert.equal(select.selected.length, 10);
    assert.deepEqual(select.selected.slice(0, 2), ['Published', 'x'.repeat(80)]);
  });

  // Ten options of 80 characters of three bytes each are over 2 KB alone.
  const TAGS = { role: 'listbox', name: '标签'.repeat(80), tag: 'select', field: 'post[tags][]' };
  const tags = Array.from({ length: 10 }, (_, i) => `${i}${'标'.repeat(79)}`);
  recorder.tab(7).url = `https://blog.example.com/admin/posts?q=${'x'.repeat(400)}`;
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'x'.repeat(200), selected: tags, target: TAGS });
  recorder.tab(7).url = 'https://blog.example.com/admin/posts';
  check("a select's chosen options that do not fit its row are left out of it, their names clipped first, with how many more, and the detail has them all", () => {
    const e = events.at(-1);
    assert.ok(bytes(rowOf(e)) <= EVENT_ROW_MAX_BYTES, String(bytes(rowOf(e))));
    assert.ok(e.selected.length >= 1 && e.selected.every((name, i) => name === tags[i].slice(0, 24)));
    assert.equal(e.selected.length + (e.more ?? 0), 10);
    assert.deepEqual(e.detail.selected, tags);
    assert.ok(bytes(e) <= EVENT_MAX_BYTES);
  });

  const COMBO = { role: 'combobox', name: 'Category', tag: 'div', testId: 'category' };
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', via: 'option', value: 'Travel', optionValue: 'cat-7', option: { role: 'option', name: 'Travel', testId: 'opt-7', tag: 'li', rect: [1, 2, 3, 4] }, target: COMBO });
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', via: 'editable', value: 'Body text', target: { role: 'textbox', name: 'Body', tag: 'div' } });
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: '834291', boxes: 6, target: { role: 'textbox', name: 'Digit 1', tag: 'input' } });
  check("a custom listbox's choice is an input via option, with the option's name and value; an editable region's via editable; split boxes say how many", () => {
    const [option, editable, boxes] = events.slice(-3);
    assert.deepEqual([option.via, option.value, option.optionValue, option.role, option.name], ['option', 'Travel', 'cat-7', 'combobox', 'Category']);
    assert.deepEqual(option.detail, { target: COMBO, option: { role: 'option', name: 'Travel', testId: 'opt-7' } });
    assert.deepEqual([editable.via, editable.value], ['editable', 'Body text']);
    assert.deepEqual([boxes.value, boxes.detail.boxes], ['834291', 6]);
  });

  // A choice whose value is masked, by the agent or here, names its option by its role only: an option is named by its text, which is the choice.
  const WORDS = { role: 'combobox', name: 'Memorable word', tag: 'div' };
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', via: 'option', value: { masked: 'credential' }, option: { role: 'option', name: 'Fluffy', testId: 'opt-fluffy' }, target: WORDS });
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', via: 'option', value: '4242 4242 4242 4242', optionValue: 'c1', option: { role: 'option', name: '4242 4242 4242 4242' }, target: COMBO });
  check("a masked choice of a custom listbox names its option by its role only, also one masked here", () => {
    const [agent, worker] = events.slice(-2);
    assert.deepEqual([agent.value, agent.detail.option], [{ masked: 'credential' }, { role: 'option' }]);
    assert.deepEqual([worker.value, worker.detail.option, 'optionValue' in worker], [{ masked: 'card' }, { role: 'option' }, false]);
    assert.equal(JSON.stringify(events.slice(-2)).includes('Fluffy') || JSON.stringify(events.slice(-2)).includes('4242'), false);
  });

  const kept = events.length;
  recorder.agentAction(TOP, { kind: 'input', at, state: 'commit', value: 'IBAN DE89 3704', target: { ignored: true } });
  recorder.agentAction(TOP, { kind: 'input', at, state: 'start', target: { ignored: true } });
  recorder.agentAction(TOP, { kind: 'file', at, via: 'picker', files: [{ name: 'statement.pdf', size: 1 }], target: { ignored: true } });
  check('nothing is recorded of what is typed or picked in an element never described, not even that it was', () => assert.equal(events.length, kept));

  const count = events.length;
  for (const item of [
    { kind: 'input', at, state: 'typing', value: 'x', target: TITLE },
    { kind: 'input', at, state: 'commit', target: TITLE },
    { kind: 'input', at, state: 'commit', value: { masked: 'Not a reason' }, target: TITLE },
    { kind: 'input', at, state: 'commit', value: 42, target: TITLE },
    { kind: 'input', at, state: 'start' },
  ]) {
    recorder.agentAction(TOP, item);
  }
  check('an input of no state it has, a commit with no value, or one without a target, is not recorded', () => assert.equal(events.length, count));
}

{
  // The recorder checks a value the agent did not mask against the card
  // rule and the credentials typed elsewhere, as the network is masked.
  const { recorder, events, env } = agentRecorder();
  recorder.agentLive(TOP, [{ f: 'k2m9ax:3', v: 'Tr0ub4dor&3', r: 'password', c: true, at: env.clock }]);
  recorder.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: '4242 4242 4242 4242', target: TITLE });
  recorder.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: ' Tr0ub4dor&3', target: TITLE });
  recorder.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: 'just a title', target: TITLE });
  // Under a name that says it is an identifier, a number that passes the card rule is not a card.
  recorder.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: '4242424242424242', target: { role: 'textbox', name: 'Order', tag: 'input', field: 'orderId' } });
  const { recorder: off, events: offEvents } = agentRecorder({ mask: null, maskUrl: (u) => u });
  off.agentLive(TOP, [{ f: 'k2m9ax:3', v: 'Tr0ub4dor&3', r: 'password', c: true, at: env.clock }]);
  off.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: '4242 4242 4242 4242', target: TITLE });
  off.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: 'Tr0ub4dor&3', target: TITLE });
  // A card number written in groups in what is recorded of a long text, which the card rule did not see in the whole of it.
  const note = `Please charge 4242 4242 4242 4242 for the order. ${'x'.repeat(4800)}`;
  recorder.agentAction(TOP, { kind: 'input', at: env.clock, state: 'commit', value: note.slice(0, 1000), truncated: true, target: { role: 'textbox', name: 'Note', tag: 'textarea', field: 'note' } });
  check("with Mask credentials on, a value that is or holds a card number, or a credential typed into another field, is masked here too", () => {
    assert.deepEqual(events.map((e) => e.value), [{ masked: 'card' }, { masked: 'password' }, 'just a title', '4242424242424242', { masked: 'card' }]);
    assert.equal('truncated' in events.at(-1), false);
  });
  check('with it off, values are recorded as typed', () => assert.deepEqual(offEvents.map((e) => e.value), ['4242 4242 4242 4242', 'Tr0ub4dor&3']));
}

{
  const { recorder, events, env } = agentRecorder();
  const COVER = { tag: 'input', type: 'file', name: 'Cover image', nameFrom: 'label', field: 'post[cover]' };
  recorder.agentAction(TOP, {
    kind: 'file',
    at: env.clock,
    via: 'picker',
    files: [
      { name: 'cover.jpg', size: 48213.4, type: 'image/jpeg', path: '/Users/ada/cover.jpg' },
      { name: 'C:\\Users\\ada\\notes.txt', size: 12, type: 'text/plain' },
      { name: '../../etc/passwd', size: 5_000_000_000, type: '' },
      { size: 3 },
      'nope',
    ],
    target: COVER,
  });
  const [picked] = events;
  check('a file picked names each file by its name, size and type, never a path, and nothing of its contents', () => {
    assert.deepEqual(rowOf(picked), {
      id: picked.id,
      kind: 'file',
      t: env.clock,
      tab: 7,
      frame: 'MAIN',
      top: true,
      url: TOP.url,
      page: 'page_a1b2c3d4_1',
      via: 'picker',
      files: [
        { name: 'cover.jpg', size: 48213, type: 'image/jpeg' },
        { name: 'notes.txt', size: 12, type: 'text/plain' },
        { name: 'passwd', size: 5_000_000_000 },
      ],
      name: 'Cover image',
      field: 'post[cover]',
    });
    assert.deepEqual(picked.detail, { target: COVER });
  });
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `${'photo-'.repeat(30)}${i}.png`, size: 1000 + i, type: `image/x-${'v'.repeat(80)}` }));
  recorder.agentAction(TOP, { kind: 'file', at: env.clock, via: 'drop', files: many, target: { role: 'region', name: 'Drop zone' } });
  const dropped = events.at(-1);
  check('at most 20 files; a row too large for them keeps those that fit, says how many more, and the detail has them all', () => {
    assert.equal(dropped.via, 'drop');
    assert.ok(bytes(rowOf(dropped)) <= EVENT_ROW_MAX_BYTES, String(bytes(rowOf(dropped))));
    assert.ok(dropped.more > 0);
    assert.equal(dropped.files.length + dropped.more, 20);
    assert.equal(dropped.detail.files.length, 20);
    assert.equal(dropped.detail.files[19].name, many[19].name);
    assert.ok(bytes(dropped) <= EVENT_MAX_BYTES);
  });
  const count = events.length;
  recorder.agentAction(TOP, { kind: 'file', at: env.clock, via: 'picker', files: [], target: COVER });
  recorder.agentAction(TOP, { kind: 'file', at: env.clock, via: 'paste', files: many.slice(0, 1), target: COVER });
  check('no file, or a way of giving one that is not picker or drop, is no event', () => assert.equal(events.length, count));
}

{
  const { recorder, events, env } = agentRecorder();
  const card = { role: 'listitem', name: 'Draft A', testId: 'card-a', tag: 'li', rect: [1, 2, 3, 4], context: ['main'] };
  const column = { role: 'list', name: 'Done', tag: 'ul', field: 'done' };
  recorder.agentAction(TOP, { kind: 'drag', at: env.clock - 300, via: 'html', dx: 12.4, dy: 240.6, from: card, to: column });
  recorder.agentAction(TOP, { kind: 'drag', at: env.clock, via: 'pointer', dx: -80, dy: 0, from: { ignored: true, name: 'secret' }, to: column });
  const [html, pointer] = events;
  check('a drag says how, how far, and what it took where, each described lightly', () => {
    assert.deepEqual(rowOf(html), { id: html.id, kind: 'drag', t: env.clock - 300, tab: 7, frame: 'MAIN', top: true, url: TOP.url, page: 'page_a1b2c3d4_1', via: 'html', dx: 12, dy: 241 });
    assert.deepEqual(html.detail, { from: { role: 'listitem', name: 'Draft A', testId: 'card-a' }, to: { role: 'list', name: 'Done', field: 'done' } });
    assert.deepEqual([pointer.via, pointer.dx, pointer.detail.from], ['pointer', -80, { ignored: true }]);
  });
  const count = events.length;
  recorder.agentAction(TOP, { kind: 'drag', at: env.clock, via: 'mouse', dx: 1, dy: 1, from: card, to: column });
  recorder.agentAction(TOP, { kind: 'drag', at: env.clock, via: 'html', dx: 1, dy: 1, from: card });
  check('a drag of no way it knows, or without both ends, is no event', () => assert.equal(events.length, count));
}

// --- live values ---------------------------------------------------------------------------
//
// What the agent reports of the fields being edited, kept in memory only:
// the latest value of each, and the last one committed. Those of fields
// whose value is a credential are what the capture masks with (see
// capture.js): the latest for 60 seconds, the committed for 30 minutes.

{
  const { recorder, events, env } = agentRecorder();
  const live = (items, source = TOP) => recorder.agentLive(source, items);
  live([
    { f: 'k2m9ax:1', v: 'Spring update', at: env.clock },
    { f: 'k2m9ax:2', v: 'hunter2-typed', r: 'password', at: env.clock },
    { f: 'k2m9ax:3', v: '834291', r: 'one-time-code', c: true, at: env.clock },
    { f: 'k2m9ax:4', v: 'abc', r: 'pin', at: env.clock },
  ]);
  const first = recorder.secrets();
  check('secrets are the values of credential fields, never the others, nor one too short to use', () =>
    assert.deepEqual(first, [
      { value: 'hunter2-typed', reason: 'password' },
      { value: '834291', reason: 'one-time-code' },
    ]));
  check('and the same list while nothing changed, so the capture need not prepare it again', () => assert.equal(recorder.secrets(), first));
  live([{ f: 'k2m9ax:2', v: 'hunter2-typed-more', r: 'password', at: env.clock }]);
  check("only a field's latest value is used, never what it held while being typed", () =>
    assert.deepEqual(recorder.secrets().map((s) => s.value), ['834291', 'hunter2-typed-more']));
  live([{ f: 'k2m9ax:2', v: 'hunter2-final', r: 'password', c: true, at: env.clock }]);
  // Typed into again after its commit: a latest value that is not the committed one.
  live([{ f: 'k2m9ax:2', v: 'hunter2-final-x', r: 'password', at: env.clock }]);
  env.clock += 59_000;
  check('a latest value newer than the commit is used for 60 seconds, beside the commit', () =>
    assert.deepEqual(recorder.secrets().map((s) => s.value), ['834291', 'hunter2-final-x', 'hunter2-final']));
  env.clock += 2_000;
  check('after 60 seconds the latest value is forgotten, the committed one kept', () =>
    assert.deepEqual(recorder.secrets().map((s) => s.value), ['834291', 'hunter2-final']));
  env.clock += 30 * 60_000;
  check('and after 30 minutes that too', () => assert.deepEqual(recorder.secrets(), []));
  // A field that is not a credential at first is one later, as a card number typed in full.
  live([{ f: 'k2m9ax:9', v: '4242', at: env.clock }]);
  live([{ f: 'k2m9ax:9', v: '4242424242424242', r: 'card', at: env.clock }]);
  live([{ f: 'k2m9ax:9', v: '4242424242424241', at: env.clock }]);
  check("once a field's value was a credential, the field stays one", () => assert.deepEqual(recorder.secrets(), [{ value: '4242424242424241', reason: 'card' }]));
  const bad = [
    { f: 'not a field', v: 'x'.repeat(10), r: 'password' },
    { f: 'k2m9ax:10', v: 42, r: 'password' },
    { f: 'k2m9ax:11', v: 'y'.repeat(9000), r: 'password' },
    { f: 'k2m9ax:12', v: 'zzzzzzzz', r: 'Password!' },
    null,
  ];
  live(bad);
  live([{ f: 'k2m9ax:13', v: 'from-another-tab', r: 'password' }], { tabId: 8, frameId: 0, url: 'https://blog.example.com/' });
  live([{ f: 'k2m9ax:14', v: 'from-the-server', r: 'password' }], { ...TOP, frameId: 4, url: `${SERVER}/captures` });
  check('what is not a value, from a tab not recorded or a frame never armed, is not kept; a reason that is none is no reason', () =>
    assert.deepEqual(recorder.secrets().map((s) => s.value), ['4242424242424241']));
  check('live values are never events', () => assert.deepEqual(events, []));
  for (let i = 0; i < 600; i++) live([{ f: `k2m9ax:${100 + i}`, v: `value-${i}`, r: 'password', at: env.clock }]);
  check('at most 500 fields are kept, the latest', () => {
    const values = recorder.secrets().map((s) => s.value);
    assert.equal(values.length, 500);
    assert.equal(values.includes('value-599'), true);
    assert.equal(values.includes('value-0'), false);
  });
  const { recorder: off } = agentRecorder({ mask: null, maskUrl: (u) => u });
  off.agentLive(TOP, [{ f: 'k2m9ax:2', v: 'hunter2-typed', r: 'password', at: env.clock }]);
  check('with Mask credentials off there is nothing to mask with', () => assert.equal(off.secrets(), null));
}

{
  // On the last digit of a one-time code the page sends it, then moves on
  // within its document to a view the exclude filter leaves out (the
  // stand-in excludes /analytics/), whose report comes before the agent's
  // live value. The value only adds masking, and the request went before:
  // it is kept, as are the values typed while the page stays on that view.
  const { recorder } = agentRecorder();
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://blog.example.com/analytics/done', navigationType: 'historyApi' });
  recorder.agentLive(TOP, [{ f: 'k2m9ax:1', v: '831758', r: 'one-time-code', at: 1 }]);
  recorder.agentLive(TOP, [{ f: 'k2m9ax:2', v: 'new-password-typed', r: 'password', at: 1 }]);
  check('a live value is kept whatever view the tab shows when it arrives, one the exclude filter leaves out too', () =>
    assert.deepEqual(recorder.secrets().map((s) => s.value), ['831758', 'new-password-typed']));
}

// --- value links -------------------------------------------------------------------------
//
// What a person committed, handed to value links (links.js) with what the
// agent's live values say of it: its value whole, a credential's in clear,
// when its edit began, and what it held on the way. The links are events of
// the recorder, and hold no value.

{
  let recorder;
  const linker = new ValueLinker({ emit: (fields) => recorder.emit(fields), now: () => made.env.clock });
  const made = agentRecorder({ links: linker });
  ({ recorder } = made);
  const { events, env } = made;
  const T = env.clock;
  const links = () => events.filter((e) => e.kind === 'link').map((l) => `${l.e} ${l.req} ${l.at} ${l.match}${l.masked ? ` masked:${l.masked}` : ''}`);
  const idOf = (match) => events.find(match)?.id;
  const request = (req, t, url, body, type = 'application/json', places = []) =>
    linker.entry({ startedDateTime: new Date(t).toISOString(), request: { method: body == null ? 'GET' : 'POST', url, headers: [], postData: body == null ? undefined : { mimeType: type, text: body } }, _requestId: req, _tabId: 7 }, places);

  // The title: typed from T, its first input reported late, as the agent batches it, then committed.
  recorder.agentLive(TOP, [{ f: 'k2m9ax:1', v: 'Spring', at: T + 150 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T, state: 'start', f: 'k2m9ax:1', target: TITLE });
  env.clock = T + 300;
  request('A1', T - 50, 'https://blog.example.com/api/autosave', '{"title":"Spring"}');
  request('A2', T + 200, 'https://blog.example.com/api/autosave', '{"title":"Spring"}');
  env.clock = T + 900;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:1', v: 'Spring update', c: true, at: T + 900 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 900, state: 'commit', f: 'k2m9ax:1', value: 'Spring update', target: TITLE });
  const title = idOf((e) => e.kind === 'input' && e.state === 'commit');
  env.clock = T + 1500;
  request('P1', T + 1400, 'https://blog.example.com/api/posts/42', '{"post":{"title":"Spring update"}}');
  check("a commit links to the requests that sent its value: one sent while it was typed, at the commit, and one after", () =>
    assert.deepEqual(links(), [`${title} A2 body:$.title typing`, `${title} P1 body:$.post.title exact`]));
  check('a request sent before its edit began is not linked, nor is a live value an event', () => {
    assert.ok(!links().some((l) => l.includes(' A1 ')));
    assert.equal(events.filter((e) => e.kind === 'input').length, 2);
  });

  // A password: masked in its event, linked from its live value.
  const KEY = { role: 'textbox', name: 'Key', tag: 'input', type: 'password', field: 'k2' };
  env.clock = T + 2000;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:2', v: 'Tr0ub4dor&3', r: 'password', c: true, at: T + 2000 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 2000, state: 'commit', f: 'k2m9ax:2', value: { masked: 'password' }, target: KEY });
  const key = idOf((e) => e.kind === 'input' && e.field === 'k2');
  // The click on Sign in reads the form's credentials again, as a password
  // manager may have filled them in: a live value, after the commit, of no edit.
  env.clock = T + 2050;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:2', v: 'Tr0ub4dor&3', r: 'password', at: T + 2050 }]);
  env.clock = T + 2200;
  // With where capture.js masked it.
  request('S1', T + 2100, 'https://blog.example.com/session', JSON.stringify({ user: 'ada', p: 'Tr0ub4dor&3' }), 'application/json', ['body:$.p']);
  check('a masked value is linked from its live value, with masked: <reason>, and its value is in no event', () => {
    assert.ok(links().includes(`${key} S1 body:$.p exact masked:password`), links().join('\n'));
    assert.ok(!JSON.stringify(events).includes('Tr0ub4dor'));
  });

  // A select's choice, a checkbox's state, an option of a custom listbox masked, files, a prompt's answer.
  env.clock = T + 3000;
  const STATUS = { role: 'combobox', name: 'Status', tag: 'select', field: 'post[status]' };
  recorder.agentLive(TOP, [{ f: 'k2m9ax:3', v: 'published', c: true, at: T + 3000 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 3000, state: 'commit', f: 'k2m9ax:3', value: 'published', selected: ['Published'], target: STATUS });
  const status = idOf((e) => e.kind === 'input' && e.field === 'post[status]');
  const FEATURED = { role: 'checkbox', name: 'Featured', tag: 'input', type: 'checkbox', field: 'post[featured]' };
  recorder.agentLive(TOP, [{ f: 'k2m9ax:4', v: 'on', c: true, at: T + 3010 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 3010, state: 'commit', f: 'k2m9ax:4', value: 'on', checked: true, target: FEATURED });
  const featured = idOf((e) => e.kind === 'input' && e.field === 'post[featured]');
  const WORD = { role: 'combobox', name: 'Memorable word' };
  recorder.agentLive(TOP, [
    { f: 'k2m9ax:5', v: 'rose', r: 'credential', c: true, at: T + 3020 },
    { f: 'k2m9ax:6', v: 'w-rose-17', r: 'credential', c: true, at: T + 3020 },
  ]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 3020, state: 'commit', f: 'k2m9ax:5', fv: 'k2m9ax:6', via: 'option', value: { masked: 'credential' }, target: WORD, option: { role: 'option' } });
  const word = idOf((e) => e.kind === 'input' && e.via === 'option');
  recorder.agentAction(TOP, { kind: 'file', at: T + 3030, via: 'picker', files: [{ name: 'cover.jpg', size: 2048, type: 'image/jpeg' }], target: { role: 'button', name: 'Cover image', tag: 'input', type: 'file', field: 'post[cover]' } });
  const cover = idOf((e) => e.kind === 'file');
  env.clock = T + 3500;
  request('P2', T + 3100, 'https://blog.example.com/api/posts/42', JSON.stringify({ status: 'Published', featured: true, word: 'w-rose-17' }), 'application/json', ['body:$.word']);
  const boundary = 'nc7xq';
  request('U1', T + 3200, 'https://blog.example.com/api/posts/42/cover', `--${boundary}\r\nContent-Disposition: form-data; name="cover"; filename="cover.jpg"\r\nContent-Type: image/jpeg\r\n\r\nJPEG\r\n--${boundary}--\r\n`, `multipart/form-data; boundary=${boundary}`);
  check("a select links by its option's name or value, a checkbox by its state, a masked listbox's option by its value, a file by its name", () => {
    const made = links();
    for (const line of [`${status} P2 body:$.status option`, `${featured} P2 body:$.featured exact`, `${word} P2 body:$.word option masked:credential`, `${cover} U1 part:cover exact`]) {
      assert.ok(made.includes(line), `${line}\n  in\n${made.join('\n')}`);
    }
    assert.ok(!JSON.stringify(events).includes('w-rose-17'));
  });

  await navigated(recorder, { url: 'https://blog.example.com/admin/posts' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url: 'https://blog.example.com/admin/posts', message: 'New tag', type: 'prompt', defaultPrompt: '' });
  env.clock = T + 4000;
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true, userInput: 'gardening' });
  const prompt = idOf((e) => e.kind === 'dialog');
  env.clock = T + 4200;
  request('G1', T + 4100, 'https://blog.example.com/graphql', JSON.stringify({ operationName: 'AddTag', query: 'mutation AddTag($name: String!) { addTag(name: $name) { id } }', variables: { name: 'gardening' } }));
  check("a prompt's answer links as a field's value does: here to a GraphQL mutation's variables", () =>
    assert.ok(links().includes(`${prompt} G1 body:$.variables.name exact`), links().join('\n')));

  const before = links().length;
  recorder.untrack(7);
  request('X1', T + 4300, 'https://blog.example.com/api/posts/42', '{"post":{"title":"Spring update"}}');
  check('a tab no longer recorded has nothing kept for value links', () => assert.equal(links().length, before));
  await recorder.drain();
  check('and after Stop nothing is linked', () => assert.equal(linker.closed, true));
}

{
  // Without the field's id, as from an agent that does not send it, a commit links by the value its event shows.
  let recorder;
  const linker = new ValueLinker({ emit: (fields) => recorder.emit(fields), now: () => made.env.clock });
  const made = agentRecorder({ links: linker });
  ({ recorder } = made);
  recorder.agentAction(TOP, { kind: 'input', at: made.env.clock, state: 'commit', value: 'Spring update', target: TITLE });
  recorder.agentAction(TOP, { kind: 'input', at: made.env.clock, state: 'commit', value: { masked: 'password' }, target: TITLE });
  made.env.clock += 100;
  linker.entry({ startedDateTime: new Date(made.env.clock).toISOString(), request: { method: 'POST', url: 'https://blog.example.com/x', headers: [], postData: { mimeType: 'application/json', text: '{"t":"Spring update"}' } }, _requestId: 'N1', _tabId: 7 });
  check('a commit without its live value links by the value its event shows, and a masked one, which shows none, not at all', () =>
    assert.deepEqual(made.events.filter((e) => e.kind === 'link').map((l) => [l.req, l.at, l.match]), [['N1', 'body:$.t', 'exact']]));
}

{
  // A value typed on a view the exclude filter leaves out only masks, as a
  // live value from it is kept for (the stand-in excludes /analytics/):
  // value links forgot the tab when it moved there, and do not hear of the
  // edit, so what that view sends is not read for a commit to come.
  let recorder;
  const linker = new ValueLinker({ emit: (fields) => recorder.emit(fields), now: () => made.env.clock });
  const made = agentRecorder({ links: linker });
  ({ recorder } = made);
  const T = made.env.clock;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:1', v: 'Spring', at: T }]);
  const heard = linker.tabs.get(7)?.editedAt;
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://blog.example.com/analytics/done', navigationType: 'historyApi' });
  made.env.clock = T + 100;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:2', v: 'new-password-typed', r: 'password', at: T + 100 }]);
  check('value links hear of an edit on a view recorded, and not of one on a view the exclude filter leaves out, whose value still masks', () => {
    assert.equal(heard, T);
    assert.equal(linker.tabs.get(7)?.editedAt ?? -Infinity, -Infinity);
    assert.deepEqual(recorder.secrets().map((s) => s.value), ['new-password-typed']);
  });
}

/**
 * A recorder of tab 7 with value links, on the recorder's clock: its
 * events, `links()` as `<e> <req> <at> <match>` lines, and `request()`,
 * which hands the linker a request as capture.js does.
 */
function linkedRecorder(overrides = {}) {
  let recorder;
  const linker = new ValueLinker({ emit: (fields) => recorder.emit(fields), now: () => made.env.clock });
  const made = agentRecorder({ links: linker, ...overrides });
  ({ recorder } = made);
  const links = () => made.events.filter((e) => e.kind === 'link').map((l) => `${l.e} ${l.req} ${l.at} ${l.match}${l.masked ? ` masked:${l.masked}` : ''}`);
  const request = (req, t, url, body, type = 'application/json', places = []) =>
    linker.entry({ startedDateTime: new Date(t).toISOString(), request: { method: body == null ? 'GET' : 'POST', url, headers: [], postData: body == null ? undefined : { mimeType: type, text: body } }, _requestId: req, _tabId: 7 }, places);
  return { ...made, linker, links, request };
}

{
  // Two checkboxes: "Remember me" left unchecked, "Accept terms" checked. A
  // form sends a checked box's value, `on` unless the page gives another,
  // and nothing for an unchecked one: the unchecked box is compared by its
  // state, never by the value its form would send were it checked.
  const { recorder, events, env, links, request } = linkedRecorder();
  const T = env.clock;
  const box = (field, name) => ({ role: 'checkbox', name, tag: 'input', type: 'checkbox', field });
  recorder.agentLive(TOP, [{ f: 'k2m9ax:7', v: 'on', c: true, at: T }]);
  recorder.agentAction(TOP, { kind: 'input', at: T, state: 'commit', f: 'k2m9ax:7', value: 'on', checked: false, target: box('remember', 'Remember me') });
  recorder.agentLive(TOP, [{ f: 'k2m9ax:8', v: 'on', c: true, at: T + 10 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 10, state: 'commit', f: 'k2m9ax:8', value: 'on', checked: true, target: box('terms', 'Accept terms') });
  const id = (field) => events.find((e) => e.kind === 'input' && e.field === field)?.id;
  env.clock = T + 600;
  request('F1', T + 500, 'https://blog.example.com/session', 'user=ada&terms=on', 'application/x-www-form-urlencoded');
  request('F2', T + 550, 'https://blog.example.com/api/prefs', JSON.stringify({ remember: false, terms: true }));
  check("an unchecked checkbox links by its state only, not by the value its form sends when it is checked", () =>
    assert.deepEqual(links(), [`${id('terms')} F1 form:terms exact`, `${id('remember')} F2 body:$.remember exact`, `${id('terms')} F2 body:$.terms exact`]));
}

{
  // A prompt answered, whose answer the page sends as prompt() returns, 2 ms
  // after the dialog closed; the worker, busy, hears of the close 30 ms after
  // it. The request started after the dialog opened, before which its
  // answer cannot have been sent.
  const { recorder, events, env, links, request } = linkedRecorder();
  const T = env.clock;
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url: 'https://blog.example.com/admin/posts', message: 'New tag', type: 'prompt', defaultPrompt: '' });
  env.clock = T + 4030;
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true, userInput: 'gardening' });
  const prompt = events.find((e) => e.kind === 'dialog')?.id;
  env.clock = T + 4040;
  request('G2', T + 4002, 'https://blog.example.com/api/tags', JSON.stringify({ name: 'gardening' }));
  request('G0', T - 100, 'https://blog.example.com/api/tags', JSON.stringify({ name: 'gardening' }));
  check('a prompt\'s answer links to a request that started after the dialog opened, however late the worker heard of its close', () =>
    assert.deepEqual(links(), [`${prompt} G2 body:$.name exact`]));
}

{
  // A custom combobox typed into, "Can", committed when Enter picks the
  // option "Canada", which has no value of its own: the agent commits what
  // was typed first, with its live value, then the option, with none.
  const { recorder, events, env, links, request } = linkedRecorder();
  const T = env.clock;
  const COUNTRY = { role: 'combobox', name: 'Country', tag: 'input', field: 'country' };
  recorder.agentAction(TOP, { kind: 'input', at: T, state: 'start', f: 'k2m9ax:9', target: COUNTRY });
  recorder.agentLive(TOP, [{ f: 'k2m9ax:9', v: 'Can', at: T + 200 }]);
  env.clock = T + 900;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:9', v: 'Can', c: true, at: T + 900 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 900, state: 'commit', f: 'k2m9ax:9', value: 'Can', target: COUNTRY });
  recorder.agentAction(TOP, { kind: 'input', at: T + 900, state: 'commit', f: 'k2m9ax:9', via: 'option', value: 'Canada', target: COUNTRY, option: { role: 'option', name: 'Canada' } });
  const option = events.find((e) => e.kind === 'input' && e.via === 'option')?.id;
  env.clock = T + 1100;
  request('C1', T + 1000, 'https://blog.example.com/api/profile', JSON.stringify({ country: 'Canada' }));
  check("an option chosen after typing links by its name, not by what was typed before it", () =>
    assert.ok(links().includes(`${option} C1 body:$.country option`), links().join('\n')));
}

{
  // A password committed on the page sites, then the tab goes to another
  // site, where the person signs in with the same password: nothing of the
  // first site's page is kept for the second's requests.
  const { recorder, env, links, linker, request } = linkedRecorder();
  const T = env.clock;
  const PASSWORD = { role: 'textbox', name: 'Password', tag: 'input', type: 'password', field: 'pw' };
  recorder.agentLive(TOP, [{ f: 'k2m9ax:2', v: 'Tr0ub4dor&3x', r: 'password', c: true, at: T }]);
  recorder.agentAction(TOP, { kind: 'input', at: T, state: 'commit', f: 'k2m9ax:2', value: { masked: 'password' }, target: PASSWORD });
  env.clock = T + 1000;
  await navigated(recorder, { url: 'https://forum.example.test/login', loaderId: 'L9' });
  env.clock = T + 3000;
  request('F1', T + 2900, 'https://forum.example.test/session', 'login=pat&secret=Tr0ub4dor%263x', 'application/x-www-form-urlencoded', ['body:secret']);
  check("a tab that leaves the page sites keeps nothing for value links: the value is not linked to another site's request", () => assert.deepEqual(links(), []));
}

{
  // A view the exclude filter leaves out (the stand-in excludes /analytics/), reached within the document.
  const { recorder, env, links, request } = linkedRecorder();
  const T = env.clock;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:1', v: 'Spring update', c: true, at: T }]);
  recorder.agentAction(TOP, { kind: 'input', at: T, state: 'commit', f: 'k2m9ax:1', value: 'Spring update', target: TITLE });
  const url = 'https://blog.example.com/analytics/report';
  recorder.tabUpdated(7, url);
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url, navigationType: 'historyApi' });
  env.clock = T + 2000;
  request('A9', T + 1900, 'https://blog.example.com/api/report', JSON.stringify({ title: 'Spring update' }));
  check('nor one whose route moves to a view the exclude filter leaves out', () => assert.deepEqual(links(), []));
}

{
  // A tab moves within its document to a view the exclude filter leaves
  // out, where a one-time code is typed, which the page sends at once, and
  // then back to a recorded view, where the agent commits the code a second
  // after its last input. The edit began on the view left out: the commit
  // counts from when the tab came back, so what that view sent is not
  // linked, and what the recorded view sends after is.
  const { recorder, events, env, links, request } = linkedRecorder();
  const T = env.clock;
  const CODE = { role: 'textbox', name: 'Code', tag: 'input', field: 'n' };
  const route = (url) => {
    recorder.tabUpdated(7, url);
    return recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url, navigationType: 'historyApi' });
  };
  await route('https://blog.example.com/analytics/verify');
  recorder.agentLive(TOP, [{ f: 'k2m9ax:4', v: '518204', r: 'one-time-code', at: T }]);
  env.clock = T + 400;
  request('V1', T + 350, 'https://blog.example.com/api/verify', JSON.stringify({ n: '518204' }), 'application/json', ['body:$.n']);
  env.clock = T + 500;
  await route('https://blog.example.com/home');
  env.clock = T + 1300;
  recorder.agentLive(TOP, [{ f: 'k2m9ax:4', v: '518204', r: 'one-time-code', c: true, at: T + 1300 }]);
  recorder.agentAction(TOP, { kind: 'input', at: T + 1300, state: 'commit', f: 'k2m9ax:4', value: { masked: 'one-time-code' }, target: CODE });
  const code = events.find((e) => e.kind === 'input')?.id;
  env.clock = T + 1400;
  request('V2', T + 1350, 'https://blog.example.com/api/verify', JSON.stringify({ n: '518204' }), 'application/json', ['body:$.n']);
  check('an edit typed on a view the exclude filter leaves out counts from when the tab came back: what that view sent is not linked', () => {
    assert.ok(code);
    assert.deepEqual(links(), [`${code} V2 body:$.n exact masked:one-time-code`]);
  });
}

{
  // A message committed on a recorded view, which the page sends over a
  // WebSocket and in a request as it moves on, in the same task, to a view
  // the exclude filter leaves out, or to another site, or as its tab is
  // closed. Both wait in the capture for the page agents' sync, which
  // settles after the worker has heard of the move: they are linked all the
  // same, as the page that sent them is the one recorded, and what is sent
  // after the move is not, nor kept, of a tab closed, at all.
  const MESSAGE = { role: 'textbox', name: 'Message', tag: 'input', field: 'message' };
  const moves = {
    'moved on to a view the exclude filter leaves out': (recorder) => {
      const url = 'https://blog.example.com/analytics/sent';
      recorder.tabUpdated(7, url);
      return recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url, navigationType: 'historyApi' });
    },
    'moved on to another site': (recorder) => navigated(recorder, { url: 'https://forum.example.test/', loaderId: 'L9' }),
    // Nothing is sent after this one, but a request stamped when it is handed over.
    'had its tab closed': (recorder) => recorder.tabClosed(7),
  };
  for (const [where, move] of Object.entries(moves)) {
    const syncs = [];
    let answering = false;
    let made;
    const linker = new ValueLinker({ emit: (fields) => made.recorder.emit(fields), now: () => made.env.clock });
    const capture = new Capture({
      config: { ...DEFAULTS },
      matches: () => true,
      onEntry: () => {},
      onPage: () => {},
      send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: 'ok', base64Encoded: false } : {}),
      secrets: () => [],
      synced: () => (answering ? null : new Promise((resolve) => syncs.push(resolve))),
      links: linker,
    });
    made = agentRecorder({ links: linker });
    const { recorder, events, env } = made;
    const T = env.clock;
    recorder.agentLive(TOP, [{ f: 'k2m9ax:3', v: 'Refund order 4417', c: true, at: T }]);
    recorder.agentAction(TOP, { kind: 'input', at: T, state: 'commit', f: 'k2m9ax:3', value: 'Refund order 4417', target: MESSAGE });
    const commit = events.find((e) => e.kind === 'input')?.id;
    const body = JSON.stringify({ text: 'Refund order 4417' });
    const post = (requestId, t) =>
      (async () => {
        await capture.handleEvent(TAB, 'Network.requestWillBeSent', {
          requestId,
          frameId: 'MAIN',
          wallTime: t / 1000,
          timestamp: 9000 + (t - T) / 1000,
          type: 'Fetch',
          initiator: { type: 'script' },
          request: { url: 'https://blog.example.com/api/messages', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: body, hasPostData: true },
        });
        await capture.handleEvent(TAB, 'Network.responseReceived', { requestId, type: 'Fetch', response: { status: 200, statusText: 'OK', mimeType: 'text/plain', headers: {} } });
        return capture.handleEvent(TAB, 'Network.loadingFinished', { requestId, timestamp: 9000.1 + (t - T) / 1000, encodedDataLength: 2 });
      })();
    await capture.handleEvent(TAB, 'Network.webSocketCreated', { requestId: 'WS1', url: 'wss://blog.example.com/socket' });
    await capture.handleEvent(TAB, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'WS1', timestamp: 8999, wallTime: (T - 1000) / 1000, request: { headers: {} } });
    // Enter: the frame and the request, then the move, which the worker hears of first.
    env.clock = T + 10;
    await capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'WS1', timestamp: 9000.005, response: { opcode: 1, payloadData: body } });
    const sent = post('M1', T + 6);
    await move(recorder);
    // What the page sends from there, the same text included.
    env.clock = T + 400;
    await capture.handleEvent(TAB, 'Network.webSocketFrameSent', { requestId: 'WS1', timestamp: 9000.3, response: { opcode: 1, payloadData: body } });
    const after = post('M2', T + 300);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const before = events.filter((e) => e.kind === 'link').length;
    env.clock = T + 1200;
    answering = true;
    for (const resolve of syncs.splice(0)) resolve();
    await Promise.all([sent, after]);
    await capture.handleEvent(TAB, 'Network.webSocketClosed', { requestId: 'WS1', timestamp: 9002 });
    const links = events.filter((e) => e.kind === 'link').map((l) => `${l.e} ${l.req} ${l.at} ${l.match}`);
    check(`what a page sent as it ${where}, handed over once the agents synced, is linked; what it sent after is not`, () => {
      assert.equal(before, 0);
      assert.deepEqual(links.sort(), [`${commit} M1 body:$.text exact`, `${commit} WS1 ws:0:$.text exact`]);
      const tab = linker.tabs.get(7);
      assert.deepEqual([tab.commits.length, tab.items.length], [0, 0]);
      if (where === 'had its tab closed') assert.equal(tab.held.length, 0);
    });
  }
}

{
  // With every site, a tab on a view the exclude filter leaves out, and a
  // frame of another site in it whose prompt is answered: the dialog is not
  // recorded, as the frame's own URL is not excluded, and its answer is no
  // commit, which would have value links read what that view sends.
  const { recorder, events, env, links, linker, request } = linkedRecorder({ pages: 'all' });
  const T = env.clock;
  const url = 'https://blog.example.com/analytics/report';
  recorder.tabUpdated(7, url);
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url, navigationType: 'historyApi' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url: 'https://widgets.example.net/form', frameId: 'W1', message: 'Your name', type: 'prompt', defaultPrompt: '' });
  env.clock = T + 1000;
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true, userInput: 'Ada Lovelace' });
  env.clock = T + 60_000;
  request('X1', T + 59_000, 'https://blog.example.com/api/report', JSON.stringify({ owner: 'Ada Lovelace' }));
  check('with every site, a dialog of a frame in a view the exclude filter leaves out is not recorded, nor linked', () => {
    assert.deepEqual(events.filter((e) => e.kind === 'dialog'), []);
    assert.deepEqual(links(), []);
    assert.equal(linker.tabs.get(7)?.commits.length ?? 0, 0);
  });
}

// --- session, gap and mark --------------------------------------------------------------
{
  const { recorder, events, env } = makeRecorder();
  const policy = { v: 1, preset: 'custom', actions: true, pages: 'all' };
  await recorder.session({ t: 1_789_208_000_000, resumed: false, extension: '1.1.0', chrome: 155, policy });
  await recorder.gap({ reason: 'worker-restart', since: 1_789_207_990_000 });
  env.tabs.set(7, { url: 'https://blog.example.com/admin?otp=123456', title: 'Admin' });
  recorder.track(7);
  await recorder.mark({ tabId: 7, text: '  checkout total looks wrong  ' });
  await recorder.mark({ tabId: 7, text: '' });
  await recorder.mark({ tabId: 7, text: 'y'.repeat(800) });
  check('session carries the boot, the versions and, in its detail, the policy', () => {
    assert.deepEqual(events[0], {
      id: 'k3f9qa.1',
      kind: 'session',
      t: 1_789_208_000_000,
      boot: 'k3f9qa',
      extension: '1.1.0',
      chrome: 155,
      detail: { policy },
    });
  });
  check('gap says why and since when', () =>
    assert.deepEqual(rowOf(events[1]), { id: 'k3f9qa.2', kind: 'gap', t: env.clock, reason: 'worker-restart', since: 1_789_207_990_000 }));
  check('mark carries its note, trimmed and clipped, with the tab, its URL masked, and its page', () => {
    assert.deepEqual(events[2], {
      id: 'k3f9qa.3',
      kind: 'mark',
      t: env.clock,
      tab: 7,
      url: 'https://blog.example.com/admin?otp=%5Bmasked%3Aone-time-code%5D',
      page: 'page_a1b2c3d4_1',
      text: 'checkout total looks wrong',
    });
    assert.equal(events[3].text, undefined);
    assert.equal(events[4].text.length, 500);
  });
  check('ids are the boot and a counter, and every event is counted', () => {
    assert.deepEqual(events.map((e) => e.id), ['k3f9qa.1', 'k3f9qa.2', 'k3f9qa.3', 'k3f9qa.4', 'k3f9qa.5']);
    assert.equal(recorder.stats.events, 5);
  });
}

{
  // Every method the recorder handles is in the set a caller filters by.
  const source = (await import('node:fs')).readFileSync(new URL('../page.js', import.meta.url), 'utf8');
  const handled = [...source.matchAll(/case '([A-Za-z]+\.[A-Za-z]+)':/g)].map((m) => m[1]);
  check('PAGE_EVENTS names every debugger event the recorder handles', () => {
    assert.ok(handled.length >= 10, String(handled.length));
    assert.deepEqual([...PAGE_EVENTS].sort(), [...handled].sort());
  });
}

{
  const boots = new Set(Array.from({ length: 200 }, () => newBoot()));
  check('a boot is 6 base36 characters, new for each worker', () => {
    for (const boot of boots) assert.match(boot, /^[0-9a-z]{6}$/);
    assert.ok(boots.size > 195, `${boots.size} distinct of 200`);
  });
}

{
  // A row is at most 2,048 bytes, whatever the page's URL and title.
  const { recorder, events, env } = makeRecorder();
  const long = `https://blog.example.com/search?q=${'é'.repeat(3000)}`;
  env.tabs.set(7, { url: long, title: 'T'.repeat(3000) });
  await navigated(recorder, { url: long });
  await contentLoaded(recorder);
  await recorder.settled();
  check('a navigate to a very long URL keeps its row within 2,048 bytes', () => {
    assert.equal(EVENT_ROW_MAX_BYTES, 2048);
    assert.ok(bytes(rowOf(events[0])) <= 2048, `${bytes(rowOf(events[0]))} bytes`);
    assert.ok(events[0].url.startsWith('https://blog.example.com/search?q=é'));
  });
}

{
  // Masking off: URLs are recorded as they were.
  const { recorder, events, env } = makeRecorder({ maskUrl: (url) => url, mask: null });
  env.tabs.set(7, { url: 'https://blog.example.com/s?password=hunter22', title: 'S' });
  await recorder.existing(7);
  await recorder.handleEvent(TAB, 'Page.javascriptDialogOpening', { url: 'https://blog.example.com/s', message: 'Password?', type: 'prompt' });
  await recorder.handleEvent(TAB, 'Page.javascriptDialogClosed', { result: true, userInput: 'hunter22' });
  check('with Mask credentials off, URLs and answers are kept as they were', () => {
    assert.equal(events[0].url, 'https://blog.example.com/s?password=hunter22');
    assert.equal(events[1].value, 'hunter22');
  });
}

{
  // Stop while a navigation waits for its title: it is recorded, with it.
  const { recorder, events, env } = makeRecorder({ waits: { load: 60_000, sameDocument: 60_000 } });
  env.tabs.set(7, { url: 'https://blog.example.com/slow', title: 'Slow page' });
  await navigated(recorder, { url: 'https://blog.example.com/slow' });
  await recorder.handleEvent(TAB, 'Page.navigatedWithinDocument', { frameId: 'MAIN', url: 'https://blog.example.com/slow#more', navigationType: 'fragment' });
  const pending = events.length;
  await recorder.drain();
  check('a route change does not end the wait of its document, which is the same', () => assert.equal(pending, 0));
  check('Stop records the navigations still waiting for their titles, at once', () =>
    assert.deepEqual(events.map((e) => [e.how, e.title]), [['load', 'Slow page'], ['same-document', 'Slow page']]));
}

{
  // chrome.tabs.get does not answer: a navigation waiting for its title, a
  // tab open at Start, an activation and Mark are not held up for good, and
  // neither is Stop.
  const never = new Promise(() => {});
  const { recorder, events } = makeRecorder({ tabInfo: () => never, tabReadMs: 30, waits: { load: 60_000, sameDocument: 60_000 } });
  recorder.track(7);
  await navigated(recorder, { url: 'https://blog.example.com/stuck' });
  const opened = recorder.existing(9);
  const activated = recorder.tabActivated(7);
  const marked = recorder.mark({ tabId: 7, text: 'stuck' });
  const stopping = recorder.drain();
  const outcome = await Promise.race([
    Promise.all([opened, activated, marked, stopping]).then(() => 'done'),
    sleep(2000).then(() => 'still waiting'),
  ]);
  check('a tab read that never answers is given up, and Stop finishes', () => assert.equal(outcome, 'done'));
  // The activation names the URL the navigation reported; Mark, which has
  // only the read to go by, none.
  check('what waited on it is recorded without what it would have said', () =>
    assert.deepEqual(events.map((e) => [e.kind, e.how ?? e.what ?? null, e.title ?? null, e.url ?? null]).sort(), [
      ['mark', null, null, null],
      ['navigate', 'load', null, 'https://blog.example.com/stuck'],
      ['tab', 'activated', null, 'https://blog.example.com/stuck'],
    ]));
}

{
  // Two workers, one after the other, record into one capture.
  const first = makeRecorder({ boot: newBoot() });
  const second = makeRecorder({ boot: newBoot() });
  for (const { recorder } of [first, second]) {
    recorder.session({ t: 1 });
    recorder.gap({ reason: 'worker-restart' });
    await recorder.mark({ text: 'here' });
  }
  const ids = [...first.events, ...second.events].map((e) => e.id);
  check('two recorders, as two workers make, never give the same id', () => {
    assert.notEqual(first.recorder.boot, second.recorder.boot);
    assert.equal(new Set(ids).size, 6);
  });
}

// --- with the network capture -------------------------------------------------------
{
  // The capture and the recorder see the same events, as background.js hands
  // them over: the navigate names the document request's id and the page it
  // opened, exactly as the document's entry has them, for readers to join.
  const entries = [];
  const pages = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: (url) => !url.includes('/analytics/'),
    onEntry: (e) => entries.push(e),
    onPage: (p) => pages.push(p),
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: '<p>ok</p>', base64Encoded: false } : {}),
  });
  const events = [];
  const recorder = new PageRecorder({
    boot: 'q7m2xa',
    maskUrl: (url) => capture.maskUrl(url),
    pageRef: (tabId) => capture.pageRef(tabId),
    documentRequest: (source, loaderId) => capture.documentRequest(source, loaderId),
    tabInfo: async () => ({ url: 'https://blog.example.com/welcome', title: 'Welcome' }),
    onEvent: (e) => events.push(e),
    waits: { load: 10_000, sameDocument: 10_000 },
  });
  const both = async (method, params) => {
    await capture.handleEvent(TAB, method, params);
    await recorder.handleEvent(TAB, method, params);
  };
  // A login form: POST /session, redirected to GET /welcome, one request id.
  await both('Page.frameRequestedNavigation', { frameId: 'F1', reason: 'formSubmissionPost', url: 'https://blog.example.com/session' });
  await both('Network.requestWillBeSent', {
    requestId: 'D1', loaderId: 'D1', frameId: 'F1', wallTime: 1_789_208_121.0, timestamp: 100, type: 'Document',
    request: { url: 'https://blog.example.com/session', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, postData: 'user=jane' },
  });
  await both('Network.requestWillBeSent', {
    requestId: 'D1', loaderId: 'D1', frameId: 'F1', wallTime: 1_789_208_121.4, timestamp: 100.4, type: 'Document',
    request: { url: 'https://blog.example.com/welcome', method: 'GET', headers: {} },
    redirectResponse: { status: 302, mimeType: 'text/html', headers: { Location: '/welcome' } },
  });
  await both('Network.responseReceived', { requestId: 'D1', type: 'Document', response: { status: 200, mimeType: 'text/html', headers: {} } });
  await both('Page.frameNavigated', { frame: { id: 'F1', loaderId: 'D1', url: 'https://blog.example.com/welcome' }, type: 'Navigation' });
  const atCommit = capture.documentRequest(TAB, 'D1');
  await both('Network.loadingFinished', { requestId: 'D1', timestamp: 100.6 });
  await both('Page.domContentEventFired', { timestamp: 100.7 });
  // A document the filters leave out has no request to name.
  await both('Network.requestWillBeSent', {
    requestId: 'D2', loaderId: 'D2', frameId: 'F1', wallTime: 1_789_208_125, timestamp: 104, type: 'Document',
    request: { url: 'https://blog.example.com/analytics/', method: 'GET', headers: {} },
  });
  await recorder.drain();
  const welcome = entries.find((e) => e.request.url.endsWith('/welcome'));
  const [navigate] = events;
  check('the navigate names the document request and the page as its entry does, and starts with it', () => {
    assert.equal(navigate.req, welcome._requestId);
    assert.equal(navigate.page, welcome.pageref);
    assert.equal(navigate.page, pages.at(-1).id);
    assert.equal(Math.round(navigate.t), Date.parse(welcome.startedDateTime));
    assert.equal(navigate.cause, 'formSubmissionPost');
  });
  check('documentRequest gives the last hop of a redirected document, and nothing for one left out', () => {
    assert.deepEqual(atCommit, { requestId: 'D1', wallTime: 1_789_208_121.4 });
    assert.equal(capture.documentRequest(TAB, 'D2'), null);
    assert.equal(capture.documentRequest(TAB, undefined), null);
  });
}

{
  // A GET form sends a one-time code in its URL. The page agent sent the
  // value first, over its port, but the debugger reports the navigation
  // before the port delivers it: the HAR page's title, the navigate's URL
  // and the document's entry are masked once `synced` settles, which
  // background.js settles once the tab's agents have handed over every value
  // they sent before it was asked for. Nothing of the page is recorded
  // meanwhile, and its timings wait for it.
  const CODE = '831758';
  const URL_MASKED = 'https://blog.example.com/welcome?c=%5Bmasked%3Aone-time-code%5D';
  let secrets = [];
  const syncs = [];
  const synced = (tabId) => new Promise((resolve) => syncs.push({ tabId, resolve }));
  const entries = [];
  const pages = [];
  const capture = new Capture({
    config: { ...DEFAULTS },
    matches: () => true,
    onEntry: (e) => entries.push(e),
    onPage: (p) => pages.push(p),
    send: async (_target, method) => (method === 'Network.getResponseBody' ? { body: '<p>ok</p>', base64Encoded: false } : {}),
    secrets: () => secrets,
    synced,
  });
  const events = [];
  const recorder = new PageRecorder({
    boot: 'r4c3xa',
    maskUrl: (url) => capture.maskUrl(url),
    mask: MASK,
    pageRef: (tabId) => capture.pageRef(tabId),
    documentRequest: (source, loaderId) => capture.documentRequest(source, loaderId),
    tabInfo: async () => ({ url: `https://blog.example.com/welcome?c=${CODE}`, title: 'Welcome' }),
    onEvent: (e) => events.push(e),
    synced,
    waits: { load: 10_000, sameDocument: 10_000 },
  });
  const both = (method, params) => Promise.all([capture.handleEvent(TAB, method, params), recorder.handleEvent(TAB, method, params)]);
  const url = `https://blog.example.com/welcome?c=${CODE}`;
  await both('Page.frameRequestedNavigation', { frameId: 'F1', reason: 'formSubmissionGet', url });
  await both('Network.requestWillBeSent', { requestId: 'W1', loaderId: 'W1', frameId: 'F1', wallTime: 1_789_208_130, timestamp: 200, type: 'Document', request: { url, method: 'GET', headers: {} } });
  await both('Network.responseReceived', { requestId: 'W1', type: 'Document', response: { status: 200, mimeType: 'text/html', headers: {} } });
  const committed = both('Page.frameNavigated', { frame: { id: 'F1', loaderId: 'W1', url }, type: 'Navigation' });
  const finished = both('Network.loadingFinished', { requestId: 'W1', timestamp: 200.2 });
  await both('Page.domContentEventFired', { timestamp: 200.3 });
  await sleep(5);
  const meanwhile = { pages: pages.length, entries: entries.length, events: events.length, pageRef: capture.pageRef(7) };
  // What the port delivers: the value, then the agent's answer to each sync.
  secrets = [{ value: CODE, reason: 'one-time-code' }];
  for (const sync of syncs.splice(0)) sync.resolve();
  await Promise.all([committed, finished]);
  for (let i = 0; i < 20 && syncs.length + events.length < 1; i++) await sleep(1);
  for (const sync of syncs.splice(0)) sync.resolve();
  await recorder.drain();
  check('a navigation reported before the value its URL carries records nothing of its page until the agents have synced, but files requests under it', () => {
    assert.deepEqual([meanwhile.pages, meanwhile.entries, meanwhile.events], [0, 0, 0]);
    assert.ok(meanwhile.pageRef?.startsWith('page_'), String(meanwhile.pageRef));
  });
  check('then the page title, the navigate and the document entry have the code masked, and the page has its timings', () => {
    assert.ok(pages.length >= 1 && pages.every((p) => p.title === URL_MASKED), JSON.stringify(pages.map((p) => p.title)));
    assert.ok(pages.at(-1).pageTimings.onContentLoad >= 0);
    assert.equal(events.find((e) => e.kind === 'navigate')?.url, URL_MASKED);
    assert.equal(entries[0].request.url, URL_MASKED);
    assert.equal(JSON.stringify({ pages, events, entries }).includes(CODE), false);
  });
}

{
  // A page opens a tab at a URL that carries a one-time code, on its last
  // digit, as a verification step may. Chrome reports the tab on a channel
  // of its own, which can come before the agent's port delivers the value:
  // the tab event is recorded once `synced` settles, which background.js
  // settles once the agents have handed over every value they sent before.
  const CODE = '831758';
  let secrets = [];
  const syncs = [];
  const capture = new Capture({ config: { ...DEFAULTS }, matches: () => true, onEntry: () => {}, onPage: () => {}, send: async () => ({}), secrets: () => secrets });
  const events = [];
  const recorder = new PageRecorder({
    boot: 't4b5xa',
    maskUrl: (url) => capture.maskUrl(url),
    mask: MASK,
    onEvent: (e) => events.push(e),
    synced: () => new Promise((resolve) => syncs.push(resolve)),
  });
  recorder.track(7, 'https://blog.example.com/sign-in');
  const opened = recorder.tabOpened({ id: 12, openerTabId: 7, pendingUrl: `https://blog.example.com/verify?c=${CODE}` }, { recorded: true });
  await sleep(5);
  const meanwhile = events.length;
  const asked = syncs.length;
  secrets = [{ value: CODE, reason: 'one-time-code' }];
  for (const resolve of syncs.splice(0)) resolve();
  await opened;
  check("a tab opened at a URL that carries a value is recorded once the agents have synced, its URL masked by that value", () => {
    assert.deepEqual([meanwhile, asked], [0, 1]);
    assert.deepEqual(
      events.map((e) => [e.kind, e.what, e.tab, e.url]),
      [['tab', 'opened', 12, 'https://blog.example.com/verify?c=%5Bmasked%3Aone-time-code%5D']],
    );
  });
  const quiet = new PageRecorder({ boot: 't4b5xb', maskUrl: (url) => capture.maskUrl(url), mask: MASK, onEvent: (e) => events.push(e), synced: () => new Promise(() => {}) });
  quiet.track(7, 'https://blog.example.com/');
  await quiet.tabOpened({ id: 13, openerTabId: 7, pendingUrl: '' }, { recorded: true });
  check('a tab opened with no URL yet waits for nothing', () => assert.deepEqual(events.at(-1).tab, 13));
}

{
  // What storage is masked by: every state a credential field held in the last minute.
  const { recorder, env } = makeRecorder({ agents: true });
  recorder.track(7, 'https://blog.example.com/admin/posts');
  const source = { tabId: 7, frameId: 0, url: 'https://blog.example.com/admin/posts', origin: 'https://blog.example.com' };
  for (const v of ['h', 'hun', 'hunt', 'hunter', 'hunter2']) recorder.agentLive(source, [{ f: 'ab12cd:1', v, r: 'password', at: env.clock }]);
  recorder.agentLive(source, [{ f: 'ab12cd:2', v: 'not-a-secret', at: env.clock }]);
  const typed = recorder.typedSecrets().map((s) => s.value);
  env.clock += 61_000;
  const later = recorder.typedSecrets().map((s) => s.value);
  const off = new PageRecorder({ boot: 'x1y2z3', onEvent: () => {} });
  check("typedSecrets() gives every state a credential field held in the last minute, of four characters or more, and no other field's", () => {
    assert.deepEqual(typed.sort(), ['hunt', 'hunter', 'hunter2']);
    assert.deepEqual(later, []);
    assert.equal(off.typedSecrets(), null);
  });
}

console.log('page');
console.log(results.join('\n'));
