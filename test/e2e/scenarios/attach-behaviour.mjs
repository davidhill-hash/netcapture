// How an all-tabs capture attaches to tabs.
//
//   node test/e2e/scenarios/attach-behaviour.mjs
//
// One browser, three captures, each started and stopped through the popup.
//
//   Part 1  New tabs opened from a recorded page: window.open (a tab),
//           window.open with popup features, a target=_blank link to another
//           origin (so noopener), window.open('about:blank') navigated by
//           script 300 ms later, and a tab opened by the user (puppeteer: a
//           window at about:blank, then navigated). The opened page fetches
//           JSON at once (its first load) and POSTs 500 ms after its load
//           event. Each tab must be attached, its later traffic recorded once
//           under its own tab id, no attach error shown (also after one is
//           closed before Stop), nothing attached after Stop. Its first load
//           must be recorded too when the tab is created at about:blank and
//           navigated afterwards. A tab opened by window.open() or a link can
//           start loading before the attach completes, which docs/extension.md
//           lists as a limitation; those are reported, not failed.
//   Part 2  Other DevTools clients on a recorded tab, over Chrome's
//           remote-debugging WebSocket as a DevTools window connects: client A
//           before Start, client B after the extension attached (B enables
//           and disables Network, navigates the tab and disconnects). The tab
//           stays recorded and is never detached, and Stop leaves A working.
//   Part 3  Tabs Chrome will not let the extension attach. A second unpacked
//           extension (the attach helper, written into the run directory)
//           serves a web-accessible frame and holds the debugger permission.
//           Before Start: two pages embedding the helper's frame, a page the
//           helper debugs, a file:// page and chrome://version; Chrome's own
//           answer for each comes from an attach made from the netcapture
//           worker before Start. The popup must say "N tabs could not be
//           attached. Hover for Chrome's reason." with Chrome's messages on
//           hover. During the capture, recorded pages gain the helper's frame,
//           and a recorded tab visits chrome://version and comes back.
//
// "Attached after Stop" is checked two ways: by a command probe
// (attachedTabs()), and by making every open page send a request after Stop
// and requiring that no Network event reaches the extension for it. The
// probe alone misses a session whose commands Chrome refuses.
//
// The worker is instrumented from outside: chrome.debugger.attach, detach and
// sendCommand are wrapped to log calls and Chrome's answers, and listeners log
// tabs.onCreated and onUpdated, onDetach, and requestWillBeSent.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const LATE_TRIALS = 4;
/** background.js waits this long before attaching again a tab Chrome detached. */
const REATTACH_DELAY_MS = 500;
const ATTACH_TEXT = (n) => `${n} tab${n > 1 ? 's' : ''} could not be attached. Hover for Chrome's reason.`;

// ---------------------------------------------------------------------------
// Another DevTools client: a WebSocket to /devtools/page/<targetId>
// ---------------------------------------------------------------------------

class CdpClient {
  static async connect(url, name) {
    const ws = new WebSocket(url);
    await h.withTimeout(
      new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error(`${name}: no WebSocket to ${url}`));
      }),
      10_000,
      { message: `${name}: no WebSocket to ${url}` },
    );
    return new CdpClient(ws, name);
  }

  constructor(ws, name) {
    this.ws = ws;
    this.name = name;
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.closed = h.deferred();
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${name}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.events.push({ method: msg.method, params: msg.params });
      }
    };
    ws.onclose = () => {
      for (const { reject } of this.pending.values()) reject(new Error(`${name}: socket closed`));
      this.pending.clear();
      this.closed.resolve();
    };
  }

  send(method, params = {}) {
    const id = ++this.seq;
    const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return h.withTimeout(reply, 10_000, { message: `${this.name}: no reply to ${method}` });
  }

  sawRequest(part) {
    return this.events.some((e) => e.method === 'Network.requestWillBeSent' && e.params?.request?.url?.includes(part));
  }

  async close() {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    this.ws.close();
    await h.withTimeout(this.closed.promise, 5000, { fallback: null });
  }
}

