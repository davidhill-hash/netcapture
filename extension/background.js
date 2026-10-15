// Service worker that owns a capture: attaches chrome.debugger to tabs, enables
// the Network domain, writes each finished request to IndexedDB as a HAR entry,
// and POSTs accumulated chunks to /api/ingest. An entry is durable before it is
// uploaded and is deleted only after the server acknowledges its chunk. An
// offscreen document holds a port open so the MV3 worker is not evicted while
// recording. Attach failures are recorded per tab and are not fatal.

import { DEFAULTS, captureConfig, loadConfig, compileMatchers, mergeProjects, pinSettings, selectProject } from './config.js';
import { Capture, fitEntry } from './capture.js';
import { attachDebugger, detachTab, sendCommand, sendCommandWithin } from './cdp.js';
import { Uploader } from './upload.js';
import * as store from './store.js';

const FLUSH_ALARM = 'har-flush';
/** How long Stop waits for response bodies still being read before it detaches anyway. */
const STOP_GRACE_MS = 5_000;
/** How long a tab Chrome detached waits before it is attached again. See onDetach. */
const REATTACH_DELAY_MS = 500;
/** How long Start waits for the tabs to be attached before it goes on without the slow ones. See start(). */
const ATTACH_WAIT_MS = 5_000;

/**
 * Schemes and pages Chrome refuses to let an extension debug. about:blank is
 * not one of them: a tab created at about:blank and navigated afterwards, as
 * automation tools open a new page, is attached before it navigates, so its
 * first load is recorded. A tab showing the netcapture server is not attached
 * either: see attachTab().
 */
const UNATTACHABLE = /^(chrome|devtools|chrome-extension|edge|view-source):|^about:(?!blank(?:[?#]|$))|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/;

let live = null; // { config, capture, uploader, attached:Set, inflight:Set, ... }
let stopped = null; // upload context for a stopped capture's leftovers, see stoppedContext()
let lifecycle = Promise.resolve(); // start() and stop() in turn, see serially()
let stopAsked = new AbortController(); // aborted by each Stop asked for, see unlessStopped()
let flushChain = Promise.resolve();
let flushQueued = false;
let keepalivePort = null;

// ---------------------------------------------------------------------------
// State, mirrored to chrome.storage so the popup can read it without waking
// this worker.
// ---------------------------------------------------------------------------

const EMPTY_STATE = {
  recording: false,
  captureId: null,
  label: '',
  startedAt: null,
  endedAt: null,
  entries: 0,
  bytes: 0,
  uploaded: 0,
  pending: 0,
  seq: 0,
  uploadEnabled: false,
  project: 'default',
  /** The settings the capture started with, which a resume keeps. */
  settings: null,
  /** The tab active when the capture started, the only one recorded when Tabs is set to it. */
  activeTabId: null,
  lastError: null,
  attachErrors: [],
  browseUrl: null,
  /** The capture's `start` op, until the server acknowledges it. See sendStart(). */
  unsentStart: null,
  /** The warning a refused Start showed, which Start clicked again accepts. See keepLeftovers(). */
  discardOffer: null,
};

let stateCache = null;
let persistTimer = null;

async function readState() {
  if (!stateCache) stateCache = { ...EMPTY_STATE, attachErrors: [], ...(await store.getMeta('state', {})) };
  return stateCache;
}

/**
 * Update the state the popup and the resume path read.
 *
 * Counters move once per request, too often to write IndexedDB, chrome.storage
 * and the toolbar badge each time, so the in-memory object is authoritative and
 * is persisted on a short trailing timer. Pass `now` for anything a restarted
 * worker must not get wrong, such as whether a capture is running. The chunk
 * sequence does not depend on it: see lastSeq().
 */
async function writeState(patch, { now = false } = {}) {
  stateCache = { ...(await readState()), ...patch };
  if (now) return persistState();
  if (!persistTimer) {
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistState().catch((err) => console.warn('[har] persist', String(err)));
    }, 400);
  }
  return stateCache;
}

async function persistState() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const state = stateCache;
  if (!state) return state;
  await store.setMeta('state', state);
  await chrome.storage.local.set({ recorderState: state });
  await paintBadge(state);
  return state;
}

async function paintBadge(state) {
  if (state.recording) {
    const n = state.entries;
    await chrome.action.setBadgeBackgroundColor({ color: '#c0392b' });
    await chrome.action.setBadgeText({ text: n > 9999 ? '10k+' : String(n || 'REC') });
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

// ---------------------------------------------------------------------------
// Keeping the worker alive for the length of the capture
// ---------------------------------------------------------------------------

async function keepaliveOn() {
  try {
    const existing = await chrome.offscreen.hasDocument?.();
    if (existing) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Holds a port open so the recorder is not evicted while a capture is running.',
    });
  } catch (err) {
    // Not fatal. Without it a long idle gap can evict the worker and lose the
    // requests in flight at that moment; finished entries are already durable.
    console.warn('[har] keepalive unavailable:', String(err));
  }
}

