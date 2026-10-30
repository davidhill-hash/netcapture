// One installed netcapture extension in one browser: its service worker, its
// popup, its storage and its message API, driven the way a person and the
// popup drive them.
//
// The popup is the real popup.html in a window of its own, operated through
// its controls. Runtime messages are sent from the "messenger", the
// extension's icon opened as a page: it has the extension's origin, so
// chrome.runtime.sendMessage reaches the worker, and it runs no extension
// code. Start goes through the real toolbar popup instead, opened on the
// page under test's tab with CDP's Extensions.triggerAction, as a click on
// the extension's icon in that window opens it: the popup then tells Start
// which window it belongs to. Which window is current otherwise differs by
// platform (on Linux headless Chrome every new window becomes current), so
// nothing here relies on window focus.

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { EXTENSION, SECRET } from './processes.mjs';
import { serverIndex } from './servers.mjs';
import { lastOpenedPage, waitFor, withTimeout } from './util.mjs';

/** Errors that mean the worker went away while a call was in flight. */
const GONE =
  /Target closed|Session closed|detached|No target|Execution context was destroyed|context.*destroyed|Inspected target navigated or closed/i;

/** A line of the worker's console as logTo() writes it. */
const logLine = ({ at, worker, type, text }) => `${new Date(at).toISOString()} worker ${worker} ${type}: ${text}\n`;

export class Extension {
  /** The extension `id` in `browser`, once its worker is up and the messenger open. */
  static async attach(browser, id) {
    const ext = new Extension(browser, id);
    await ext.workerTarget({ timeout: 15_000 });
    // Opened while the worker is up: restartWorker() wakes a stopped worker
    // by messaging from it, and opening it later needs the worker.
    await ext.messenger();
    return ext;
  }

  constructor(browser, id) {
    this.browser = browser;
    this.id = id;
    /** Console output of every worker instance: { at, worker, type, text }. background.js reports failures as console.warn('[har] ...'). */
    this.logs = [];
    /** Where each line of it is written as it comes, once logTo() is called: a file of the run directory, kept with a failed run. */
    this.logFile = null;
    this.worker = null; // { target, handle, generation }
    this.generation = 0;
    this.popup = null;
    this.messengerPage = null;
    this.windows = 0;
  }

  url(path = '') {
    return `chrome-extension://${this.id}/${path.replace(/^\//, '')}`;
  }

  isWorker(target) {
    return target.type() === 'service_worker' && target.url().startsWith(this.url());
  }

  // --- the service worker ------------------------------------------------------

  /** The extension's service worker target, waiting for it if it is not running. */
  async workerTarget({ timeout = 15_000 } = {}) {
    const running = this.browser.targets().find((t) => this.isWorker(t));
    if (running) return running;
    return this.browser.waitForTarget((t) => this.isWorker(t), { timeout });
  }

  /** puppeteer's WebWorker for the current service worker, re-resolved after a restart. */
  async workerHandle({ timeout = 15_000 } = {}) {
    return (await this.currentWorker({ timeout })).handle;
  }

  async currentWorker({ timeout = 15_000 } = {}) {
    const target = await this.workerTarget({ timeout });
    if (this.worker?.target === target) return this.worker;
    const handle = await target.worker();
    if (!handle) throw new Error('service worker target has no worker handle');
    const generation = ++this.generation;
    handle.on('console', (msg) => {
      const line = { at: Date.now(), worker: generation, type: msg.type(), text: msg.text() };
      this.logs.push(line);
      // Not after the browser closed it (see launchChrome()).
      if (this.logFile && !this.logFile.writableEnded) this.logFile.write(logLine(line));
    });
    this.worker = { target, handle, generation };
    return this.worker;
  }

  /** Resolves once `target` is gone from the browser. */
  targetGone(target, { timeout = 10_000 } = {}) {
    return withTimeout(
      new Promise((resolve) => {
        const on = (t) => {
          if (t !== target) return;
          this.browser.off('targetdestroyed', on);
          resolve();
        };
        this.browser.on('targetdestroyed', on);
        if (!this.browser.targets().includes(target)) on(target);
      }),
      timeout,
      { message: `the old worker target was still there after ${timeout} ms` },
    );
  }

  /**
   * Evaluate `fn` in the service worker's global scope: chrome.* and
   * IndexedDB, not background.js's module variables. Retried on the next
   * worker if this one goes away while the call is in flight.
   */
  async evaluate(fn, ...args) {
    for (let attempt = 0; ; attempt++) {
      const { target, handle } = await this.currentWorker();
      try {
        return await handle.evaluate(fn, ...args);
      } catch (err) {
        if (!GONE.test(String(err?.message)) || attempt >= 3) throw err;
        this.worker = null;
        await this.targetGone(target).catch(() => {});
      }
    }
  }

  async manifestVersion() {
    return this.evaluate(() => chrome.runtime.getManifest().version);
  }

  /**
   * Write the worker's console to `stream` as well, what it said so far
   * first: a failed run keeps it, where a failed write or event handler is
   * logged ('[har] ...'). A file that cannot be written fails nothing.
   */
  logTo(stream) {
    stream.on('error', () => {});
    this.logFile = stream;
    for (const line of this.logs) stream.write(logLine(line));
  }

  /** The worker's console warnings from background.js ('[har] ...'). */
  warnings() {
    return this.logs.filter((l) => l.text.includes('[har]')).map((l) => l.text);
  }

  /**
   * Stop the extension's service worker as Chrome's idle eviction does, and
   * wait for a new instance.
   *
   * Target.closeTarget on the worker is what "Stop" in
   * chrome://serviceworker-internals does. puppeteer's own session keeps the
   * worker from ever going idle, so real eviction does not happen under the
   * harness. That session is detached before the worker is closed, not after
   * as puppeteer's WebWorker.close() does, and so is any other session
   * puppeteer holds on it (see detachFromWorker()): Chrome keeps the target
   * of a worker that stops with a session attached, and gives it to the
   * worker when it starts again, so the old target is never destroyed. While
   * recording, the offscreen document reconnects about a second later and
   * that starts the worker again (wokenBy 'offscreen'); otherwise, after
   * `naturalMs`, it is woken with a status message (wokenBy 'message'), or
   * with wake: false this throws. A global set beforehand must be gone in the
   * new instance.
   */
  async restartWorker({ naturalMs = 5000, wake = true, timeout = 15_000 } = {}) {
    const { target, handle, generation } = await this.currentWorker();
    await handle.evaluate(() => {
      globalThis.__e2eBeforeRestart = true;
    });
    const started = Date.now();
    this.worker = null;
    const gone = this.targetGone(target);
    const connection = handle.client.connection();
    await this.detachFromWorker(target, handle);
    await connection.send('Target.closeTarget', { targetId: target._targetId });
    await gone;
    const isNew = (t) => this.isWorker(t) && t !== target;
    let wokenBy = 'offscreen';
    let next = await this.browser.waitForTarget(isNew, { timeout: naturalMs }).catch(() => null);
    if (!next) {
      if (!wake) throw new Error(`the worker did not start again by itself within ${naturalMs} ms`);
      wokenBy = 'message';
      await this.status().catch(() => {});
      next = await this.browser.waitForTarget(isNew, { timeout });
    }
    const fresh = await this.evaluate(() => !globalThis.__e2eBeforeRestart);
    if (!fresh) throw new Error('restartWorker: the worker global survived, so it was not restarted');
    return { from: generation, to: this.worker.generation, ms: Date.now() - started, wokenBy };
  }