/** The DevTools target id of a page, as Chrome's remote-debugging URLs use it. */
async function targetIdOf(page) {
  const session = await page.createCDPSession();
  try {
    return (await session.send('Target.getTargetInfo')).targetInfo.targetId;
  } finally {
    await session.detach().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Instrumentation and probes in the netcapture worker
// ---------------------------------------------------------------------------

function instrument(ext) {
  return ext.evaluate(() => {
    if (globalThis.__e2eAttach) return 'already';
    const rec = { attaches: [], commands: [], created: [], detached: [], requests: [] };
    globalThis.__e2eAttach = rec;
    const dbg = chrome.debugger;
    const attach = dbg.attach;
    dbg.attach = function (target, version, callback) {
      const row = { at: Date.now(), tabId: target?.tabId ?? null, error: undefined };
      rec.attaches.push(row);
      return attach.call(dbg, target, version, function (...args) {
        row.error = chrome.runtime.lastError?.message ?? null;
        return callback?.apply(this, args);
      });
    };
    const send = dbg.sendCommand;
    dbg.sendCommand = function (target, method, params, callback) {
      if (method === 'Runtime.evaluate') return send.call(dbg, target, method, params, callback);
      const row = { at: Date.now(), tabId: target?.tabId ?? null, sessionId: target?.sessionId ?? null, method, doneAt: null, error: undefined };
      rec.commands.push(row);
      return send.call(dbg, target, method, params, function (...args) {
        row.doneAt = Date.now();
        row.error = chrome.runtime.lastError?.message ?? null;
        return callback?.apply(this, args);
      });
    };
    const detach = dbg.detach;
    dbg.detach = function (target, callback) {
      const row = { at: Date.now(), tabId: target?.tabId ?? null, sessionId: null, method: 'detach', doneAt: null, error: undefined };
      rec.commands.push(row);
      return detach.call(dbg, target, function (...args) {
        row.doneAt = Date.now();
        row.error = chrome.runtime.lastError?.message ?? null;
        return callback?.apply(this, args);
      });
    };
    chrome.tabs.onCreated.addListener((tab) => rec.created.push({ at: Date.now(), tabId: tab.id, url: tab.url, pendingUrl: tab.pendingUrl ?? null }));
    chrome.debugger.onDetach.addListener((source, reason) => rec.detached.push({ at: Date.now(), tabId: source.tabId, reason }));
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (method === 'Network.requestWillBeSent')
        rec.requests.push({ at: Date.now(), tabId: source.tabId, sessionId: source.sessionId ?? null, url: params.request?.url });
    });
    return dbg.attach !== attach && dbg.sendCommand !== send && dbg.detach !== detach ? 'installed' : 'not writable';
  });
}
const resetLog = (ext) => ext.evaluate(() => Object.values(globalThis.__e2eAttach).forEach((list) => (list.length = 0)));
const readLog = (ext) => ext.evaluate(() => JSON.parse(JSON.stringify(globalThis.__e2eAttach)));

/** chrome.debugger.attach from the netcapture worker, detached again at once: Chrome's own answer. */
const probeAttach = (ext, tabId) =>
  ext.evaluate(
    (id) =>
      new Promise((resolve) => {
        chrome.debugger.attach({ tabId: id }, '1.3', () => {
          const message = chrome.runtime.lastError?.message ?? null;
          if (message) return resolve({ attached: false, message });
          chrome.debugger.detach({ tabId: id }, () => {
            void chrome.runtime.lastError;
            resolve({ attached: true, message: null });
          });
        });
      }),
    tabId,
  );

/** 'attached', or Chrome's answer to a no-op command from the netcapture worker. */
const debuggerState = (ext, tabId) =>
  ext.evaluate(
    (id) =>
      new Promise((resolve) =>
        chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', { expression: '0' }, () =>
          resolve(chrome.runtime.lastError?.message ?? 'attached'),
        ),
      ),
    tabId,
  );

/**
 * After Stop: every open web page sends a request, and once the site has
 * served each, the Network events the extension still got for them are
 * returned. Any is a debugger session Stop left behind, whatever a command
 * probe says.
 */
async function eventsAfterStop(ext, site, pages) {
  const since = Date.now();
  for (const page of pages) {
    if (!page || page.isClosed()) continue;
    const url = page.url();
    if (/^https?:/.test(url)) {
      const path = `/api/items.json?token=after-stop-${h.token('x')}`;
      await page.evaluate(
        (p) =>
          fetch(p).then(
            () => true,
            () => false,
          ),
        path,
      );
      await site.waitFor((r) => r.path === path, { what: `the request after Stop from ${url}` });
    } else if (url.startsWith('file:')) {
      await page.reload();
    }
  }
  // requestWillBeSent precedes the request itself, so a session left behind
  // has sent its event by the time the site served the request; this is the
  // time for that event to reach the worker.
  await h.observationWindow(300);
  return (await readLog(ext)).requests.filter((r) => r.at >= since);
}

const entriesFor = (har, part) => har.log.entries.filter((e) => e.request?.url?.includes(part));

// ---------------------------------------------------------------------------
// Part 1: new tabs opened from a recorded page
// ---------------------------------------------------------------------------