async function keepaliveOff() {
  try {
    if (await chrome.offscreen.hasDocument?.()) await chrome.offscreen.closeDocument();
  } catch {
    /* already gone */
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'har-keepalive') return;
  keepalivePort = port;
  port.onDisconnect.addListener(() => {
    keepalivePort = null;
  });
  port.onMessage.addListener(() => port.postMessage({ ok: true }));
});

// ---------------------------------------------------------------------------
// Debugger attach / detach
// ---------------------------------------------------------------------------

/**
 * Set a tab, or a frame or worker auto-attached in it, up for recording.
 *
 * Without a time limit (see sendCommand in cdp.js): a tab whose page shows a
 * dialog is set up, and recorded, once the dialog is closed. Start waits for
 * it at most ATTACH_WAIT_MS, and Stop's detach fails what is still waiting.
 */
async function enableDomains(target) {
  await sendCommand(target, 'Network.enable', {
    maxTotalBufferSize: 200 * 1024 * 1024,
    maxResourceBufferSize: 32 * 1024 * 1024,
    maxPostDataSize: live?.config.maxPostBytes ?? DEFAULTS.maxPostBytes,
  });
  await sendCommand(target, 'Page.enable').catch(() => {});
  // Flat auto-attach pulls in out-of-process iframes and dedicated/service
  // workers, whose traffic a plain per-tab attach misses. A popup or a tab
  // the page opens does not come through it: Chrome reports it as a tab of
  // its own, attached from tabs.onCreated.
  await sendCommand(target, 'Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  }).catch(() => {});
}

async function attachTab(tabId, url) {
  const ctx = live;
  // Not while stopping: stop() has detached, or is about to, and nothing
  // detaches a tab attached after that, so it would stay under the debugger.
  if (!ctx || ctx.stopping) return;
  // Nothing on the netcapture server's origin is recorded (see
  // Capture.onServer): its web UI sends the secret with every request. A tab
  // showing it is treated as one Chrome would not let the extension debug,
  // and a recorded tab that goes there is let go. The tab events attach it
  // again once it loads a page elsewhere.
  if (url && ctx.capture.onServer(url)) return letGo(ctx, tabId);
  if (ctx.attached.has(tabId) || ctx.refused.has(tabId)) return;
  // Chrome detached it a moment ago, and it is attached again when the wait is over.
  if (ctx.reattach.has(tabId)) return;
  if (url && UNATTACHABLE.test(url)) return;
  // The same holds for an attach still under way when Stop began: Stop's
  // detach may have come before Chrome carried it out. Undone here instead.
  const undoneByStop = async () => {
    if (!ctx.stopping && live === ctx) return false;
    await detachTab(tabId);
    return true;
  };
  let refusal = null;
  try {
    await attachDebugger({ tabId }).catch((err) => {
      refusal = err;
    });
    if (await undoneByStop()) return;
    if (!refusal) ctx.attached.add(tabId);
    // A refusal can still mean the tab is ours. Chrome refuses a second attach
    // from the same extension ("Another debugger is already attached"), and a
    // session belongs to the extension, not to the worker: a worker restarted
    // mid-capture meets the refusal on every tab its predecessor attached, and
    // so does a tab event racing another attach of the same tab. Commands
    // reach only this extension's sessions, so if enabling the domains works,
    // the tab is ours and is tracked for Stop to detach.
    await enableDomains({ tabId });
    if (await undoneByStop()) return;
    ctx.attached.add(tabId);
    // Refused on an earlier page, recorded now: the reason no longer applies.
    const listed = ctx.attachErrors.findIndex((e) => e.tabId === tabId);
    if (listed !== -1) {
      ctx.attachErrors.splice(listed, 1);
      await writeState({ attachErrors: ctx.attachErrors.slice(-10) });
    }
    // A tab can go to the server while it is being attached, and its tab
    // event then finds it not attached yet, with nothing to let go of.
    if (ctx.capture.serverOrigin) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && ctx.capture.onServer(tab.pendingUrl || tab.url)) await letGo(ctx, tabId);
    }
  } catch (err) {
    // Stop's detach fails a command still waiting for an answer ("Detached
    // while handling command."). That is Stop at work, not a tab Chrome
    // refused, so it is not reported.
    if (await undoneByStop()) return;
    // After a refusal the domains fail as "not attached", and the refusal is
    // the reason worth showing. Reported once per tab rather than retried in
    // a loop.
    const failure = refusal || err;
    const message = String(failure.message || failure);
    if (!ctx.attachErrors.some((e) => e.tabId === tabId)) {
      ctx.attachErrors.push({ tabId, url, message });
      await writeState({ attachErrors: ctx.attachErrors.slice(-10) });
    }
  }
}

/**
 * Stop recording a tab that shows the netcapture server (see attachTab()).
 * Detached whether this worker tracked it or not, as at Stop, since a session
 * a restarted worker inherited is the extension's all the same. Not reported:
 * the tab is left out on purpose.
 */
async function letGo(ctx, tabId) {
  ctx.attached.delete(tabId);
  await detachTab(tabId);
}