  /**
   * Detach every session puppeteer holds on the worker `target`: the
   * harness's own, `handle`'s, and any other. puppeteer detaches at once from
   * a service worker that a page's auto-attach brings in (the extension's
   * pages, the offscreen document among them, bring in its worker), except
   * when that happens while its own attach to the same worker is under way:
   * it takes the auto-attached session for the one it asked for, and keeps
   * it. That happens when a capture resumed as the browser starts opens the
   * offscreen document while the harness first attaches to the worker. A
   * session on a target that another session auto-attached is detached
   * through that one, its parent.
   */
  async detachFromWorker(target, handle) {
    const connection = handle.client.connection();
    await handle.client.detach();
    const attached = async () =>
      (await connection.send('Target.getTargets')).targetInfos.some((info) => info.targetId === target._targetId && info.attached);
    if (!(await attached())) return;
    for (const session of [...connection._sessions.values()]) {
      // Answered by the browser, also for a page that is busy or shows a dialog.
      const info = await withTimeout(session.send('Target.getTargetInfo'), 2000, { fallback: null }).catch(() => null);
      if (info?.targetInfo?.targetId !== target._targetId) continue;
      const parent = session.parentSession();
      const via = parent && parent !== session ? parent : connection;
      await via.send('Target.detachFromTarget', { sessionId: session.id() }).catch(() => {});
    }
  }

  /**
   * Reload the extension, as an update or the reload button of
   * chrome://extensions does: Chrome detaches every debugger session it
   * holds, closes its pages (the popup and the messenger included), clears
   * chrome.storage.session, and starts a new worker. It is loaded again from
   * `path`, its own directory by default, with Extensions.loadUnpacked,
   * which keeps its id. puppeteer's sessions on the worker are detached
   * first, as in restartWorker(), so that Chrome lets the old worker go. Resolves
   * once the new worker answers a message, with { from, to, ms }.
   */
  async reloadExtension({ path = EXTENSION, timeout = 15_000 } = {}) {
    const { target, handle, generation } = await this.currentWorker();
    const started = Date.now();
    this.worker = null;
    const gone = this.targetGone(target, { timeout });
    await this.detachFromWorker(target, handle);
    const id = await this.browser.installExtension(resolve(path));
    if (id !== this.id) throw new Error(`reloadExtension: loaded as ${id}, not ${this.id}`);
    await gone;
    // Chrome closed them; the next call opens them again.
    this.popup = null;
    this.messengerPage = null;
    await this.status();
    const { generation: to } = await this.currentWorker({ timeout });
    return { from: generation, to, ms: Date.now() - started };
  }

  // --- storage ---------------------------------------------------------------

  /** Write extension settings (the keys of config.js DEFAULTS) to chrome.storage.local; resolves to them as stored. */
  async setSettings(patch) {
    await this.evaluate((p) => chrome.storage.local.set(p), patch);
    return this.getSettings(Object.keys(patch));
  }

  /** chrome.storage.local: all keys, or the given ones. */
  async getSettings(keys = null) {
    return this.evaluate((k) => chrome.storage.local.get(k), keys);
  }

  /** The recorder state the worker mirrors to chrome.storage.local, what the popup and a restarted worker read. */
  async recorderState() {
    const { recorderState } = await this.getSettings(['recorderState']);
    return recorderState ?? null;
  }

  // --- messages (the popup's API) --------------------------------------------

  /** The messenger page (see the top of this file). */
  async messenger() {
    if (this.messengerPage && !this.messengerPage.isClosed()) return this.messengerPage;
    this.messengerPage = await this.openExtensionWindow('icons/icon16.png', { width: 240, height: 240 });
    return this.messengerPage;
  }

  /**
   * Open an extension page in a window of its own, created unfocused by the
   * worker (see the top of this file). A page in its own window stays its
   * window's visible tab, and a hidden tab gets no rendering frames, which
   * hangs puppeteer's click and its default waitForFunction polling. With no
   * worker running it falls back to a puppeteer window, which does become the
   * current window.
   */
  async openExtensionWindow(path, { width = 360, height = 640 } = {}) {
    const url = `${this.url(path)}${path.includes('?') ? '&' : '?'}e2e=${++this.windows}`;
    const viaWorker = await this.workerTarget({ timeout: 3000 }).then(
      () => true,
      () => false,
    );
    if (viaWorker) {
      const opened = this.browser.waitForTarget((t) => t.url() === url, { timeout: 15_000 });
      await this.evaluate((u, w, h) => chrome.windows.create({ url: u, type: 'popup', focused: false, width: w, height: h }), url, width, height);
      const page = await (await opened).page();
      await page.waitForFunction(() => document.readyState === 'complete', { polling: 50, timeout: 15_000 });
      return page;
    }
    const page = await this.browser.newPage({ type: 'window', windowBounds: { width, height } });
    await page.goto(url);
    return page;
  }

  /** chrome.runtime.sendMessage(msg) from an extension page; resolves to the worker's reply. */
  async sendMessage(msg, { timeout = 60_000 } = {}) {
    const page = await this.messenger();
    return withTimeout(
      page.evaluate((m) => chrome.runtime.sendMessage(m), msg),
      timeout,
      { message: `no reply to ${JSON.stringify(msg)} within ${timeout} ms` },
    );
  }

  /** The popup's own status call: the recorder state plus the live count of queued entries (`pending`). */
  async status() {
    return this.sendMessage({ type: 'status' });
  }

  /**
   * What the worker says of the recording capture's requests whose entries
   * are not stored yet (see Capture.unfiled() in capture.js): each with what
   * it waits for and for how long. None from a release without it.
   */
  async unfiled() {
    return (await this.sendMessage({ type: 'unfiled' }))?.unfiled ?? [];
  }

  /** Poll status() until `predicate` accepts it; resolves to that state. */
  async waitForState(predicate, { timeout = 15_000, what = 'recorder state' } = {}) {
    let last = null;
    try {
      return await waitFor(
        async () => {
          last = await this.status();
          return predicate(last) ? last : null;
        },
        { timeout, what },
      );
    } catch (err) {
      const { recording, captureId, entries, uploaded, pending, seq, lastError } = last ?? {};
      err.message += `; last state ${JSON.stringify({ recording, captureId, entries, uploaded, pending, seq, lastError })}`;
      throw err;
    }
  }

  /**
   * Wait until the capture has recorded exactly `entries` requests and every
   * one of them is either uploaded or in the queue. The counter moves when an
   * entry is filed, a little ahead of its write to IndexedDB, so the queue
   * agreeing with it is what says the entries are all stored.
   */
  async waitForEntries(entries, { timeout = 15_000, what = `${entries} recorded requests` } = {}) {
    return this.waitForState((s) => s.entries === entries && s.pending === s.entries - s.uploaded, { timeout, what });
  }