async function part1(t, ctx) {
  t.section('part 1');
  const { browser, ext, site, ref } = ctx;
  await resetLog(ext);
  const base = h.token('p1');
  const variants = [
    { name: 'window.open', control: '#open', token: `${base}-a-open`, host: 'blog' },
    { name: 'window.open popup', control: '#popup', token: `${base}-b-popup`, host: 'blog', closeBeforeStop: true },
    { name: 'target=_blank link', control: '#blank', token: `${base}-c-blank`, host: 'app' },
    { name: "window.open('about:blank') then script navigation", control: '#later', token: `${base}-d-later`, host: 'blog' },
  ];
  // The openers exist before Start, so Start attaches them; each is in its
  // own window and stays visible for its click.
  for (const v of variants) {
    v.opener = await h.openPage(browser, site.url(`/opener?token=${v.token.replace(/-[a-z]+$/, '')}`));
    v.openerTabId = await ext.tabIdOf(v.opener);
  }
  // Chrome's answer for a tab at about:blank, which the extension attaches so
  // that it is recorded once it navigates.
  const blank = await h.openPage(browser, null);
  t.note(`Chrome's answer to an attach on an about:blank tab: ${JSON.stringify(await probeAttach(ext, await ext.tabIdOf(blank)))}`);
  await blank.close();

  const { state: started, popup: startedPopup } = await ext.startCapture({ label: 'attach new tabs', project: PROJECT });
  t.check(
    'the capture records every tab, with no attach error at Start',
    started.settings?.scope === 'all-tabs' && !startedPopup.attach && !started.attachErrors?.length,
    `scope ${started.settings?.scope}, attachErrors ${JSON.stringify(started.attachErrors)}`,
  );
  await ext.waitForAttached(variants.map((v) => v.openerTabId));

  const settle = async (v) => {
    await h.pageDone(v.page);
    v.tabId = await ext.tabIdOf(v.page);
    // The POST goes out 500 ms after the load event, after the first load.
    v.laterRecorded = await ext.waitForRecorded(`echo?token=${v.token}`, { server: ref, timeout: 10_000 }).then(
      (r) => r.where,
      (err) => `not recorded (${err.message.slice(0, 100)})`,
    );
    v.attachedDuring = await ext.isAttached(v.tabId);
  };
  for (const v of variants) {
    v.clickedAt = Date.now();
    await v.opener.click(v.control);
    v.page = await (await browser.waitForTarget((x) => x.url().includes(`child?token=${v.token}`), { timeout: 15_000 })).page();
    await settle(v);
  }
  const user = { name: 'a tab opened by the user (about:blank, then navigated)', token: `${base}-e-user`, host: 'blog' };
  user.clickedAt = Date.now();
  user.page = await h.openPage(browser, site.url(`/child?token=${user.token}`));
  await settle(user);
  const all = [...variants, user];
  for (const v of all) {
    t.check(`[${v.name}] the new tab is attached while recording`, v.attachedDuring, `tab ${v.tabId}`);
    t.check(
      `[${v.name}] the new tab's traffic after its first load is recorded`,
      !v.laterRecorded.startsWith('not'),
      `POST 500 ms after load: ${v.laterRecorded}`,
    );
  }

  // A recorded tab closed before Stop: its detach must not read as a refusal.
  const closing = variants.find((v) => v.closeBeforeStop);
  await closing.page.close();
  closing.page = null;
  // A tab Chrome detached is attached again 500 ms later; for a closed tab
  // that must come to nothing, and an error would be listed within this.
  await h.observationWindow(REATTACH_DELAY_MS + 500);
  const afterClose = await ext.status();
  t.check('closing a recorded tab adds no attach error', !afterClose.attachErrors?.length, JSON.stringify(afterClose.attachErrors));
  const popupBefore = await ext.waitForPopup((p) => p.entries >= afterClose.entries, { what: 'the popup caught up' });
  t.check(
    'the popup shows no attach error and no error while recording',
    !popupBefore.attach && !popupBefore.error,
    JSON.stringify({ attach: popupBefore.attach, error: popupBefore.error }),
  );

  const instr = await readLog(ext);
  const stopped = await ext.stopCapture();
  const attachedAfter = await ext.attachedTabs();
  const leaked = await eventsAfterStop(ext, site, [...all.map((v) => v.page), ...variants.map((v) => v.opener)]);
  t.check(
    'after Stop no tab is attached (command probe, and no Network event from any tab)',
    attachedAfter.length === 0 && leaked.length === 0,
    `attachedTabs ${JSON.stringify(attachedAfter)}; events after Stop ${JSON.stringify(leaked.slice(0, 4))}`,
  );
  t.check(
    'Stop: nothing waiting, no error, no attach error',
    stopped.state.pending === 0 && !stopped.state.lastError && stopped.state.uploaded === stopped.state.entries && !stopped.popup.attach,
    `uploaded ${stopped.state.uploaded}/${stopped.state.entries}, lastError ${stopped.state.lastError}`,
  );

  const har = await h.cliGetHar(started.captureId, { url: ref.url, project: PROJECT });
  for (const v of all) {
    const items = entriesFor(har, `items.json?token=${v.token}`);
    const echo = entriesFor(har, `echo?token=${v.token}`);
    const docs = entriesFor(har, `child?token=${v.token}`);
    const tabIds = [...new Set([...items, ...echo, ...docs].map((e) => e._tabId))];
    v.first = { document: docs.length, fetch: items.length };
    t.check(
      `[${v.name}] on the server nothing is duplicated, and everything is under the new tab's id`,
      echo.length === 1 && items.length <= 1 && docs.length <= 1 && tabIds.length === 1 && tabIds[0] === v.tabId,
      `document x${docs.length}, first fetch x${items.length}, later POST x${echo.length}, _tabId ${JSON.stringify(tabIds)} (tab ${v.tabId})`,
    );
    // When the site served the first load, against when the extension's
    // attach and Network.enable landed.
    const served = site.requests.filter((r) => r.at >= v.clickedAt && r.path.includes(`token=${v.token}`));
    const rel = (x) => (x == null ? '-' : `+${x - v.clickedAt}`);
    const attach = instr.attaches.find((a) => a.tabId === v.tabId);
    const enable = instr.commands.find((c) => c.tabId === v.tabId && !c.sessionId && c.method === 'Network.enable' && c.doneAt);
    const created = instr.created.find((c) => c.tabId === v.tabId);
    const servedRows = served.map((r) => `${r.method} ${r.path.split('?')[0]} ${rel(r.at)}`).join(', ');
    v.timeline =
      `created ${rel(created?.at)} (${JSON.stringify(created?.pendingUrl ?? created?.url)}), attach ${rel(attach?.at)}, ` +
      `Network.enable done ${rel(enable?.doneAt)}; served ${servedRows}`;
  }
  const firstLoaded = (v) => v.first.document === 1 && v.first.fetch === 1;
  const describe = (v) => `${v.name}: document ${v.first.document ? 'yes' : 'NO'}, first fetch ${v.first.fetch ? 'yes' : 'NO'} | ${v.timeline} ms`;
  // A tab a page opens by itself, with window.open() or a target=_blank link,
  // can start loading before the extension's attach completes, and Chrome
  // gives an extension no way to hold it: on Linux even a same-origin
  // window.open() tab is created navigating rather than at about:blank.
  // docs/extension.md lists this, so those are reported, not failed. A tab
  // created at about:blank and navigated afterwards is attached first.
  const limited = all.filter((v) => ['#open', '#popup', '#blank'].includes(v.control));
  const firm = all.filter((v) => !limited.includes(v));
  t.check(
    "each new tab created at about:blank and navigated afterwards has its first load recorded",
    firm.every(firstLoaded),
    `\n      ${firm.map(describe).join('\n      ')}`,
  );
  for (const v of limited)
    t.limitation(`[${v.name}] a first load can be missed when the tab starts loading before the attach (docs/extension.md, Limitations)`, !firstLoaded(v), describe(v));
  for (const v of all) await v.page?.close().catch(() => {});
  for (const v of variants) await v.opener.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// Part 2: other DevTools clients on a recorded tab
// ---------------------------------------------------------------------------

async function part2(t, ctx) {
  t.section('part 2');
  const { browser, ext, site, ref, debuggingPort } = ctx;
  await resetLog(ext);
  const base = h.token('p2');
  const page = await h.openPage(browser, site.url(`/child?token=${base}-pre`));
  await h.pageDone(page);
  const tabId = await ext.tabIdOf(page);
  const wsUrl = `ws://127.0.0.1:${debuggingPort}/devtools/page/${await targetIdOf(page)}`;

  // Client A: connected before Start with Network enabled, as a DevTools window left open.
  const clientA = await CdpClient.connect(wsUrl, 'client A');
  ctx.clients.push(clientA);
  await clientA.send('Network.enable');
  await clientA.send('Page.enable');
  const title = await clientA.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
  t.check(
    'client A is connected to the tab before Start',
    title?.result?.value === 'done',
    `Runtime.evaluate -> ${JSON.stringify(title?.result?.value)}`,
  );

  const { state: started, popup: startedPopup } = await ext.startCapture({ label: 'attach other clients', project: PROJECT });
  await ext.waitForAttached([tabId]).catch(() => null);
  t.check(
    'a tab with two other DevTools clients (puppeteer and client A) is attached at Start',
    (await ext.isAttached(tabId)) && !started.attachErrors?.length && !startedPopup.attach,
    `attachErrors ${JSON.stringify(started.attachErrors)}`,
  );

  await page.goto(site.url(`/child?token=${base}-a`));
  await h.pageDone(page);
  const recA = await ext.waitForRecorded(`echo?token=${base}-a`, { server: ref, timeout: 10_000 }).then(
    (r) => r.where,
    () => null,
  );
  t.check(
    'traffic is recorded with client A connected',
    Boolean(recA),
    `${recA ?? 'not recorded'}; client A saw it too: ${clientA.sawRequest(`token=${base}-a`)}`,
  );

  // Client B connects after the extension, toggles Network, navigates the tab and leaves.
  const clientB = await CdpClient.connect(wsUrl, 'client B');
  ctx.clients.push(clientB);
  await clientB.send('Network.enable');
  await clientB.send('Runtime.evaluate', { expression: '1 + 1' });
  await clientB.send('Network.disable');
  await clientB.send('Network.setCacheDisabled', { cacheDisabled: true }).catch(() => {});
  await clientB.send('Page.navigate', { url: site.url(`/child?token=${base}-b`) });
  await page.waitForFunction(
    (x) => location.search.includes(x) && (document.title === 'done' || document.title.startsWith('error')),
    { polling: 50, timeout: 15_000 },
    `${base}-b`,
  );
  const recB = await ext.waitForRecorded(`echo?token=${base}-b`, { server: ref, timeout: 10_000 }).then(
    (r) => r.where,
    () => null,
  );
  const stateB = await ext.status();
  t.check(
    'client B connecting after the extension (Network enabled and disabled, the tab navigated) does not disturb recording',
    Boolean(recB) && (await ext.isAttached(tabId)) && !stateB.attachErrors?.length && !stateB.lastError,
    `recorded ${recB ?? 'no'}, attachErrors ${JSON.stringify(stateB.attachErrors)}, lastError ${stateB.lastError}`,
  );
  await clientB.close();
  await page.goto(site.url(`/child?token=${base}-c`));
  await h.pageDone(page);
  const recC = await ext.waitForRecorded(`echo?token=${base}-c`, { server: ref, timeout: 10_000 }).then(
    (r) => r.where,
    () => null,
  );
  t.check('client B leaving leaves the tab recorded', Boolean(recC) && (await ext.isAttached(tabId)), `recorded ${recC ?? 'no'}`);
  const popup = await ext.waitForPopup((p) => p.recording, { what: 'the popup recording' });
  t.check(
    'the popup shows no attach error and no error',
    !popup.attach && !popup.error,
    JSON.stringify({ attach: popup.attach, error: popup.error }),
  );
  const detaches = (await readLog(ext)).detached.filter((d) => d.tabId === tabId);
  t.check('the other clients never detached the extension from the tab', detaches.length === 0, JSON.stringify(detaches));

  const stopped = await ext.stopCapture();
  const attachedAfter = await ext.attachedTabs();
  const leaked = await eventsAfterStop(ext, site, [page]);
  t.check(
    'after Stop no tab is attached (command probe, and no Network event)',
    attachedAfter.length === 0 && leaked.length === 0,
    `attachedTabs ${JSON.stringify(attachedAfter)}; events ${JSON.stringify(leaked.slice(0, 4))}`,
  );
  const after = await clientA.send('Runtime.evaluate', { expression: 'location.search', returnByValue: true }).then(
    (r) => r?.result?.value,
    (err) => `error: ${err.message}`,
  );
  t.check('Stop leaves client A connected and working', after.startsWith(`?token=${base}-c`), `client A after Stop -> ${JSON.stringify(after)}`);
  await clientA.close();

  const har = await h.cliGetHar(started.captureId, { url: ref.url, project: PROJECT });
  const rows = ['a', 'b', 'c'].map((k) => {
    const token = `${base}-${k}`;
    const all = [
      ...entriesFor(har, `items.json?token=${token}`),
      ...entriesFor(har, `echo?token=${token}`),
      ...entriesFor(har, `child?token=${token}`),
    ];
    return {
      k,
      items: entriesFor(har, `items.json?token=${token}`).length,
      echo: entriesFor(har, `echo?token=${token}`).length,
      docs: entriesFor(har, `child?token=${token}`).length,
      tabIds: [...new Set(all.map((e) => e._tabId))],
    };
  });
  t.check(
    'the server has each navigation once (document, fetch, POST) under the tab',
    rows.every((r) => r.items === 1 && r.echo === 1 && r.docs === 1 && r.tabIds.length === 1 && r.tabIds[0] === tabId),
    JSON.stringify(rows),
  );
  t.check(
    'Stop: nothing waiting, no error',
    stopped.state.pending === 0 && !stopped.state.lastError,
    `uploaded ${stopped.state.uploaded}/${stopped.state.entries}`,
  );
  await page.close();
}

// ---------------------------------------------------------------------------
// Part 3: tabs Chrome will not let the extension attach
// ---------------------------------------------------------------------------

async function writeHelperExtension(dir) {
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'attach helper',
      version: '1.0',
      description: 'Test helper: serves a web-accessible frame and holds the debugger permission.',
      permissions: ['debugger'],
      background: { service_worker: 'sw.js' },
      web_accessible_resources: [{ resources: ['frame.html'], matches: ['<all_urls>'] }],
    }),
  );
  await writeFile(join(dir, 'sw.js'), 'self.attachHelper = true;\n');
  await writeFile(join(dir, 'frame.html'), '<!doctype html><title>helper frame</title><p>helper frame</p>\n');
  return dir;
}