/**
 * Detach every tab this extension may hold a session on, not only those this
 * worker tracked: sessions belong to the extension, so a worker restarted
 * mid-capture inherits its predecessor's and adopts each only when it reaches
 * that tab. Detaching a tab the extension does not hold just fails.
 *
 * Returns the tracked tabs Chrome would not detach, with its reason. Such a
 * session stays, banner and all, so Stop reports it rather than forgetting it.
 */
async function detachAll() {
  if (!live) return [];
  const tabs = await chrome.tabs.query({});
  const tabIds = new Set(live.attached);
  for (const tab of tabs) if (tab.id != null) tabIds.add(tab.id);
  const stuck = [];
  for (const tabId of tabIds) {
    const message = await detachTab(tabId);
    if (message && live.attached.has(tabId) && !/not attached/i.test(message)) {
      stuck.push({ tabId, url: tabs.find((t) => t.id === tabId)?.url, message });
    }
  }
  live.attached.clear();
  return stuck;
}

async function attachEverything() {
  const tabs = await chrome.tabs.query({});
  const wanted =
    live.config.scope === 'active-tab' && live.activeTabId != null
      ? tabs.filter((t) => t.id === live.activeTabId)
      : tabs;
  // All at once. Chrome answers no command on a tab whose page shows a
  // dialog (alert(), confirm(), a leave-page prompt) or is stuck in a script,
  // until it is free, and one at a time such a tab held up every tab after it.
  await Promise.allSettled(wanted.filter((tab) => tab.id != null).map((tab) => attachTab(tab.id, tab.url)));
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!live || !live.capture || live.stopping) return;
  // Auto-attached child targets need the Network domain enabled themselves.
  if (method === 'Target.attachedToTarget' && params?.sessionId) {
    // A worker or frame of the netcapture server in a recorded page is let go
    // as a tab showing the server is (see attachTab()). Chrome attaches an
    // out-of-process frame before it has loaded anything, with no URL, so a
    // frame that shows the server only afterwards stays attached: the capture
    // leaves out everything it loads (see Capture.onServer), and records the
    // next page it loads elsewhere.
    if (live.capture.onServer(params.targetInfo?.url)) {
      // A late answer is of no use: Chrome lets go of the target either way.
      sendCommandWithin(source, 'Target.detachFromTarget', { sessionId: params.sessionId }).catch(() => {});
      return;
    }
    enableDomains({ tabId: source.tabId, sessionId: params.sessionId }).catch(() => {});
    return;
  }
  // A recorded tab that commits a page of the server is let go, should no tab
  // event have said so first. The capture leaves out what it sends meanwhile.
  if (
    method === 'Page.frameNavigated' &&
    !source.sessionId &&
    !params?.frame?.parentId &&
    live.capture.onServer(params?.frame?.url)
  ) {
    letGo(live, source.tabId).catch(() => {});
  }
  // Not serialised: every handler that mutates a request runs synchronously
  // up to its first await, and a request is marked ended before its body is
  // fetched, so events cannot race. Queueing them behind one chain would let
  // a single slow getResponseBody stall every other request.
  const done = live.capture
    .handleEvent(source, method, params)
    .catch((err) => console.warn('[har] event failed', method, String(err)));
  live.inflight.add(done);
  done.finally(() => live?.inflight.delete(done));
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const ctx = live;
  // stop() detaches, so re-attaching during a stop would loop.
  if (!ctx || ctx.stopping || source.tabId == null) return;
  const tabId = source.tabId;
  ctx.attached.delete(tabId);
  if (reason === 'canceled_by_user') {
    // The user cancelled the "started debugging this browser" banner. DevTools
    // does not cause this: it attaches alongside the extension.
    ctx.refused.add(tabId);
    return;
  }
  // Chrome detaches a tab that gains something this extension may not debug,
  // such as another extension's frame (password managers inject them) or a
  // chrome:// page. Attached again at once, while that is still loading, the
  // attach went through but either kept the frame from loading or left a
  // session whose every command Chrome refused, so bodies were lost, nothing
  // was reported and Stop could not detach it. A moment later Chrome refuses
  // the attach cleanly, which is reported, or the tab is attachable again.
  // Tab events in between wait for this rather than attaching at once.
  clearTimeout(ctx.reattach.get(tabId));
  ctx.reattach.set(
    tabId,
    setTimeout(async () => {
      ctx.reattach.delete(tabId);
      // The page it is going to: at a detach caused by a navigation to a
      // chrome:// page, the tab can still report the page it left as its url.
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab) await attachTab(tab.id, tab.pendingUrl || tab.url);
    }, REATTACH_DELAY_MS),
  );
});

chrome.tabs.onCreated.addListener((tab) => {
  if (live && live.config.scope === 'all-tabs' && tab.id != null) attachTab(tab.id, tab.pendingUrl || tab.url);
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!live || info.status !== 'loading') return;
  // With Tabs set to the active tab, that tab only. Chrome detaches it on a
  // chrome:// page or when it gains another extension's frame, and the
  // attach after a detach skips or is refused there, so a page it loads
  // later is the next chance to record it again.
  if (live.config.scope === 'all-tabs' || tabId === live.activeTabId) attachTab(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!live) return;
  live.attached.delete(tabId);
  live.refused.delete(tabId);
  clearTimeout(live.reattach.get(tabId));
  live.reattach.delete(tabId);
});