  /**
   * Wait until the state mirrored to chrome.storage has caught up with the
   * worker's live counters. They are written on a 400 ms trailing timer, and
   * a worker stopped before it fires resumes with the older counts, as one
   * evicted by Chrome after 30 idle seconds never does.
   */
  async waitForPersisted({ timeout = 5000 } = {}) {
    return waitFor(
      async () => {
        const live = await this.status();
        const stored = await this.recorderState();
        const same = stored && ['recording', 'captureId', 'entries', 'uploaded', 'seq', 'events'].every((k) => stored[k] === live[k]);
        return same ? { live, stored } : null;
      },
      { timeout, what: 'the recorder state persisted' },
    );
  }

  // --- popup -----------------------------------------------------------------

  /**
   * The popup, reused while open. Opened, it is the real toolbar popup on the
   * tab of `page`, by default the page window last opened with openPage(), as
   * a click on the extension's icon in that window opens it; with no such
   * page, popup.html in a window of its own. Asked for over another page than
   * the open one, it is closed and opened again there. It polls status every second, which also keeps the worker awake:
   * close it with closePopup() when the worker has to be left alone.
   */
  async openPopup({ page: asked } = {}) {
    const latest = lastOpenedPage.get(this.browser);
    if (this.popup && !this.popup.isClosed()) {
      // A popup in a window of its own, opened before there was a page, is
      // only a stand-in: once a page exists, the toolbar popup over it takes
      // its place, since what the popup proposes depends on its window.
      const standIn = !this.popupOver && latest && !latest.isClosed();
      if (!standIn && (!asked || this.popupOver === asked)) return this.popup;
      await this.closePopup();
    }
    const over = asked ?? latest;
    const usable = over && !over.isClosed() ? over : null;
    const page = usable ? await this.openToolbarPopup(usable) : await this.openExtensionWindow('popup.html', { width: 340, height: 600 });
    this.popupOver = usable;
    await page.waitForFunction(() => document.querySelector('#project')?.options.length > 0, { polling: 50, timeout: 15_000 });
    // Counted each time the toggle is enabled again, which is the end of its
    // click handler (it disables the button before awaiting and enables it in
    // finally); and every runtime message the popup sends, with whether its
    // reply arrived and the error it carried, so a click on Push now or Save
    // .har can be awaited, and a click the worker refused told apart.
    // popup.js looks chrome.runtime.sendMessage up on each call, so wrapping
    // it here works.
    await page.evaluate(() => {
      const button = document.querySelector('#toggle');
      window.__ncToggleDone = 0;
      new MutationObserver(() => {
        if (!button.disabled) window.__ncToggleDone++;
      }).observe(button, { attributes: true, attributeFilter: ['disabled'] });
      window.__ncMessages = [];
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (msg, ...rest) => {
        const row = { type: msg?.type, done: false, error: null };
        window.__ncMessages.push(row);
        const result = original(msg, ...rest);
        Promise.resolve(result)
          .then((reply) => (row.error = typeof reply?.error === 'string' ? reply.error : null), (err) => (row.error = String(err)))
          .finally(() => (row.done = true));
        return result;
      };
    });
    this.popup = page;
    return page;
  }

  async closePopup() {
    if (this.popup && !this.popup.isClosed()) await this.popup.close().catch(() => {});
    this.popup = null;
    this.popupOver = null;
  }

  /**
   * The real toolbar popup, opened on `page`'s tab through CDP's
   * Extensions.triggerAction, which takes the tab's own target ("tab", not
   * the page inside it).
   */
  async openToolbarPopup(page) {
    const popupUrl = this.url('popup.html');
    const session = await this.browser.target().createCDPSession();
    try {
      let tabTarget = page._tabId;
      if (!tabTarget) {
        const { targetInfos } = await session.send('Target.getTargets', { filter: [{ type: 'tab' }] });
        const same = targetInfos.filter((t) => t.url === page.url());
        if (same.length !== 1) throw new Error(`openToolbarPopup: ${same.length} tabs show ${page.url()}`);
        tabTarget = same[0].targetId;
      }
      const opened = this.browser.waitForTarget((t) => t.url() === popupUrl && t.type() === 'page', { timeout: 15_000 });
      await session.send('Extensions.triggerAction', { id: this.id, targetId: tabTarget });
      const popup = await (await opened).asPage();
      await popup.waitForFunction(() => document.readyState === 'complete', { polling: 50, timeout: 15_000 });
      return popup;
    } finally {
      await session.detach().catch(() => {});
    }
  }

  /** The id of the window that holds `page`'s tab. */
  async windowIdOf(page) {
    const tabId = await this.tabIdOf(page);
    return (await this.evaluate((id) => chrome.tabs.get(id), tabId)).windowId;
  }