async function part3(t, ctx) {
  t.section('part 3');
  const { browser, ext, site, ref } = ctx;
  await resetLog(ext);
  const base = h.token('p3');

  const helperId = await browser.installExtension(await writeHelperExtension(await h.newDir('attach-helper')));
  const helper = await (
    await browser.waitForTarget((x) => x.type() === 'service_worker' && x.url().startsWith(`chrome-extension://${helperId}/`), { timeout: 15_000 })
  ).worker();

  const tabs = {};
  const open = async (key, url, { done = true } = {}) => {
    const page = await h.openPage(browser, url);
    if (done) await h.pageDone(page);
    tabs[key] = { page, url: page.url(), tabId: await ext.tabIdOf(page) };
  };
  await open('frame1', site.url(`/ext-frame?ext=${helperId}&token=${base}-frame1`));
  await open('frame2', site.url(`/ext-frame?ext=${helperId}&token=${base}-frame2`, 'app'));
  for (const key of ['frame1', 'frame2']) {
    const frames = tabs[key].page.frames().map((f) => f.url());
    t.check(
      `[${key}] the helper's frame loaded in the page`,
      frames.some((u) => u.startsWith(`chrome-extension://${helperId}/frame.html`)),
      JSON.stringify(frames),
    );
  }
  await open('debugged', site.url(`/child?token=${base}-debugged`));
  const helperAttach = await helper.evaluate(
    (id) => new Promise((resolve) => chrome.debugger.attach({ tabId: id }, '1.3', () => resolve(chrome.runtime.lastError?.message ?? 'ok'))),
    tabs.debugged.tabId,
  );
  t.check('[debugged] the helper extension holds the debugger on the tab', helperAttach === 'ok', helperAttach);
  const filePath = join(await h.runDir(), 'file-page.html');
  await writeFile(filePath, '<!doctype html><title>file page</title><p>file page</p>');
  await open('file', pathToFileURL(filePath).href, { done: false });
  await open('chrome', 'chrome://version', { done: false });
  await open('roundtrip', site.url(`/child?token=${base}-rt0`));
  for (let i = 1; i <= LATE_TRIALS; i++) await open(`late${i}`, site.url(`/add-frame?token=${base}-late${i}`));

  // Chrome's own answer for each, before Start.
  const probes = {};
  for (const [key, x] of Object.entries(tabs)) probes[key] = await probeAttach(ext, x.tabId);
  t.log(`attach probes: ${JSON.stringify(probes)}`);
  const refusedKeys = Object.keys(probes).filter((k) => !probes[k].attached && k !== 'chrome');

  const { state: started } = await ext.startCapture({ label: 'attach refusals', project: PROJECT });
  // Start answers once its attach is through, so the refusals are in its state.
  const errors0 = started.attachErrors || [];
  for (const key of refusedKeys) {
    const e = errors0.find((x) => x.tabId === tabs[key].tabId);
    t.check(
      `[${key}] the refusal is listed with Chrome's message`,
      e?.message === probes[key].message,
      `probe ${JSON.stringify(probes[key].message)}; listed ${JSON.stringify(e ?? null)}`,
    );
  }
  for (const key of Object.keys(tabs).filter((k) => !refusedKeys.includes(k))) {
    const attached = await ext.isAttached(tabs[key].tabId);
    const listed = errors0.some((e) => e.tabId === tabs[key].tabId);
    const expectAttached = key !== 'chrome';
    t.check(
      `[${key}] ${expectAttached ? 'attached, no error' : 'skipped silently: chrome:// is never tried'}`,
      expectAttached ? attached && !listed : !attached && !listed,
      `probe ${JSON.stringify(probes[key])}; attached ${attached}; listed ${listed}`,
    );
  }
  if (refusedKeys.length) {
    const popup = await ext.waitForPopup((x) => Boolean(x.attach), { what: 'the attach notice' });
    const lines = (popup.attach?.detail || '').split('\n');
    const expected = refusedKeys.map((k) => `${tabs[k].url}: ${probes[k].message}`);
    t.check(
      `the popup says "${ATTACH_TEXT(refusedKeys.length)}"`,
      popup.attach?.text === ATTACH_TEXT(refusedKeys.length),
      JSON.stringify(popup.attach?.text),
    );
    t.check(
      "the notice lists each refused tab with Chrome's message on hover",
      expected.every((l) => lines.includes(l)) && lines.length === refusedKeys.length,
      `${JSON.stringify(popup.attach?.detail)}; expected ${JSON.stringify(expected)}`,
    );
  } else {
    t.check('an attach refusal could be provoked', false, `no probe was refused: ${JSON.stringify(probes)}`);
  }
  if (!refusedKeys.includes('debugged')) {
    await tabs.debugged.page.goto(site.url(`/child?token=${base}-debugged2`));
    await h.pageDone(tabs.debugged.page);
    const recorded = await ext.waitForRecorded(`items.json?token=${base}-debugged2`, { server: ref, timeout: 10_000 }).then(
      (r) => r.where,
      () => null,
    );
    t.check('a tab another extension debugs is still recorded', Boolean(recorded), recorded ?? 'not recorded');
  }

  // During the capture a recorded page gains the helper's frame. Chrome
  // detaches the extension when that frame commits, and what follows depends
  // on the extension's attach after it, so it is tried several times.
  const trials = [];
  for (let i = 1; i <= LATE_TRIALS; i++) {
    await resetLog(ext);
    const late = tabs[`late${i}`];
    const row = { trial: i, attachedBefore: await ext.isAttached(late.tabId) };
    row.frame = await late.page.evaluate((id) => window.addFrame(id), helperId);
    // Chrome's detach, if it comes, reaches the worker within this; the
    // extension attaches again REATTACH_DELAY_MS after it.
    await h.observationWindow(300);
    const detach = (await readLog(ext)).detached.find((d) => d.tabId === late.tabId);
    if (detach) {
      // Settled once the attach after the detach is refused and listed, or
      // has enabled the Network domain again.
      await h
        .waitFor(
          async () => {
            const lg = await readLog(ext);
            const listed = ((await ext.status()).attachErrors || []).some((e) => e.tabId === late.tabId);
            const enabled = lg.commands.some(
              (c) => c.tabId === late.tabId && !c.sessionId && c.method === 'Network.enable' && c.at > detach.at && c.doneAt,
            );
            return listed || enabled;
          },
          { timeout: 10_000, what: `the attach after trial ${i}'s detach` },
        )
        .catch(() => null);
    }
    const after = `${base}-late${i}-after`;
    await late.page.evaluate((x) => window.fetchToken(x), after);
    const outcome = await h
      .waitFor(
        async () => {
          const listed = ((await ext.status()).attachErrors || []).find((e) => e.tabId === late.tabId)?.message ?? null;
          const recorded = await ext.waitForRecorded(`items.json?token=${after}`, { server: ref, timeout: 200 }).catch(() => null);
          return listed || recorded ? { listed, recorded } : null;
        },
        { timeout: 10_000, what: `trial ${i} recorded or listed` },
      )
      .catch(() => ({ listed: null, recorded: null }));
    row.state = await debuggerState(ext, late.tabId);
    row.listed = outcome.listed;
    row.later = outcome.recorded ? `${outcome.recorded.where}${outcome.recorded.row.bodyUnavailable ? ', body unavailable' : ', with body'}` : null;
    row.detached = detach ? detach.reason : null;
    t.log(`late frame trial ${i}: ${JSON.stringify(row)}`);
    trials.push(row);
  }
  t.check(
    "another extension's frame added to a recorded page still loads",
    trials.every((r) => r.frame === 'loaded'),
    trials.map((r) => `trial ${r.trial}: ${r.frame}`).join(', '),
  );
  const lost = trials.filter((r) => !(r.attachedBefore && ((r.state === 'attached' && r.later?.endsWith('with body')) || r.listed)));
  t.check(
    'each such tab is either still fully recorded or listed as refused',
    lost.length === 0,
    trials
      .map(
        (r) =>
          `trial ${r.trial}: detach ${r.detached ?? 'none'}, probe ${JSON.stringify(r.state)}, later fetch ${r.later ?? 'not recorded'}, ` +
            `listed ${JSON.stringify(r.listed)}`,
      )
      .join(' | '),
  );

  // A recorded tab visits chrome://version and comes back.
  await resetLog(ext);
  const rt = tabs.roundtrip;
  const rtBefore = await ext.isAttached(rt.tabId);
  await rt.page.goto('chrome://version');
  await h
    .waitFor(async () => (await readLog(ext)).detached.some((d) => d.tabId === rt.tabId), { timeout: 5000, what: 'the detach for chrome://version' })
    .catch(() => null);
  // The attach scheduled after that detach skips a chrome:// page; an error
  // would be listed within this.
  await h.observationWindow(REATTACH_DELAY_MS + 500);
  const rtError = ((await ext.status()).attachErrors || []).find((e) => e.tabId === rt.tabId) ?? null;
  t.check(
    'a recorded tab going to chrome://version adds no attach error',
    rtBefore && !rtError,
    `attached before ${rtBefore}, error ${JSON.stringify(rtError)}`,
  );
  await rt.page.goto(site.url(`/child?token=${base}-rt1`));
  await h.pageDone(rt.page);
  const rtLater = await ext.waitForRecorded(`echo?token=${base}-rt1`, { server: ref, timeout: 8000 }).then(
    (r) => r.where,
    () => null,
  );
  t.check(
    'coming back from chrome://version, the tab is attached again and recorded',
    (await ext.isAttached(rt.tabId)) && Boolean(rtLater),
    `POST 500 ms after load: ${rtLater ?? 'not recorded'}`,
  );

  // The popup's count and hover text match the refusals listed at the end.
  const errors = (await ext.status()).attachErrors || [];
  const popup = await ext.waitForPopup((x) => (x.attach?.text ?? null) === (errors.length ? ATTACH_TEXT(errors.length) : null), {
    what: 'the final attach notice',
  });
  const lines = (popup.attach?.detail || '').split('\n').filter(Boolean);
  t.check(
    "the popup's count and hover text match the refusals listed",
    errors.length >= 2 && lines.length === errors.length && errors.every((e) => lines.includes(`${e.url || `tab ${e.tabId}`}: ${e.message}`)),
    `${errors.length} listed; popup ${JSON.stringify(popup.attach)}`,
  );
  // Every web or file tab still open is either attached or listed.
  const silent = [];
  for (const tab of await ext.evaluate(() => chrome.tabs.query({}))) {
    const url = tab.url || tab.pendingUrl || '';
    if (!/^(https?|file):/.test(url)) continue;
    const state = await debuggerState(ext, tab.id);
    if (state !== 'attached' && !errors.some((e) => e.tabId === tab.id)) silent.push({ tabId: tab.id, url, state });
  }
  t.check('no web tab is silently left unrecorded (attached, or listed as refused)', silent.length === 0, JSON.stringify(silent));

  const stopped = await ext.stopCapture();
  const attachedAfter = await ext.attachedTabs();
  const leaked = await eventsAfterStop(
    ext,
    site,
    Object.values(tabs).map((x) => x.page),
  );
  t.check(
    'after Stop no tab is attached (command probe, and no Network event from any tab)',
    attachedAfter.length === 0 && leaked.length === 0,
    `attachedTabs ${JSON.stringify(attachedAfter)}; events ${JSON.stringify(leaked.slice(0, 4).map((r) => r.url))}`,
  );
  t.check(
    'Stop: nothing waiting, no error',
    stopped.state.pending === 0 && !stopped.state.lastError,
    `uploaded ${stopped.state.uploaded}/${stopped.state.entries}, lastError ${stopped.state.lastError}`,
  );
  const helperStill = await helper.evaluate(
    (id) =>
      new Promise((resolve) =>
        chrome.debugger.sendCommand({ tabId: id }, 'Runtime.evaluate', { expression: '1' }, () => resolve(chrome.runtime.lastError?.message ?? 'ok')),
      ),
    tabs.debugged.tabId,
  );
  t.check("Stop leaves the other extension's debugger session alone", helperStill === 'ok', helperStill);
  await helper.evaluate(
    (id) => new Promise((resolve) => chrome.debugger.detach({ tabId: id }, () => resolve(chrome.runtime.lastError?.message ?? 'ok'))),
    tabs.debugged.tabId,
  );
  for (const x of Object.values(tabs)) await x.page.close().catch(() => {});
}