// ---------------------------------------------------------------------------
// Capture lifecycle
// ---------------------------------------------------------------------------

/**
 * Run start() and stop() one at a time, in the order they were asked for.
 *
 * Both take many awaits. A worker restarted mid-capture resumes it first,
 * and `live` is set only some way into start(): a Stop handled before that
 * found no capture, was answered with the stored state (still recording) and
 * dropped, and one handled after it ran alongside the resume, which went on
 * attaching tabs and set the flush alarm again after Stop had cleared it.
 */
function serially(fn) {
  const run = lifecycle.then(fn);
  lifecycle = run.catch(() => {});
  return run;
}

/**
 * Run `work()` and wait for it, unless a Stop is asked for meanwhile, or was
 * already. `signal` is stopAsked's when the Start or resume was asked for.
 *
 * Stop waits for the Start or resume ahead of it (see serially()), and those
 * wait on the server, each request up to its timeout (see upload.js), and on
 * the tabs being attached, which a tab that does not answer holds up (see
 * attachEverything()). The tabs stayed attached all the while, and for good
 * when the server never answered, before requests had a timeout. The work
 * goes on after Stop is asked for, and Stop's own upload waits for it in the
 * flush chain, but Stop detaches the tabs first, which also fails a command
 * still waiting on a tab.
 */
async function unlessStopped(signal, work) {
  if (signal?.aborted) return;
  const running = work();
  if (!signal) return running;
  await new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
    running.then(resolve, reject);
  });
}