  /** What the popup shows now. */
  async readPopup() {
    const page = await this.openPopup();
    return page.evaluate(() => {
      const $ = (s) => document.querySelector(s);
      const visible = (s) => Boolean($(s)) && !$(s).classList.contains('hidden');
      const num = (s) => Number(($(s)?.textContent || '0').replace(/[^0-9]/g, '')) || 0;
      return {
        title: $('#title').textContent,
        recording: $('#dot').classList.contains('on'),
        // The blobs waiting to upload, "4 (12.1 MB)", for a capture whose server takes blobs; null when not shown.
        blobs: visible('#blobs') ? $('#blobs').textContent : null,
        // What the extension keeps in this browser, "12.1 MB", shown for a
        // capture that keeps every body with no limit, or past 2 GiB; null
        // when not shown. And whether the warning past 2 GiB shows.
        local: visible('#local') ? $('#local').textContent : null,
        localWarning: visible('#localWarn'),
        toggle: $('#toggle').textContent,
        toggleDisabled: $('#toggle').disabled,
        project: $('#project').value,
        projects: [...$('#project').options].map((o) => o.value).filter((v) => v !== '__new__'),
        projectDisabled: $('#project').disabled,
        label: $('#label').value,
        entries: num('#entries'),
        uploaded: num('#uploaded'),
        pending: num('#pending'),
        transferred: $('#bytes').textContent,
        browseUrl: $('#link a')?.href ?? null,
        attach: visible('#attach') ? { text: $('#attach').textContent, detail: $('#attach').title } : null,
        error: visible('#error') ? $('#error').textContent : null,
        setup: visible('#setup') ? $('#setupText').textContent : null,
        // The Record controls; null in a release without them, such as 1.0.0.
        // `actions` is null in one without the Actions switch.
        record: $('#preset')
          ? {
              preset: $('#preset').value,
              presets: [...$('#preset').options].map((o) => o.value),
              bodies: $('#bodies').value,
              cap: $('#cap').value,
              caps: [...$('#cap').options].map((o) => [o.value, o.textContent]),
              actions: $('#actions') ? $('#actions').checked : null,
              outlines: $('#outlines') ? $('#outlines').checked : null,
              // Null in a release without them.
              snapshots: $('#snapshots') ? $('#snapshots').checked : null,
              screenshots: $('#screenshots') ? $('#screenshots').checked : null,
              reloadAtStart: $('#reloadAtStart') ? $('#reloadAtStart').checked : null,
              // The background stream; null in a release without it.
              console: $('#console') ? $('#console').value : null,
              storage: $('#storage') ? $('#storage').checked : null,
              storageNote: $('#storageNote') ? visible('#storageNote') : null,
              screenshotNote: visible('#screenshotNote'),
              reloadNote: $('#reloadNote') ? visible('#reloadNote') : null,
              // Shown, and not inside a closed <details>, as Streams is until it is opened.
              blobsNote: $('#blobsNote') && visible('#blobsNote') && !$('#blobsNote').closest('details:not([open])') ? $('#blobsNote').textContent : null,
              // The note under a preset that has one, Full site's; null in a release without it, or when hidden.
              presetNote: $('#presetNote') && visible('#presetNote') && !$('#presetNote').closest('details:not([open])') ? $('#presetNote').textContent : null,
              summary: $('#recordSummary').textContent,
              disabled: $('#preset').disabled && $('#bodies').disabled && $('#cap').disabled && ($('#actions')?.disabled ?? true) && ($('#outlines')?.disabled ?? true),
              streamsOpen: $('#streams').open,
            }
          : null,
        // Page activity: the events counter, and Mark, shown for a capture
        // that records it; the note that it stays in this browser.
        events: $('#events') && visible('dd.events') ? num('#events') : null,
        // The snapshot and screenshot counters, shown while a capture that records them records.
        snapshots: $('#snapshotCount') && visible('dd.snapshots') ? num('#snapshotCount') : null,
        screenshots: $('#screenshotCount') && visible('dd.screenshots') ? num('#screenshotCount') : null,
        // The Pages line, shown when page activity is recorded; null in a
        // release without it, or when it is hidden.
        pages: $('#pages') && visible('#pages')
          ? {
              text: $('#pagesText').textContent,
              change: visible('#pagesChange'),
              editing: visible('#pagesEdit'),
              input: $('#pagesInput').value,
              all: $('#pagesAll').checked,
            }
          : null,
        mark: visible('#markRow') && visible('#mark'),
        // Snapshot now, shown while a capture with Outlines records; null in a release without it.
        snapshot: $('#snapshot') ? visible('#markRow') && visible('#snapshot') : null,
        pageNote: visible('#pageNote') ? $('#pageNote').textContent : null,
        maskNotice: visible('#maskNotice') ? $('#maskNoticeText').textContent.replace(/\s+/g, ' ').trim() : null,
        privacy: $('#privacy')?.textContent ?? null,
        waiting: visible('#waiting')
          ? [...document.querySelectorAll('#waiting .item')].map((el) => ({
              captureId: el.dataset.capture,
              text: el.querySelector('.text').textContent,
              discard: el.querySelector('button[data-act="discard"]').textContent,
            }))
          : [],
      };
    });
  }

  /**
   * Wait until the popup shows what `predicate` wants. It repaints from the
   * worker once a second, so what it shows can lag the worker by up to that.
   */
  async waitForPopup(predicate, { timeout = 10_000, what = 'popup state' } = {}) {
    let last = null;
    try {
      return await waitFor(
        async () => {
          last = await this.readPopup();
          return predicate(last) ? last : null;
        },
        { timeout, what },
      );
    } catch (err) {
      err.message += `; popup showed ${JSON.stringify(last)}`;
      throw err;
    }
  }

  /**
   * Click OK on the popup's one-time notice that credentials are now masked,
   * and wait until it is stored as seen; resolves to what the popup shows.
   */
  async dismissMaskNotice() {
    const page = await this.openPopup();
    await page.click('#maskNoticeOk');
    await waitFor(async () => (await this.getSettings(['maskNotice'])).maskNotice === 'seen', { timeout: 5000, what: 'the notice stored as seen' });
    return this.readPopup();
  }

  /** Click Start or Stop in the popup and wait for its click handler to finish; resolves to what the popup shows. */
  async clickToggle({ timeout = 60_000, page: over } = {}) {
    const page = await this.openPopup(over ? { page: over } : undefined);
    const before = await page.evaluate(() => window.__ncToggleDone);
    await page.click('#toggle');
    await page.waitForFunction((n) => window.__ncToggleDone > n, { polling: 50, timeout }, before);
    return this.readPopup();
  }

  /**
   * Pick a project in the popup: an existing option, or "New project…" and
   * typing. The picker is disabled while the popup shows a capture
   * recording, and a disabled box swallows the typing, so its being enabled
   * is waited for.
   */
  async pickProject(project, { page: over } = {}) {
    const page = await this.openPopup(over ? { page: over } : undefined);
    await this.waitForPopup((p) => !p.projectDisabled, { what: 'the project picker enabled' });
    const exists = await page.$eval('#project', (s, p) => [...s.options].some((o) => o.value === p), project);
    if (exists) {
      await page.select('#project', project);
    } else {
      await page.select('#project', '__new__');
      await page.waitForSelector('#newProject:not(.hidden)');
      await page.type('#newProject', project);
      await page.keyboard.press('Enter');
    }
    await waitFor(async () => (await this.getSettings(['project'])).project === project, { timeout: 5000, what: `the project setting ${project}` });
  }

  /**
   * Choose what the next capture records in the popup, as a person does:
   * the Record choice (`preset`, such as 'network' or 'custom'), then
   * Bodies ('text', 'all' or 'none'), then Cap (bytes, or null for No
   * limit), then Console ('off' or 'browser'), then the switches (true or
   * false; Storage true for 'changes'), each one given. Each change is
   * saved as it is made; resolves to the record stored once the last one is.
   * Picking Custom saves nothing, since the switches are what make a record
   * Custom: it opens Streams.
   */
  async chooseRecording({ preset, bodies, cap, console: consoleLog, actions, outlines, snapshots, screenshots, storage, reloadAtStart } = {}, { page: over } = {}) {
    const page = await this.openPopup(over ? { page: over } : undefined);
    await this.waitForPopup((p) => p.record && !p.record.disabled, { what: 'the Record controls enabled' });
    const steps = [
      ['#preset', preset, (r) => r.preset === preset],
      ['#bodies', bodies, (r) => r.bodies === bodies],
      ['#cap', cap === undefined ? undefined : cap === null ? 'none' : String(cap), (r) => r.maxBodyBytes === cap],
      ['#console', consoleLog, (r) => r.console === consoleLog],
    ];
    for (const [selector, value, saved] of steps) {
      if (value === undefined) continue;
      await page.select(selector, value);
      if (selector === '#console') await page.$eval('#streams', (el) => (el.open = true));
      if (value === 'custom') {
        await waitFor(() => page.$eval('#streams', (el) => el.open), { timeout: 5000, what: 'Streams opened by Custom' });
        continue;
      }
      await waitFor(async () => {
        const { record } = await this.getSettings(['record']);
        return record && saved(record);
      }, { timeout: 5000, what: `${selector} ${value} saved` });
    }
    // Each switch is under Streams, which is opened to click it.
    for (const [name, value] of Object.entries({ actions, outlines, snapshots, screenshots, storage, reloadAtStart })) {
      if (value === undefined) continue;
      await page.$eval('#streams', (el) => (el.open = true));
      if ((await page.$eval(`#${name}`, (el) => el.checked)) !== value) await page.click(`#${name}`);
      // Storage is a choice of two values, shown as a checkbox.
      const saved = name === 'storage' ? (value ? 'changes' : 'off') : value;
      await waitFor(async () => {
        const { record } = await this.getSettings(['record']);
        return record?.[name] === saved;
      }, { timeout: 5000, what: `${name} ${value} saved` });
    }
    return (await this.getSettings(['record'])).record;
  }