// ---------------------------------------------------------------------------

await h.scenario('attach-behaviour', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  // Chrome's remote-debugging server, for the DevTools clients of part 2, on
  // a port it picks; it listens on 127.0.0.1 only.
  const chrome = await h.launchChrome({ args: ['--remote-debugging-port=0'] });
  const debuggingPort = await h.remoteDebuggingPort(chrome.profileDir);
  const loopback = await h.loopbackOnly(debuggingPort);
  t.check(
    "Chrome's remote-debugging port accepts connections on loopback only",
    loopback.ok,
    `port ${debuggingPort}; refused on ${JSON.stringify(loopback.tried)}${loopback.open.length ? `; OPEN on ${JSON.stringify(loopback.open)}` : ''}`,
  );
  const ctx = { browser: chrome.browser, ext: chrome.ext, site, ref, debuggingPort, clients: [] };
  await ctx.ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, scope: 'all-tabs' });
  for (const [name, part] of [
    ['part 1', part1],
    ['part 2', part2],
    ['part 3', part3],
  ]) {
    try {
      await instrument(ctx.ext);
      await part(t, ctx);
    } catch (err) {
      t.check(`${name} ran to the end`, false, err?.stack || err);
      if ((await ctx.ext.status().catch(() => null))?.recording) await ctx.ext.stopCapture({ via: 'message' }).catch(() => {});
    }
  }
  for (const client of ctx.clients) await client.close();
  t.check('the worker logged no failure', ctx.ext.warnings().length === 0, ctx.ext.warnings().join(' | ') || 'none');
});