/** Wait for `promise`, but no longer than `ms`. */
async function waitAtMost(ms, promise) {
  let timer;
  try {
    await Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function newCaptureId(label) {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const slug = (label || 'capture')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'capture';
  return `${stamp}-${slug}`;
}

function urlFilter(config) {
  const include = compileMatchers(config.includeUrls);
  const exclude = compileMatchers(config.excludeUrls);
  return (url) => {
    if (!url) return false;
    if (exclude.some((m) => m(url))) return false;
    if (include.length && !include.some((m) => m(url))) return false;
    return true;
  };
}

async function start({ label, project = null, windowId = null, resume = null, stopSignal = null }) {
  if (live) return readState();
  // Checked before anything else, so a refused Start changes nothing.
  if (!resume) {
    const refused = await keepLeftovers();
    if (refused) return refused;
  }

  // The project and the settings are fixed here, and a resume takes them from
  // the state rather than from storage. Chunks are addressed by (project,
  // captureId), so switching project mid-capture would strand everything
  // already uploaded under the old name, and settings saved mid-capture would
  // otherwise take effect only if the worker happened to restart. The popup
  // passes the picked project in rather than relying on storage having
  // settled first.
  const config = captureConfig(await loadConfig(), { project, resume });
  if (!resume) await selectProject(config.project);
  // A resume continues a capture after the worker was evicted, so the entries
  // already in the database belong to it and must not be cleared. Otherwise
  // anything still queued was uploaded by keepLeftovers(), or the user chose
  // to discard it.
  if (!resume) await store.clearAll();

  const captureId = resume ? resume.captureId : newCaptureId(label);
  const uploader = new Uploader(config);
  // The active tab of the window whose popup asked for Start, or of the last
  // focused window when the request names none.
  const inWindow = Number.isInteger(windowId) ? { windowId } : { currentWindow: true };
  const activeTab = (await chrome.tabs.query({ active: true, ...inWindow }))[0];
  // A resume keeps recording the tab that was active when the capture
  // started. Tab ids do not survive a browser restart, so when that tab is
  // gone it falls back to the active one.
  const startTab =
    resume?.activeTabId != null ? await chrome.tabs.get(resume.activeTabId).catch(() => null) : null;

  live = {
    config,
    uploader,
    attached: new Set(),
    refused: new Set(),
    /** Tabs Chrome detached, by the timer that attaches them again. */
    reattach: new Map(),
    /**
     * Tabs Chrome would not let this capture record, as the popup lists them.
     * A resume goes on with the list its predecessor left in the state, so
     * that a tab recorded since drops off it, and a new refusal does not
     * replace it.
     */
    attachErrors: [...(resume?.attachErrors ?? [])],
    activeTabId: startTab?.id ?? activeTab?.id ?? null,
    /** Handlers still resolving, so stop() can wait for them. */
    inflight: new Set(),
    /** Serialises IndexedDB writes, which must stay ordered. */
    writes: Promise.resolve(),
    pendingBytes: 0,
    /**
     * Largest batch this server will accept, in bytes.
     *
     * Starts at the configured flush size, is lowered to whatever the server
     * advertises at handshake, and is halved again on a 413. It only shrinks
     * within a capture; growing it back would rediscover the same limit.
     */
    maxBatchBytes: config.flushBytes,
    stopping: false,
    capture: null,
  };

  live.capture = new Capture({
    config,
    matches: urlFilter(config),
    // Body reads, without a time limit: a body Chrome hands over late, after
    // a dialog the page showed, is still kept. Nothing waits for them but
    // Stop, which waits at most STOP_GRACE_MS (see sendCommand in cdp.js).
    send: sendCommand,
    onEntry: (entry) => {
      // Estimated from the body sizes plus a fixed allowance for headers. This
      // runs once per request, and serialising a large entry only to measure it
      // is more expensive than the write itself.
      live.pendingBytes +=
        (entry.response?.content?.size || 0) + (entry.request?.postData?.text?.length || 0) + 2048;
      live.writes = live.writes.then(async () => {
        await store.appendEntry(entry);
        const state = await writeState({
          entries: live.capture.stats.entries,
          bytes: live.capture.stats.bytes,
        });
        if (state.entries % config.flushEntries === 0 || live.pendingBytes >= config.flushBytes) {
          flushSoon();
        }
      });
    },
    onPage: (page) => {
      live.writes = live.writes.then(() => store.appendPage(page));
    },
  });

  if (resume) {
    live.capture.stats.entries = resume.entries || 0;
    live.capture.stats.bytes = resume.bytes || 0;
  }

  // What a resume needs to carry on as this capture started. Rewriting it on a
  // resume changes nothing, except for a capture begun by 1.0.0, which saved
  // none, or one whose tab did not survive a browser restart: what it resumed
  // with is then kept for any later restart.
  const pinned = { settings: pinSettings(config), activeTabId: live.activeTabId };
  const startedAt = Date.now();
  await writeState(
    resume
      ? { recording: true, captureId, uploadEnabled: uploader.enabled, ...pinned }
      : {
          ...EMPTY_STATE,
          recording: true,
          captureId,
          label: label || '',
          startedAt,
          uploadEnabled: uploader.enabled,
          project: config.project,
          ...pinned,
          attachErrors: [],
          unsentStart: uploader.enabled
            ? {
                captureId,
                label: label || '',
                startedAt: new Date(startedAt).toISOString(),
                userAgent: navigator.userAgent,
                scope: config.scope,
                bodies: config.bodies,
                redacted: Boolean(config.redactSecrets),
              }
            : null,
        },
    // Written through immediately: this is what tells the next worker that a
    // capture is in progress if this one is evicted.
    { now: true },
  );

  await keepaliveOn();
  // A tab whose page does not answer is attached when it does, and is not
  // waited for: Start, and the Stop or Push now queued behind it, would
  // otherwise wait until its dialog was closed. Stop detaches it meanwhile.
  await unlessStopped(stopSignal, () => waitAtMost(ATTACH_WAIT_MS, attachEverything()));
  await chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 0.5 });

  if (uploader.enabled) {
    // Ask what this server accepts before the first chunk goes out, so a
    // self-hosted server is not held to the conservative default limit.
    await unlessStopped(stopSignal, () => uploader.handshake());
    live.maxBatchBytes = Math.min(config.flushBytes, uploader.maxChunkBytes);
    if (uploader.protocolMismatch) await writeState({ lastError: uploader.protocolMismatch });
    if (uploader.browseUrl) await writeState({ browseUrl: uploader.browseUrl });
  }

  // Sends the capture's start. A resumed capture's went out before, or goes
  // with its next upload, as does that of a capture Stop is waiting for.
  if (uploader.enabled && !resume) await unlessStopped(stopSignal, () => flush());

  return readState();
}

/**
 * Before a new capture clears the queue, upload what a stopped capture left in
 * it to that capture, and refuse to start if that fails.
 *
 * Returns the state to answer Start with when refusing, or null to go ahead.
 * Discarding the entries is left to the user: Start clicked again on the
 * warning a refused Start showed goes ahead and clears them. Push now and
 * Save .har show the same warning, but a Start after them has not been
 * refused yet, so it reports the entries first.
 */
async function keepLeftovers() {
  const prev = await readState();
  const shown = prev.lastError;
  const flushed = await flush({ final: true });
  const left = await store.counts();
  if (!prev.uploadEnabled || !prev.captureId) return null;
  if (!left.entries && !left.pages) {
    // All uploaded. A finish that failed afterwards (a 404 means the server
    // has no such capture, so it will not list what was just sent) would be
    // cleared unseen by the new capture's state, so Start shows it once
    // instead, and goes ahead when clicked again on it. A capture whose start
    // has not got through yet tries again each time, and can fail again.
    if (!flushed?.finishError) return null;
    const failed = `The requests left from ${prev.captureId} were uploaded, but finishing that capture failed: ${flushed.finishError}. Start again to begin a new capture.`;
    if (shown === failed) return null;
    return writeState({ lastError: failed }, { now: true });
  }
  const warning = leftoversWarning(prev, left);
  // Still showing, and for the same entries: the count is part of the text.
  if (shown === warning && prev.discardOffer === warning) return null;
  return writeState({ lastError: warning, discardOffer: warning }, { now: true });
}