  /**
   * Choose the sites the next capture records page activity on, in the
   * popup's Pages line, as a person does: change, then All sites, or the
   * sites typed in its box (a list, joined with commas). The choice holds
   * while the popup stays open; resolves to what the popup shows then.
   */
  async choosePages(pages, { page: over } = {}) {
    const page = await this.openPopup(over ? { page: over } : undefined);
    await this.waitForPopup((p) => p.pages?.change, { what: 'the Pages line' });
    if (!(await this.readPopup()).pages.editing) await page.click('#pagesChange');
    const all = pages === 'all';
    if ((await page.$eval('#pagesAll', (el) => el.checked)) !== all) await page.click('#pagesAll');
    if (!all) {
      await page.$eval('#pagesInput', (el) => (el.value = ''));
      await page.type('#pagesInput', pages.join(', '));
    }
    const want = all ? 'all sites' : pages.join(', ');
    return this.waitForPopup((p) => p.pages?.text === want, { what: `the Pages line showing ${want}` });
  }

  /**
   * Click Mark in the popup, with `text` typed in its note, and wait for the
   * worker's answer; resolves to what the popup shows then.
   */
  async mark(text = '', { page: over } = {}) {
    const page = await this.openPopup(over ? { page: over } : undefined);
    await this.waitForPopup((p) => p.mark, { what: 'Mark shown' });
    await page.$eval('#markText', (el) => (el.value = ''));
    if (text) await page.type('#markText', text);
    const before = await page.evaluate(() => window.__ncMessages.filter((m) => m.type === 'mark').length);
    await page.click('#mark');
    await page.waitForFunction(
      (n) => {
        const sent = window.__ncMessages.filter((m) => m.type === 'mark');
        return sent.length > n && sent[sent.length - 1].done;
      },
      { polling: 50, timeout: 15_000 },
      before,
    );
    return this.readPopup();
  }

  /**
   * Click Snapshot now in the popup, with `text` typed in the note, and wait
   * for the worker's answer; resolves to what the popup shows then. The
   * popup is the toolbar popup over `page`, or else over the page last
   * opened (see openPopup()). Throws when the worker refused the click, as
   * it does over a tab the capture does not record: nothing was taken, and
   * no outline or snapshot of it will come.
   */
  async snapshotNow(text = '', { page: over } = {}) {
    const page = await this.openPopup(over ? { page: over } : undefined);
    await this.waitForPopup((p) => p.snapshot, { what: 'Snapshot now shown' });
    if (text) {
      await page.$eval('#markText', (el) => (el.value = ''));
      await page.type('#markText', text);
    }
    const before = await page.evaluate(() => window.__ncMessages.filter((m) => m.type === 'snapshot').length);
    await page.click('#snapshot');
    const answer = await page.waitForFunction(
      (n) => {
        const sent = window.__ncMessages.filter((m) => m.type === 'snapshot');
        return sent.length > n && sent[sent.length - 1].done ? { error: sent[sent.length - 1].error } : null;
      },
      { polling: 50, timeout: 15_000 },
      before,
    );
    const { error } = await answer.jsonValue();
    if (error) throw new Error(`Snapshot now was refused, in the popup ${this.popupOver ? 'over a page' : 'in a window of its own, over no tab'}: ${error}`);
    return this.readPopup();
  }

  /**
   * Start a capture as the popup does.
   *
   * via 'popup' (default): pick the project, type the label and click Start.
   * via 'message': send { type: 'start', label, project } as the popup's
   * click handler does, with the page under test's window. Either way Start
   * takes the active tab of the window of `activePage` (by default the page
   * window last opened with openPage()), which it records with Tabs set to
   * the active tab.
   *
   * Resolves to { state, popup } once Start has answered. A refused Start
   * throws, unless allowRefusal, which resolves with state.recording false.
   */
  async startCapture({ label = '', project = null, via = 'popup', allowRefusal = false, timeout = 60_000, activePage = lastOpenedPage.get(this.browser) } = {}) {
    let popup = null;
    const over = activePage && !activePage.isClosed() ? activePage : undefined;
    if (via === 'popup') {
      const page = await this.openPopup({ page: over });
      if (project) await this.pickProject(project, { page: over });
      await page.$eval('#label', (el) => (el.value = ''));
      if (label) await page.type('#label', label);
      popup = await this.clickToggle({ timeout, page: over });
    } else if (via === 'message') {
      // As the popup sends it, with the window of the page under test.
      const windowId = over ? await this.windowIdOf(over) : undefined;
      await this.sendMessage({ type: 'start', label, project: project ?? undefined, windowId }, { timeout });
    } else {
      throw new Error(`unknown via: ${via}`);
    }
    const state = await this.status();
    if (!state.recording && !allowRefusal) {
      throw new Error(`Start did not begin a capture: ${state.lastError || popup?.error || 'no error shown'}`);
    }
    return { state, popup };
  }

  /**
   * Stop the capture as the popup does.
   *
   * Stop answers once the tabs are detached and the capture is queued, and
   * leaves the upload of what is left, and the finish, to the drain that runs
   * afterwards (docs/extension.md). With `drain` (the default) this waits for
   * that too: see waitForDrain(). Resolves to { state, popup, answered }:
   * the state then, what the popup showed when Stop answered, and the state
   * when it answered.
   */
  async stopCapture({ via = 'popup', timeout = 90_000, drain = true } = {}) {
    let popup = null;
    if (via === 'popup') {
      if (!(await this.status()).recording) throw new Error('stopCapture: not recording');
      popup = await this.clickToggle({ timeout });
    } else if (via === 'message') {
      await this.sendMessage({ type: 'stop' }, { timeout });
    } else {
      throw new Error(`unknown via: ${via}`);
    }
    const answered = await this.status();
    if (answered.recording) throw new Error('Stop answered but the worker still reports recording');
    const state = drain ? await this.waitForDrain(answered.captureId, { timeout }) : answered;
    return { state, popup, answered };
  }

  /**
   * Wait until the drain is done with a stopped capture: all of it uploaded
   * and finished, so that it is no longer in the waiting list, or its attempt
   * failed and the next is set (`retryAt`). Resolves to the state then.
   */
  async waitForDrain(captureId, { timeout = 60_000 } = {}) {
    return this.waitForState(
      (s) => {
        const item = s.waiting?.find((w) => w.captureId === captureId);
        return !item || !item.uploadable || item.retryAt != null;
      },
      { timeout, what: `the drain of ${captureId}` },
    );
  }

  /** Whether the offscreen document that keeps the worker alive is open. */
  async keepaliveOpen() {
    return this.evaluate(() => chrome.offscreen.hasDocument());
  }