/** What the popup says about a stopped capture's entries still queued. */
function leftoversWarning(state, left) {
  const what = left.entries ? `${left.entries} request${left.entries === 1 ? '' : 's'}` : 'Page details';
  return keptProject(state)
    ? `${what} from ${state.captureId} could not be uploaded. Push now to retry, Save .har to keep them, or Start again to discard them.`
    : `${what} from ${state.captureId} cannot be uploaded, because the version that recorded them did not keep their project. Save .har to keep them, or Start again to discard them.`;
}

/**
 * Whether the state's project is reliably the stopped capture's own.
 *
 * Only start() writes it now. 1.0.0 also wrote it whenever a project was
 * picked in the popup, which is the usual thing to do between Stop and Start,
 * so a capture 1.0.0 stopped may carry the next capture's project instead.
 * Its leftovers sent there would be filed under a capture that does not
 * exist, and dropped locally once the server took them. Such a capture is the
 * one kind with no pinned settings, which 1.0.0 did not save.
 */
function keptProject(state) {
  return state.settings != null;
}

/**
 * Upload context for a stopped capture whose entries are still queued.
 *
 * A failed final upload leaves entries behind after Stop. They belong to the
 * capture that recorded them, so Push now, Save .har and the next Start send
 * them there: same id, same project, next seq. The context is kept per
 * capture so that a 413's smaller batch size carries over from one attempt to
 * the next. null when there is nothing to send.
 */
async function stoppedContext() {
  const state = await readState();
  if (state.recording || !state.uploadEnabled || !state.captureId) return null;
  const left = await store.counts();
  // A capture whose start never got through has something to send even with
  // nothing queued: the start, then the finish the server refused without it.
  if (!left.entries && !left.pages && !state.unsentStart) return null;
  if (!keptProject(state)) {
    // There is no safe project to send them to. They stay queued for Save
    // .har, or for Start to discard, and Push now says why nothing happened.
    await writeState({ lastError: leftoversWarning(state, left) }, { now: true });
    return null;
  }
  // The settings and the project it was recorded with, as for a resume, so its
  // leftovers go to the capture its other chunks went to.
  const config = captureConfig(await loadConfig(), { resume: state });
  const uploader = new Uploader(config);
  if (!uploader.enabled) return null;
  await uploader.handshake();
  if (stopped?.captureId !== state.captureId) {
    stopped = { captureId: state.captureId, pendingBytes: 0, maxBatchBytes: config.flushBytes };
  }
  // Rebuilt each time, so a secret corrected in Settings since is used.
  stopped.config = config;
  stopped.uploader = uploader;
  stopped.maxBatchBytes = Math.min(stopped.maxBatchBytes, uploader.maxChunkBytes);
  return stopped;
}

/**
 * Push whatever is queued, one run at a time.
 *
 * Chained rather than guarded by a boolean so that awaiting the returned
 * promise waits for a run beginning no earlier than this call, which is what
 * stop() needs. A flag would let stop() return mid-batch and orphan the
 * entries queued behind it. Resolves to what that run returned.
 */
function flush(opts = {}) {
  flushChain = flushChain
    .then(() => runFlush(opts))
    .catch((err) => console.warn('[har] flush', String(err)));
  return flushChain;
}

/**
 * Coalescing variant for the per-entry path and the flush alarm: nothing is
 * queued while a run it queued has not finished. Entries recorded meanwhile
 * go with the next one.
 *
 * The alarm queued a run every 30 seconds whatever the last one was doing.
 * Against a server that does not answer, a run takes its requests' timeouts
 * in full, a minute or more, so the queue grew for as long as the server did
 * not answer, and Stop's final upload, Push now and the next Start waited
 * behind every run in it.
 */
function flushSoon() {
  if (flushQueued) return;
  flushQueued = true;
  flush().finally(() => {
    flushQueued = false;
  });
}

/**
 * The seq of the last chunk the server acknowledged.
 *
 * Read from IndexedDB, where it is committed with the deletion of the batch it
 * numbered, rather than from the state: a restart, or a failure after the
 * deletion, can leave the state one chunk behind, and reusing a seq replaces
 * that chunk on the server. A capture with no chunk yet has no stored seq, and
 * neither does one begun by 1.0.0, which kept it only in the state.
 */
async function lastSeq(state) {
  return store.getMeta('seq', state.seq);
}

/**
 * Send the capture's `start` if the server has not acknowledged one.
 *
 * It is sent once when the capture starts, and a failure there, such as the
 * server being down, used to be final. The server accepts chunks without it,
 * but does not list the capture, and refuses its finish as unknown, so the
 * uploaded entries could not be read at all. It is therefore sent again
 * before every upload until it gets through, which the protocol allows:
 * a repeated start leaves the chunks alone. A failure is shown but does not
 * hold the chunks back.
 */
async function sendStart(ctx) {
  const state = await readState();
  const op = state.unsentStart;
  if (!op || op.captureId !== state.captureId) return;
  try {
    await ctx.uploader.start(op);
    await writeState({ unsentStart: null }, { now: true });
  } catch (err) {
    await writeState({ lastError: `start: ${String(err.message || err)}` }, { now: true });
  }
}

/** How many uploads one flush makes after a 413 before leaving the rest to the next. */
const TOO_LARGE_RETRIES = 8;

/**
 * Upload what is queued, as uploadQueued() does, retrying at once after a
 * 413 that made the batch smaller or cut its entry down.
 *
 * A 413 leaves a smaller retry queued, and the next attempt used to be the
 * next flush. That is the next alarm tick while recording, but Stop clears
 * the alarm before its final flush, so after Stop the cut entry stayed
 * queued, unsent and missing from the server, until Push now, and Push now
 * took one click per 413. Bounded, so a server that refuses everything does
 * not hold the flush chain.
 */
async function runFlush(opts = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const result = await uploadQueued(opts);
    if (!result?.tooLarge || attempt >= TOO_LARGE_RETRIES) return result;
  }
}

async function uploadQueued({ final = false } = {}) {
  const ctx = live ?? (await stoppedContext());
  if (!ctx || !ctx.uploader.enabled) return;

  let batch = null;
  let sent = null; // the captureId and seq the batch went out under
  try {
    await sendStart(ctx);
    for (;;) {
      const state = await readState();
      const seq = (await lastSeq(state)) + 1;
      // maxBatchBytes is the whole chunk, as the server counts it, so the
      // batch has what the envelope leaves.
      batch = await store.peekBatch({
        maxEntries: ctx.config.flushEntries,
        maxBytes: ctx.maxBatchBytes - ctx.uploader.chunkOverhead(state.captureId, seq),
      });
      if (!batch.entries.length && !batch.pages.length) {
        // A stopped capture's leftovers are all uploaded now. The finish sent
        // at Stop did not count them, or never arrived, so send it again:
        // finish merges into the metadata, so repeating it is safe.
        if (ctx !== live) {
          try {
            await ctx.uploader.finish(state.captureId, {
              endedAt: new Date(state.endedAt ?? Date.now()).toISOString(),
              entries: state.uploaded,
              chunks: await lastSeq(state),
            });
          } catch (err) {
            const finishError = String(err.message || err);
            await writeState({ lastError: `finish: ${finishError}` });
            // Returned for keepLeftovers(), which must not let Start clear it.
            return { finishError };
          }
        }
        break;
      }

      sent = { captureId: state.captureId, seq };
      await ctx.uploader.chunk(state.captureId, seq, batch.entries, batch.pages);
      // The local copy is dropped only after the server acknowledged the chunk,
      // and in the same transaction that records its seq as used.
      await store.dropBatch(batch.keys, batch.pageKeys, seq);
      ctx.pendingBytes = Math.max(0, ctx.pendingBytes - batch.bytes);
      await writeState(
        {
          seq,
          uploaded: state.uploaded + batch.entries.length,
          pending: (await store.counts()).entries,
          lastError: null,
        },
        { now: true },
      );
      if (!final && batch.entries.length < ctx.config.flushEntries) break;
    }
  } catch (err) {
    // A 413 means the batch itself is too large, so retrying it unchanged would
    // fail forever.
    if (err?.tooBig) {
      const halved = () =>
        Math.max(64_000, Math.min(ctx.uploader.maxChunkBytes, Math.floor(ctx.maxBatchBytes / 2)));
      if (batch?.entries.length === 1) {
        // A batch of one is refused for its entry's own size, and peekBatch
        // always takes the oldest entry, so a smaller batch cannot help: the
        // entry would be refused forever and hold up the queue. A copy cut
        // down to fit is stored in its place instead, and the batch size is
        // not halved, since it was not the cause. A server's 413 says what it
        // accepts, so the copy keeps everything up to that, less the rest of
        // the chunk; pages recorded before the retry can still tip it over,
        // and the next 413 then cuts it again. A proxy's 413 says nothing, so
        // the copy is cut to half the batch size, halving on each further 413.
        let room;
        if (err.maxChunkBytes) {
          ctx.maxBatchBytes = Math.min(ctx.maxBatchBytes, err.maxChunkBytes);
          room = err.maxChunkBytes - ctx.uploader.chunkOverhead(sent.captureId, sent.seq, batch.pages);
        } else {
          ctx.maxBatchBytes = halved();
          room = ctx.maxBatchBytes;
        }
        await store.replaceEntry(batch.keys[0], fitEntry(batch.entries[0], room));
      } else {
        // Halve the limit, and the retry sends a smaller batch.
        ctx.maxBatchBytes = halved();
      }
    }
    // Nothing was deleted, so the same entries go out again: at once after a
    // 413 (see runFlush), otherwise on the next tick.
    await writeState(
      { lastError: String(err.message || err), pending: (await store.counts()).entries },
      { now: true },
    );
    if (err?.tooBig) return { tooLarge: true };
  }
}