  /**
   * The popup's "Push now": via 'popup' clicks it and waits for its flush to
   * be answered; via 'message' sends the flush. Resolves to the state after.
   */
  async pushNow({ via = 'popup', timeout = 60_000 } = {}) {
    if (via === 'popup') {
      const page = await this.openPopup();
      const before = await page.evaluate(() => window.__ncMessages.filter((m) => m.type === 'flush').length);
      await page.click('#flush');
      await page.waitForFunction(
        (n) => {
          const flushes = window.__ncMessages.filter((m) => m.type === 'flush');
          return flushes.length > n && flushes[flushes.length - 1].done;
        },
        { polling: 50, timeout },
        before,
      );
    } else {
      await this.sendMessage({ type: 'flush' }, { timeout });
    }
    return this.status();
  }

  /**
   * Discard what a stopped capture left waiting, as a person does: its
   * Discard button in the popup's waiting list, clicked twice. Resolves to the
   * state once the worker has answered.
   */
  async discardWaiting(captureId, { timeout = 30_000 } = {}) {
    const page = await this.openPopup();
    const button = `#waiting .item[data-capture="${captureId}"] button[data-act="discard"]`;
    await this.waitForPopup((p) => p.waiting.some((w) => w.captureId === captureId), { what: `${captureId} in the waiting list` });
    const before = await page.evaluate(() => window.__ncMessages.filter((m) => m.type === 'discard').length);
    await page.click(button);
    await page.waitForFunction((sel) => document.querySelector(sel)?.textContent === 'Click again to discard', { polling: 50, timeout: 5000 }, button);
    await page.click(button);
    await page.waitForFunction(
      (n) => {
        const sent = window.__ncMessages.filter((m) => m.type === 'discard');
        return sent.length > n && sent[sent.length - 1].done;
      },
      { polling: 50, timeout },
      before,
    );
    return this.status();
  }