async function stop() {
  if (!live) return readState();
  const ctx = live;
  ctx.stopping = true;
  // What a socket still open now is taken to have lasted until.
  const endedAt = Date.now();

  await chrome.alarms.clear(FLUSH_ALARM);
  for (const timer of ctx.reattach.values()) clearTimeout(timer);
  ctx.reattach.clear();
  // Detaching fails every command still waiting for an answer ("Detached while
  // handling command."), so handlers still reading a body when Stop was clicked
  // get time to finish while the debugger is attached. The wait is bounded so
  // that a page which never answers cannot hold Stop up: detaching then fails
  // what is left, and those entries are kept without their body. The set is
  // complete, because events are ignored once `stopping` is set.
  const settled = Promise.allSettled([...ctx.inflight]);
  await waitAtMost(STOP_GRACE_MS, settled);
  const stuck = await detachAll();
  await settled;
  await ctx.capture.drain({ endedAt });
  await ctx.writes.catch(() => {});
  await flush({ final: true });

  const state = await readState();
  if (ctx.uploader.enabled) {
    await ctx.uploader
      .finish(state.captureId, {
        endedAt: new Date().toISOString(),
        entries: state.uploaded,
        chunks: await lastSeq(state),
      })
      .catch((err) => writeState({ lastError: `finish: ${String(err.message || err)}` }));
  }

  live = null;
  await keepaliveOff();
  const pending = (await store.counts()).entries;
  const end = { recording: false, endedAt: Date.now(), pending };
  if (stuck.length) {
    const tabs = stuck.map((t) => `${t.url || `tab ${t.tabId}`}: ${t.message}`).join('; ');
    const said = `${stuck.length} tab${stuck.length > 1 ? 's' : ''} could not be detached, and may still show the debugging banner until closed (${tabs}).`;
    end.lastError = [said, (await readState()).lastError].filter(Boolean).join(' ');
  }
  return writeState(end, { now: true });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FLUSH_ALARM) flushSoon();
});

// ---------------------------------------------------------------------------
// Local HAR, for when no server is configured or the server is unreachable
// ---------------------------------------------------------------------------

async function buildLocalHar() {
  const state = await readState();
  const { entries, pages } = await store.readAll();
  const byId = new Map();
  for (const page of pages) byId.set(page.id, page);
  return {
    log: {
      version: '1.2',
      creator: { name: 'netcapture', version: chrome.runtime.getManifest().version },
      browser: { name: 'Chrome', version: navigator.userAgent },
      pages: [...byId.values()].map(({ _tabId, _startTs, ...page }) => page),
      entries: entries.sort((a, b) => String(a.startedDateTime).localeCompare(String(b.startedDateTime))),
      _capture: {
      id: state.captureId,
      project: state.project,
      label: state.label,
      startedAt: state.startedAt,
    },
    },
  };
}

async function downloadLocal() {
  const har = await buildLocalHar();
  const state = await readState();
  // A data URL is the only route to chrome.downloads from an MV3 service
  // worker: URL.createObjectURL is not available there.
  const json = JSON.stringify(har);
  const url = `data:application/json;base64,${bytesToBase64(new TextEncoder().encode(json))}`;
  await chrome.downloads.download({
    url,
    filename: `${state.captureId || 'capture'}.har`,
    saveAs: true,
  });
  return { entries: har.log.entries.length };
}

function bytesToBase64(bytes) {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

// ---------------------------------------------------------------------------
// Messages from the popup and options page
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'status': {
        const state = await readState();
        return { ...state, pending: (await store.counts()).entries };
      }
      case 'start': {
        const stopSignal = stopAsked.signal;
        return serially(() => start({ label: msg.label, project: msg.project, windowId: msg.windowId, stopSignal }));
      }
      case 'setProject': {
        // Refused while recording because start() pins the project.
        if (live) return { error: 'stop the current capture before switching project' };
        // Only the setting changes. state.project stays the last capture's
        // project, which its leftovers are uploaded to and saved under (see
        // stoppedContext()), and picking the next project between Stop and
        // Start is the usual order. start() writes the new capture's project,
        // and the popup shows the setting while idle.
        const project = await selectProject(msg.project);
        return { project };
      }
      case 'projects': {
        const config = await loadConfig();
        const known = await mergeProjects(await new Uploader(config).projects());
        return { project: config.project, projects: known.length ? known : [config.project] };
      }
      case 'stop':
        // A Start or resume ahead of it stops waiting on the server.
        stopAsked.abort();
        stopAsked = new AbortController();
        return serially(stop);
      case 'flush':
        // After a resume or a Stop under way, so it flushes what they leave.
        await lifecycle;
        await flush({ final: true });
        return readState();
      case 'download':
        return downloadLocal();
      default:
        return { error: 'unknown message' };
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ error: String(err.message || err) }));
  return true; // async response
});

// If the worker was evicted during a capture, resume it: the stored entries are
// intact and the tabs are re-attached. Queued before any message can be
// handled, so a Start or Stop that woke this worker waits for it.
{
  const stopSignal = stopAsked.signal;
  serially(async () => {
    const state = await readState();
    if (state.recording && !live) await start({ label: state.label, resume: state, stopSignal });
  }).catch((err) => console.warn('[har] resume failed', String(err)));
}