  /**
   * Let Save .har write its files into `dir` without a prompt
   * (Browser.setDownloadBehavior on the default browser context, which the
   * extension's chrome.downloads uses).
   */
  async allowDownloads(dir) {
    const session = await this.browser.target().createCDPSession();
    await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true });
    this.downloadDir = dir;
    return session;
  }

  /**
   * Click Save .har in the popup and collect what came of it: the messages
   * the popup sent, the file written (and its HAR), and what the extension
   * asked chrome.downloads for. Under setDownloadBehavior 'allow' Chrome
   * names the file itself and skips the Save As prompt, so the request
   * (filename, saveAs) is observed by wrapping chrome.downloads.download in
   * the worker, which also reads what the URL it is given holds (an object
   * URL the offscreen document made, which the worker can read as it is of
   * the extension's origin), for `sameAsRequested`. Needs allowDownloads()
   * first.
   */
  async saveHar({ captureId = null, timeout = 30_000 } = {}) {
    if (!this.downloadDir) throw new Error('saveHar: call allowDownloads(dir) first');
    // The popup's Save .har, or that of a capture in its waiting list.
    const button = captureId ? `#waiting .item[data-capture="${captureId}"] button[data-act="save"]` : '#download';
    if (captureId) await this.waitForPopup((p) => p.waiting.some((w) => w.captureId === captureId), { what: `${captureId} in the waiting list` });
    const page = await this.openPopup();
    // By name and modification time: Chrome names a download from a data URL
    // itself under setDownloadBehavior, and a second one can replace the
    // first file rather than add another.
    const listFiles = async () => {
      const out = new Map();
      for (const name of await readdir(this.downloadDir)) {
        const info = await stat(join(this.downloadDir, name)).catch(() => null);
        if (info) out.set(name, info.mtimeMs);
      }
      return out;
    };
    const filesBefore = await listFiles();
    const idsBefore = await this.evaluate(() => chrome.downloads.search({}).then((d) => d.map((x) => x.id)));
    await this.evaluate(() => {
      if (globalThis.__e2eDownloads) return;
      globalThis.__e2eDownloads = [];
      const original = chrome.downloads.download.bind(chrome.downloads);
      chrome.downloads.download = async (options, ...rest) => {
        const url = String(options?.url ?? '');
        const row = { filename: options?.filename, saveAs: options?.saveAs, url, text: null };
        globalThis.__e2eDownloads.push(row);
        // Read before Chrome is asked, which lets go of the URL once done.
        row.text = await fetch(url)
          .then((res) => res.text())
          .catch((err) => `unreadable: ${err}`);
        return original(options, ...rest);
      };
    });
    const sent = await page.evaluate(() => window.__ncMessages.length);
    await page.click(button);
    await page.waitForFunction((n) => window.__ncMessages.slice(n).some((m) => m.type === 'download' && m.done), { polling: 50, timeout }, sent);
    const messages = await page.evaluate((n) => window.__ncMessages.slice(n).map((m) => m.type), sent);
    const items = await waitFor(
      async () => {
        const fresh = (await this.evaluate(() => chrome.downloads.search({}))).filter((d) => !idsBefore.includes(d.id));
        return fresh.length && fresh.every((d) => d.state !== 'in_progress') ? fresh : null;
      },
      { timeout: 15_000, what: 'the Save .har download to finish' },
    );
    const files = [...(await listFiles())]
      .filter(([name, mtime]) => filesBefore.get(name) !== mtime && !name.endsWith('.crdownload'))
      .map(([name]) => name);
    const requested = await this.evaluate(() => globalThis.__e2eDownloads.splice(0));
    const text = files.length === 1 ? await readFile(join(this.downloadDir, files[0]), 'utf8') : null;
    return {
      messages,
      items,
      files,
      requested: requested.map(({ url, text: _text, ...rest }) => ({ ...rest, scheme: url.slice(0, url.indexOf(':')), urlChars: url.length })),
      sameAsRequested: text != null && text === requested[0]?.text,
      har: text ? JSON.parse(text) : null,
    };
  }

  // --- the queue and the debugger --------------------------------------------

  /**
   * Counts in the extension's IndexedDB queue ('netcapture'): entries and
   * pages of every capture, and the last chunk seq the server acknowledged for
   * the capture the state names (version 1 kept it in meta 'seq'; version 2
   * in that capture's record, which is gone once it is all uploaded). In
   * version 2, `byCapture` has each capture's { entries, pages, seq, stopped }.
   * Opened without a version and with any upgrade aborted, so this never
   * creates or changes the database.
   */
  async queueCounts() {
    return this.evaluate(async () => {
      const dbs = (await indexedDB.databases?.()) ?? [];
      if (!dbs.some((d) => d.name === 'netcapture')) return { exists: false, entries: 0, pages: 0, seq: null, byCapture: {} };
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('netcapture');
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      try {
        const names = [...db.objectStoreNames];
        const wrap = (r) =>
          new Promise((res, rej) => {
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
        const t = db.transaction(names, 'readonly');
        const out = { exists: true, version: db.version, byCapture: {} };
        if (names.includes('entries')) out.entries = await wrap(t.objectStore('entries').count());
        if (names.includes('pages')) out.pages = await wrap(t.objectStore('pages').count());
        if (names.includes('events')) out.events = await wrap(t.objectStore('events').count());
        if (names.includes('blobs')) {
          out.blobs = await wrap(t.objectStore('blobs').count());
          // Every blob record, and every payload, by the capture it belongs
          // to, whether or not the capture still has a record: none should
          // outlive its capture. Both are kept under [captureId, digest].
          out.blobRows = {};
          for (const name of ['blobs', 'payloads'].filter((n) => names.includes(n))) {
            for (const [captureId] of await wrap(t.objectStore(name).getAllKeys())) out.blobRows[captureId] = (out.blobRows[captureId] ?? 0) + 1;
          }
        }
        if (names.includes('captures')) {
          for (const record of await wrap(t.objectStore('captures').getAll())) {
            const only = IDBKeyRange.only(record.captureId);
            out.byCapture[record.captureId] = {
              entries: await wrap(t.objectStore('entries').index('captureId').count(only)),
              pages: await wrap(t.objectStore('pages').index('captureId').count(only)),
              ...(names.includes('events') ? { events: await wrap(t.objectStore('events').index('captureId').count(only)) } : {}),
              // The blobs whose payload this browser still holds, each in the
              // payloads store beside its record.
              ...(names.includes('blobs')
                ? { blobs: names.includes('payloads') ? await wrap(t.objectStore('payloads').index('captureId').count(only)) : 0, blobsOff: record.blobsOff ?? null }
                : {}),
              seq: record.seq,
              stopped: record.stopped,
              finished: Boolean(record.finished),
            };
          }
          const state = await wrap(t.objectStore('meta').get('state'));
          out.seq = out.byCapture[state?.captureId]?.seq ?? null;
        } else if (names.includes('meta')) {
          out.seq = (await wrap(t.objectStore('meta').get('seq'))) ?? null;
        }
        return out;
      } finally {
        db.close();
      }
    });
  }

  /**
   * The entries waiting in the IndexedDB queue (not yet acknowledged by the
   * server), of every capture, summarised: { captureId (null in version 1),
   * url, status, type, bodyUnavailable, bodySkipped, error, bytes (of the
   * entry as JSON), text (body length), frames, dropped, segment (a live
   * channel's, or null), messages (an event stream's) }.
   * Read-only, like queueCounts().
   */
  async queuedEntries() {
    return this.evaluate(async () => {
      const dbs = (await indexedDB.databases?.()) ?? [];
      if (!dbs.some((d) => d.name === 'netcapture')) return [];
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('netcapture');
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      try {
        if (![...db.objectStoreNames].includes('entries')) return [];
        const all = await new Promise((res, rej) => {
          const r = db.transaction('entries', 'readonly').objectStore('entries').getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        const encoder = new TextEncoder();
        // Version 2 keeps { captureId, entry }; version 1 the entry alone.
        return all.map((row) => (row?.entry ? { captureId: row.captureId, e: row.entry } : { captureId: null, e: row })).map(({ captureId, e }) => ({
          captureId,
          url: e.request?.url,
          status: e.response?.status,
          type: e._resourceType,
          bodyUnavailable: Boolean(e.response?.content?._bodyUnavailable),
          bodySkipped: e.response?.content?._bodySkipped ?? null,
          error: e._error ?? null,
          bytes: encoder.encode(JSON.stringify(e)).length,
          text: e.response?.content?.text?.length ?? null,
          frames: e._webSocketMessages?.length ?? null,
          dropped: e._webSocketMessagesDropped ?? null,
          segment: e._segment ?? null,
          messages: e._eventSourceMessages?.length ?? null,
        }));
      } finally {
        db.close();
      }
    });
  }

  /**
   * The events waiting in the IndexedDB queue, of every capture, as
   * { captureId, event }, oldest first. Read-only, like queueCounts().
   */
  async queuedEvents() {
    return this.evaluate(async () => {
      const dbs = (await indexedDB.databases?.()) ?? [];
      if (!dbs.some((d) => d.name === 'netcapture')) return [];
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('netcapture');
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      try {
        if (![...db.objectStoreNames].includes('events')) return [];
        return await new Promise((res, rej) => {
          const r = db.transaction('events', 'readonly').objectStore('events').getAll();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
      } finally {
        db.close();
      }
    });
  }

  /**
   * Everything the extension keeps, as one JSON text: every IndexedDB store
   * (entries, pages, the recorder state, capture records) and
   * chrome.storage.local. For checking that something never reached them.
   * Read-only, like queueCounts().
   */
  async storedText() {
    return this.evaluate(async () => {
      const out = { storage: await chrome.storage.local.get(null), db: {} };
      const dbs = (await indexedDB.databases?.()) ?? [];
      if (!dbs.some((d) => d.name === 'netcapture')) return JSON.stringify(out);
      const db = await new Promise((res, rej) => {
        const req = indexedDB.open('netcapture');
        req.onupgradeneeded = () => req.transaction.abort();
        req.onsuccess = () => res(req.result);
        req.onerror = () => rej(req.error);
      });
      try {
        for (const name of db.objectStoreNames) {
          const rows = await new Promise((res, rej) => {
            const r = db.transaction(name, 'readonly').objectStore(name).getAll();
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
          // A blob's payload is a Blob, which JSON would write as {}: its text, as stored.
          for (const row of rows) {
            if (row && typeof row === 'object' && row.blob instanceof Blob) row.blob = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await row.blob.arrayBuffer());
          }
          out.db[name] = rows;
        }
      } finally {
        db.close();
      }
      return JSON.stringify(out);
    });
  }

  /**
   * Wait until the current capture has recorded a request whose URL contains
   * `urlPart`: still queued here, or already on `server` (anything with a
   * .url). Resolves to { where: 'queue' | 'server', row }. The counters say
   * how many requests were recorded, this says which.
   */
  async waitForRecorded(urlPart, { server = null, project = null, timeout = 15_000 } = {}) {
    return waitFor(
      async () => {
        const queued = (await this.queuedEntries()).find((e) => e.url?.includes(urlPart));
        if (queued) return { where: 'queue', row: queued };
        if (!server) return null;
        const state = await this.status();
        if (!state.captureId) return null;
        const rows = await serverIndex({ url: server.url, captureId: state.captureId, project: project ?? state.project });
        const hit = rows.find((r) => r.url?.includes(urlPart));
        return hit ? { where: 'server', row: hit } : null;
      },
      { timeout, what: `a recorded request matching ${urlPart}` },
    );
  }

  /**
   * The current capture's events: those still queued here and, with
   * `server`, the rows the server holds (view=events, without their
   * detail). Each once, by id, in the order recorded.
   */
  async capturedEvents({ server = null, project = null, captureId = null } = {}) {
    const state = await this.status();
    const id = captureId ?? state.captureId;
    const out = new Map();
    if (server && id) {
      const res = await fetch(`${server.url}/api/captures/${encodeURIComponent(id)}?project=${encodeURIComponent(project ?? state.project)}&view=events`, {
        headers: { 'x-netcapture-secret': SECRET },
      });
      if (res.ok) for (const row of (await res.json()).events ?? []) out.set(row.id, row);
    }
    for (const { captureId: owner, event } of await this.queuedEvents()) if (owner === id && !out.has(event.id)) out.set(event.id, event);
    return [...out.values()];
  }

  /**
   * Wait until the current capture has an event `match` accepts, queued here
   * or on `server`; resolves to it.
   */
  async waitForEvent(match, { server = null, project = null, timeout = 15_000, what = 'an event' } = {}) {
    let seen = [];
    try {
      return await waitFor(
        async () => {
          seen = await this.capturedEvents({ server, project });
          return seen.find(match) ?? null;
        },
        { timeout, what },
      );
    } catch (err) {
      err.message += `; events: ${JSON.stringify(seen.map(({ id, kind, how, what: w, url }) => ({ id, kind, how, what: w, url })))}`;
      throw err;
    }
  }

  /**
   * Wait until a request matching each of `urlParts` is recorded, queued or
   * on `server`, and the counters agree with the queue; resolves to the
   * state. For a page whose request count is not fixed, such as one in a tab
   * opened while recording: requests that finished before those are filed
   * by then too. A timeout says which parts are still missing, what the
   * extension says each request it has not filed waits for (a body Chrome
   * has not handed over, its room in the budget of bodies in flight, its
   * entry being stored, or the request still in flight), or, for one it
   * no longer lists, what it said last and how long before, and the
   * worker's last warnings (a write or an event handler that failed is
   * logged there). The worker's whole console is in the run directory.
   */
  async waitForAllRecorded(urlParts, { server = null, project = null, timeout = 15_000 } = {}) {
    let missing = urlParts;
    let unfiled = [];
    // What the extension said last of each part's request, and when: one
    // that left its report without being recorded failed on its way.
    const lastSaid = new Map();
    try {
      await waitFor(
        async () => {
          const urls = (await this.queuedEntries()).map((e) => e.url);
          const state = await this.status();
          if (server && state.captureId)
            urls.push(...(await serverIndex({ url: server.url, captureId: state.captureId, project: project ?? state.project })).map((r) => r.url));
          missing = urlParts.filter((part) => !urls.some((u) => u?.includes(part)));
          if (missing.length) {
            unfiled = await this.unfiled();
            for (const part of missing) {
              const rows = unfiled.filter((r) => r.url?.includes(part));
              if (rows.length) lastSaid.set(part, { at: Date.now(), rows });
            }
          }
          return missing.length === 0;
        },
        { timeout, what: `requests matching ${urlParts.join(', ')} recorded` },
      );
    } catch (err) {
      // For each part missing, what the extension says its request waits
      // for, or that it knows of none: Chrome never reported it, or it
      // failed on its way, which the warnings say, and what it said last.
      const now = Date.now();
      const strip = (rows) => rows.map(({ url, ...rest }) => rest);
      const said = Object.fromEntries(
        missing.map((part) => {
          const rows = unfiled.filter((r) => r.url?.includes(part));
          if (rows.length) return [part, strip(rows)];
          const last = lastSaid.get(part);
          return [part, last ? { now: 'no request of it waiting', before: strip(last.rows), msAgo: now - last.at } : 'no request of it waiting, nor ever listed'];
        }),
      );
      err.message += `; missing, and what the extension says each waits for: ${JSON.stringify(said)}; the worker's last warnings: ${JSON.stringify(this.warnings().slice(-10).map((w) => w.slice(0, 300)))}`;
      throw err;
    }
    return this.waitForState((s) => s.pending === s.entries - s.uploaded, { timeout, what: 'the counters to agree with the queue' });
  }

  /** chrome.debugger.getTargets(), raw. Its `attached` is true for a debugger of any client, puppeteer's own included. */
  async debuggerTargets() {
    return this.evaluate(() => chrome.debugger.getTargets());
  }

  /**
   * The tabs this extension's chrome.debugger holds a session on.
   *
   * getTargets() cannot tell, since puppeteer is attached to every page.
   * Each tab is probed with a no-op command (Runtime.evaluate "0") from the
   * worker instead: chrome.debugger commands reach only this extension's own
   * sessions and fail with "not attached" otherwise, which is the test
   * background.js relies on too.
   */
  async attachedTabs() {
    return this.evaluate(async () => {
      const targets = (await chrome.debugger.getTargets()).filter((t) => t.tabId != null && t.attached);
      const mine = [];
      for (const t of targets) {
        const ok = await new Promise((resolve) => {
          chrome.debugger.sendCommand({ tabId: t.tabId }, 'Runtime.evaluate', { expression: '0' }, () => resolve(!chrome.runtime.lastError));
        });
        if (ok) mine.push({ tabId: t.tabId, url: t.url, type: t.type });
      }
      return mine;
    });
  }

  async isAttached(tabId) {
    return (await this.attachedTabs()).some((t) => t.tabId === tabId);
  }

  /** Wait until the extension holds a session on every tab in `tabIds`; resolves to the attached tab ids. */
  async waitForAttached(tabIds, { timeout = 10_000 } = {}) {
    return waitFor(
      async () => {
        const ids = (await this.attachedTabs()).map((t) => t.tabId);
        return tabIds.every((id) => ids.includes(id)) ? ids : null;
      },
      { timeout, what: `tab(s) ${tabIds.join(', ')} attached` },
    );
  }

  /**
   * The chrome.tabs id of a puppeteer page. A chrome.debugger target's id is
   * the DevTools target id, so the page's own target id finds its tab even
   * when another tab shows the same URL.
   */
  async tabIdOf(page) {
    const session = await page.createCDPSession();
    let targetId;
    try {
      ({
        targetInfo: { targetId },
      } = await session.send('Target.getTargetInfo'));
    } finally {
      await session.detach().catch(() => {});
    }
    const hit = (await this.debuggerTargets()).find((t) => t.id === targetId);
    if (hit?.tabId == null) throw new Error(`tabIdOf: no tab for target ${targetId} (${page.url()})`);
    return hit.tabId;
  }

  /** What the worker sees as the active tab of the current window: Start's activeTabId. */
  async activeTab() {
    const [tab] = await this.evaluate(() => chrome.tabs.query({ active: true, currentWindow: true }));
    return tab ? { id: tab.id, url: tab.url, windowId: tab.windowId } : null;
  }

  /** The flush alarm ('har-flush') as chrome.alarms reports it, or null. */
  async flushAlarm() {
    return (await this.evaluate(() => chrome.alarms.get('har-flush'))) ?? null;
  }

  /**
   * Make sure the 30-second flush alarm will not fire within `ms`, so a step
   * that leaves entries queued is not raced by it: if it is due sooner, wait
   * for it to fire (its next time moves on) and for the upload it starts.
   */
  async alarmClearOf(ms) {
    const alarm = await this.flushAlarm();
    if (!alarm || alarm.scheduledTime - Date.now() >= ms) return alarm;
    const due = alarm.scheduledTime;
    await waitFor(async () => ((await this.flushAlarm())?.scheduledTime ?? Infinity) > due, {
      timeout: ms + 15_000,
      what: 'the flush alarm to fire',
    });
    await this.pushNow({ via: 'message' });
    return this.flushAlarm();
  }
}
