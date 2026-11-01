// Service worker that owns a capture: attaches chrome.debugger to tabs, enables
// the Network domain, writes each finished request to IndexedDB as a HAR entry,
// and POSTs accumulated chunks to /api/ingest. An entry is durable before it is
// uploaded and is deleted only after the server acknowledges its chunk. An
// offscreen document holds a port open so the MV3 worker is not evicted while
// recording. Attach failures are recorded per tab and are not fatal.
//
// Each capture's queue is its own (see store.js), so what a stopped capture
// could not upload waits for its own upload, to the server and project it was
// recorded for, while the next capture records: the drain sends it, from the
// flush alarm, and Push now (see drain()).
//
// With Actions on, the same debugger events also make page activity: page.js
// turns navigations, dialogs and tabs into events, which are queued beside
// the entries and go with the chunks to a server that keeps them (the events
// feature), and stay in this browser, for Save .har, otherwise. The page
// agent, a content script registered while such a capture records (see
// page/agent.js), adds what a person does on the page: clicks, submits, keys,
// scrolls, what is typed or chosen, files and drags, on the page sites only,
// and the live values of the fields being edited, with which the capture
// masks credentials wherever a request sends them.

import { captureConfig, loadConfig, compileMatchers, maskNoticeAfterInstall, mergeProjects, pinSettings, selectProject } from './config.js';
import { POST_LIMIT, fullBodies, normalizePages, pageIgnoreList, recordsPageActivity, resolvePolicy, siteOf, usesBlobs } from './policy.js';
import { MAX_BATCH_EVENTS, byteSize } from './batch.js';
import { BATCH_BLOB_BYTES, BLOB_OP_MARGIN, BLOB_UPLOADS, HAVE_MAX, LOCAL_BLOBS_MAX, blobOpBytes, blobPlan, inlined, referenceDigest, referencesOf, sha256, toReferences, withoutBlobs, withoutEventBlobs } from './blobs.js';
import { BodyBudget, Capture, MASK_RULES, SEGMENTS, fitEntry } from './capture.js';
import { ACTIVITY_EVENTS, ActivityRecorder } from './activity.js';
import { attachDebugger, detachTab, sendCommand, sendCommandWithin } from './cdp.js';
import { ValueLinker } from './links.js';
import { PAGE_EVENTS, PageRecorder, fitEvent, newBoot } from './page.js';
import { AssetsMap, SCREENSHOT_LIMITS, SnapshotRecorder, isAsset, maskMarkup, screenshotParams } from './snapshots.js';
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
 * How long a Start with no current word from its server on where it shows
 * snapshots waits for the server's answer before it attaches anything. See
 * start().
 */
const VIEW_ORIGIN_WAIT_MS = 3_000;
/**
 * How the drain is paced. `runMs` is how long one run goes on starting
 * uploads: each request keeps its own time limit (see upload.js), and the
 * next alarm goes on where it stopped. See drain(). Exported for the tests.
 */
export const DRAIN = { runMs: 4 * 60_000 };
/**
 * How long the drain waits to try a capture again after a failed attempt:
 * this, doubled after each further failure, up to RETRY_MAX_MS. Chrome
 * fires an alarm no sooner than 30 seconds after it is set.
 */
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 15 * 60_000;
/**
 * This worker's boot. Event ids are `<boot>.<n>` (see page.js), so a worker
 * restarted mid-capture never reuses one.
 */
const BOOT = newBoot();
/**
 * How many events waiting call for an upload, and how long the first of
 * them waits at most, in milliseconds. Exported for the tests.
 */
export const EVENTS_FLUSH = { count: 200, ms: 10_000 };
/**
 * The bytes of blobs one batch may refer to that the server may lack, and
 * that call for an upload while waiting (see BATCH_BLOB_BYTES in blobs.js).
 * Exported for the tests.
 */
export const BLOB_BATCH = { bytes: BATCH_BLOB_BYTES };
/**
 * The chrome.storage.session key naming the capture being recorded. Session
 * storage outlives a restart of the service worker, and Chrome clears it
 * when the extension is reloaded or updated, or the browser restarts: a
 * resumed capture that finds its id there was interrupted by a worker
 * restart, and one that does not by a reload (see the gap in start()).
 */
const LIVE_KEY = 'netcaptureRecording';
/**
 * The response bodies this worker holds at once, whichever capture asked for
 * them: from when Chrome is asked for one until its entry is stored (see
 * BODIES_IN_FLIGHT in capture.js).
 */
const bodyBudget = new BodyBudget();

/**
 * Schemes and pages Chrome refuses to let an extension debug. about:blank is
 * not one of them: a tab created at about:blank and navigated afterwards, as
 * automation tools open a new page, is attached before it navigates, so its
 * first load is recorded. A tab showing the netcapture server is not attached
 * either: see attachTab().
 */
const UNATTACHABLE = /^(chrome|devtools|chrome-extension|edge|view-source):|^about:(?!blank(?:[?#]|$))|^https:\/\/chromewebstore\.google\.com|^https:\/\/chrome\.google\.com\/webstore/;

let live = null; // { captureId, config, ctx, capture, attached:Set, inflight:Set, ... }
let lifecycle = Promise.resolve(); // start() and stop() in turn, see serially()
let stopAsked = new AbortController(); // aborted by each Stop asked for, see unlessStopped()
let keepalivePort = null;

/**
 * chrome.storage.local closed to content scripts, at every worker start.
 * It holds the ingest secret, with which every capture on the server can
 * be read, and Chrome lets an extension's content scripts read it unless
 * told otherwise. With Actions on, the page agent is a content script in
 * every renderer, so a page that took over its renderer could read it as
 * the extension. Resolves to whether Chrome closed it: the agent is
 * registered only once it has (see registerAgent()).
 */
const storageClosed = Promise.resolve()
  .then(() => chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }))
  .then(
    () => true,
    (err) => {
      console.warn('[har] storage access', String(err));
      return false;
    },
  );

// ---------------------------------------------------------------------------
// State, mirrored to chrome.storage so the popup can read it without waking
// this worker. It describes the capture the popup shows: the one recording,
// or the last one stopped.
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
  /** Page activity recorded, as events (see page.js). */
  events: 0,
  /** Value links made (see links.js), which a resume counts on from, so that a capture's cap holds across restarts. */
  links: 0,
  /** Outlines recorded (see page.js), which a resume counts on from, for the same reason. */
  outlines: 0,
  /** Snapshots and screenshots recorded (see snapshots.js), which a resume counts on from, for their caps. */
  snapshots: 0,
  screenshots: 0,
  /** Log, and storage and schema, events recorded (see activity.js), which a resume counts on from, for their caps. */
  logs: 0,
  storageEvents: 0,
  uploadEnabled: false,
  project: 'default',
  /** The settings the capture started with, which a resume keeps. */
  settings: null,
  /**
   * What the capture records, pinned once the Start's handshake has
   * answered (see pinPolicy()), for the popup to show. The capture's record
   * keeps the copy a resume reads.
   */
  policy: null,
  /** The tab active when the capture started, the only one recorded when Tabs is set to it. */
  activeTabId: null,
  /** Stop's first phase is under way. See stop(). */
  stopping: false,
  /** Stop's second phase, the drain, is: what the capture left is still to be uploaded. See drain(). */
  draining: false,
  lastError: null,
  /**
   * The tabs Stop could not detach, with Chrome's reason: kept apart from
   * lastError, which the drain's uploads set and clear.
   */
  detachError: null,
  /**
   * What the capture could not keep in this browser, even after its writes
   * were tried again: { entries, bodies, pages, events, error }, how many of
   * each, a body counted when its entry was kept without it, and the last
   * failure, for the popup. See notKept().
   */
  notKept: null,
  /** When the drain tries this capture's upload again, after one that failed. See noteFailure(). */
  retryAt: null,
  attachErrors: [],
  browseUrl: null,
  /**
   * When this worker last wrote the state, at least every 30 seconds while
   * recording: a resumed capture's gap runs from it (see start()).
   */
  aliveAt: null,
};

let stateCache = null;
let persistTimer = null;

async function readState() {
  if (!stateCache) {
    // 1.0.1 kept the capture's unacknowledged start here, and the warning of
    // a refused Start; the start is in the capture's record now (see
    // upgradeFrom1() in store.js), and Start refuses no more.
    const { unsentStart, discardOffer, ...stored } = await store.getMeta('state', {});
    stateCache = { ...EMPTY_STATE, attachErrors: [], ...stored };
  }
  return stateCache;
}

/**
 * Update the state the popup and the resume path read.
 *
 * Counters move once per request, too often to write IndexedDB, chrome.storage
 * and the toolbar badge each time, so the in-memory object is authoritative and
 * is persisted on a short trailing timer. Pass `now` for anything a restarted
 * worker must not get wrong, such as whether a capture is running. The chunk
 * sequence does not depend on it: it is the capture's record's (see
 * store.commitBatch()).
 *
 * `captureId` makes the patch about that capture: it is applied only if the
 * state still shows it when the patch is merged. A stopped capture's upload
 * goes on while the next capture starts, and a check made before an await
 * could otherwise write its counters and errors into the new capture's state.
 * The patch is merged into the state as it is then, not as it was read, so
 * two writes that overlap both land.
 */
async function writeState(patch, { now = false, captureId } = {}) {
  await readState();
  if (captureId !== undefined && stateCache.captureId !== captureId) return stateCache;
  stateCache = { ...stateCache, ...patch };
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
  if (!stateCache) return stateCache;
  stateCache = { ...stateCache, aliveAt: Date.now() };
  const state = stateCache;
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
// Keeping the worker alive while a capture records or drains
// ---------------------------------------------------------------------------

/**
 * Whether the worker is to be kept alive, and the offscreen document open:
 * while a capture is recording or stopping, while a run of the drain is
 * under way or queued (see drainOnce()), and while a Save .har is being made
 * or downloaded, whose file the document holds (see downloadLocal()). A
 * request still waiting for its answer does not keep it alive by itself.
 */
function keepaliveWanted() {
  return Boolean(live) || drainRunning || drainQueued || savesUnderWay > 0;
}

let keepaliveChain = Promise.resolve();

/**
 * Open or close the offscreen document to match keepaliveWanted(), after
 * any change already under way, and resolve once it does.
 *
 * The one place that opens or closes it. A capture's Stop used to close it
 * whatever else needed it, under an earlier capture's drain, and a drain run
 * ending as a Start began could close it after the Start had found it open:
 * the worker was then left to idle out under the drain or the new
 * recording. Changes go one at a time, and whether it is wanted is read
 * after the wait for the document, with nothing awaited before it is closed.
 */
function syncKeepalive() {
  keepaliveChain = keepaliveChain.then(async () => {
    try {
      // A Save .har an earlier worker left downloading is counted first.
      await savesRestored;
      const open = await chrome.offscreen.hasDocument?.();
      if (keepaliveWanted()) {
        if (open) return;
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['WORKERS', 'BLOBS'],
          justification: 'Holds a port open so the recorder is not evicted while a capture is running, and makes the file Save .har downloads.',
        });
      } else if (open) {
        await chrome.offscreen.closeDocument();
      }
    } catch (err) {
      // Not fatal. Without it a long idle gap can evict the worker and lose the
      // requests in flight at that moment; finished entries are already durable.
      console.warn('[har] keepalive:', String(err));
    }
  });
  return keepaliveChain;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === AGENT.port) return agentPort(port);
  if (port.name !== 'har-keepalive') return;
  // Only the offscreen document: a content script may name a port anything.
  if (port.sender?.tab || !fromExtensionPage(port.sender)) return port.disconnect();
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
    maxPostDataSize: live?.config.maxPostBytes ?? POST_LIMIT,
  });
  await sendCommand(target, 'Page.enable').catch(() => {});
  // With Console on, the browser's own messages: what Log.enable replays,
  // logged before the tab was attached, is left out (see
  // ActivityRecorder.onLog()). Not on a tab of another site, whose messages
  // are dropped, as it may come onto the page sites.
  if (live?.activity?.console) {
    live.activity.logEnabled(target);
    await sendCommand(target, 'Log.enable').catch(() => {});
  }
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

/**
 * Attach a tab and record it. `existing` is for a tab open when the capture
 * started, which gets a page of the capture at once, a baseline page, and
 * whose page is recorded as navigate how existing, with Actions on.
 */
async function attachTab(tabId, url, { existing = false } = {}) {
  const ctx = live;
  // Not while stopping: stop() has detached, or is about to, and nothing
  // detaches a tab attached after that, so it would stay under the debugger.
  if (!ctx || ctx.stopping) return;
  // Nothing on the netcapture server's origins is recorded (see
  // Capture.onServer): its web UI sends the secret with every request, and
  // its snapshot viewer shows what earlier captures recorded. A tab showing
  // either is treated as one Chrome would not let the extension debug, and a
  // recorded tab that goes there is let go. The tab events attach it again
  // once it loads a page elsewhere.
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
  // An agent of the tab that says hello meanwhile waits for this, rather
  // than being turned away (see adoption()).
  let settle;
  const attaching = new Promise((resolve) => {
    settle = resolve;
  });
  ctx.attaching.set(tabId, attaching);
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
    // With the URL it shows, for its tab events to be recorded by until the
    // debugger reports its page: a tab a resumed capture takes over, which
    // Start never read, included.
    ctx.page?.track(tabId, url);
    // The frames its page loaded before it was attached, for the agent's
    // actions to name (see PageRecorder.frameOf()). Not waited for.
    if (ctx.agents) ctx.page.learnFrames(tabId);
    if (existing) {
      // Its page loaded before the attach, so no navigation opens one: it
      // gets one now, which navigate how existing then names.
      await ctx.capture.baseline(tabId);
      await ctx.page?.existing(tabId);
    }
    // Refused on an earlier page, recorded now: the reason no longer applies.
    const listed = ctx.attachErrors.findIndex((e) => e.tabId === tabId);
    if (listed !== -1) {
      ctx.attachErrors.splice(listed, 1);
      await writeState({ attachErrors: ctx.attachErrors.slice(-10) }, { captureId: ctx.captureId });
    }
    // A tab can go to the server while it is being attached, and its tab
    // event then finds it not attached yet, with nothing to let go of.
    if (ctx.capture.serverOrigins.size) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && ctx.capture.onServer(tab.pendingUrl || tab.url)) await letGo(ctx, tabId);
    }
    if (ctx.attached.has(tabId)) injectAgent(ctx, tabId, url);
    // A tab open at Start, reloaded when asked to, not waited for.
    if (existing && ctx.attached.has(tabId) && ctx.reloadAtStart) reloadTab(ctx, tabId, url);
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
      // Masked as the capture masks URLs: the state is stored too.
      ctx.attachErrors.push({ tabId, url: url && ctx.capture.maskUrl(url), message });
      await writeState({ attachErrors: ctx.attachErrors.slice(-10) }, { captureId: ctx.captureId });
    }
  } finally {
    if (ctx.attaching.get(tabId) === attaching) ctx.attaching.delete(tabId);
    settle();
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
  // Nor is its page activity, its tab events included, until it is attached again.
  ctx.page?.untrack(tabId);
  disarmTab(ctx, tabId);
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
async function detachAll(attached = live?.attached ?? new Set()) {
  const tabs = await chrome.tabs.query({});
  const tabIds = new Set(attached);
  for (const tab of tabs) if (tab.id != null) tabIds.add(tab.id);
  const stuck = [];
  for (const tabId of tabIds) {
    const message = await detachTab(tabId);
    if (message && attached.has(tabId) && !/not attached/i.test(message)) {
      stuck.push({ tabId, url: tabs.find((t) => t.id === tabId)?.url, message });
    }
  }
  attached.clear();
  return stuck;
}

async function attachEverything({ existing = false } = {}) {
  const tabs = await chrome.tabs.query({});
  const wanted =
    live.config.scope === 'active-tab' && live.activeTabId != null
      ? tabs.filter((t) => t.id === live.activeTabId)
      : tabs;
  // All at once. Chrome answers no command on a tab whose page shows a
  // dialog (alert(), confirm(), a leave-page prompt) or is stuck in a script,
  // until it is free, and one at a time such a tab held up every tab after it.
  await Promise.allSettled(wanted.filter((tab) => tab.id != null).map((tab) => attachTab(tab.id, tab.url, { existing })));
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
    // And on to the capture, which notes what the session is, so that its
    // requests say which frame or worker made them.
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
  // After the capture, which has opened the page a navigation loads by now,
  // for its navigate event to name.
  if (live.page && PAGE_EVENTS.has(method)) {
    const paged = live.page.handleEvent(source, method, params).catch((err) => console.warn('[har] page event failed', method, String(err)));
    live.inflight.add(paged);
    paged.finally(() => live?.inflight.delete(paged));
  }
  // The browser's log, and the Storage domain's word that a page's databases changed.
  if (live.activity && ACTIVITY_EVENTS.has(method)) live.activity.handleEvent(source, method, params).catch((err) => console.warn('[har] activity event failed', method, String(err)));
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const ctx = live;
  // stop() detaches, so re-attaching during a stop would loop.
  if (!ctx || ctx.stopping || source.tabId == null) return;
  const tabId = source.tabId;
  ctx.attached.delete(tabId);
  // Its frames' and workers' sessions went with it.
  ctx.capture?.forgetTab(tabId);
  if (reason === 'canceled_by_user') {
    // The user cancelled the "started debugging this browser" banner. DevTools
    // does not cause this: it attaches alongside the extension. The tab is
    // recorded no more, its page activity included.
    ctx.refused.add(tabId);
    ctx.page?.untrack(tabId);
    disarmTab(ctx, tabId);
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
  if (live?.page && !live.stopping) {
    const url = tab.pendingUrl || tab.url || '';
    const recorded = live.config.scope === 'all-tabs' && !UNATTACHABLE.test(url) && !live.capture.onServer(url);
    live.page.tabOpened(tab, { recorded }).catch((err) => console.warn('[har] tab event', String(err)));
  }
  if (live && live.config.scope === 'all-tabs' && tab.id != null) attachTab(tab.id, tab.pendingUrl || tab.url);
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (live?.page && !live.stopping) live.page.tabActivated(tabId).catch((err) => console.warn('[har] tab event', String(err)));
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (live?.page && info.url) live.page.tabUpdated(tabId, info.url);
  if (!live || info.status !== 'loading') return;
  // With Tabs set to the active tab, that tab only. Chrome detaches it on a
  // chrome:// page or when it gains another extension's frame, and the
  // attach after a detach skips or is refused there, so a page it loads
  // later is the next chance to record it again.
  if (live.config.scope === 'all-tabs' || tabId === live.activeTabId) attachTab(tabId, tab.url);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!live) return;
  if (live.page && !live.stopping) live.page.tabClosed(tabId).catch((err) => console.warn('[har] tab event', String(err)));
  live.attached.delete(tabId);
  live.refused.delete(tabId);
  live.capture?.forgetTab(tabId);
  live.activity?.forgetTab(tabId);
  clearTimeout(live.reattach.get(tabId));
  live.reattach.delete(tabId);
});

// ---------------------------------------------------------------------------
// The page agent (page/agent.js)
// ---------------------------------------------------------------------------
//
// With a page stream that needs it on (Actions, Outlines, Page snapshots,
// Screenshots, Storage), the agent is registered as a
// content script for every frame while the capture records, and injected into
// the tabs attached, whose documents loaded before it was. It does nothing
// until it says hello and is armed, which only happens in a tab the capture
// records, on a page of its sites, outside the netcapture server and the
// excluded documents (see PageRecorder.agentMayArm()). An armed agent opens a
// port and sends what a person does over it; the page recorder makes the
// events. Stop asks the agents for what they still hold, disarms them and
// unregisters the script. A worker restart leaves the agents alive, and they
// reconnect; an extension reload orphans them, and the resumed capture
// injects new ones, which a live agent's guard would otherwise keep out.

/** The agent's content script: its id, its port's name, and its files, in order. */
export const AGENT = Object.freeze({ id: 'netcapture-page', port: 'netcapture-page', files: Object.freeze(['mask.js', 'page/describe.js', 'page/outline.js', 'page/snapshot.js', 'page/storage.js', 'page/agent.js']) });
/**
 * How long Stop waits for the armed agents to hand over what they hold, in
 * milliseconds: longer with Outlines on, for each to take its frame's last.
 */
const AGENT_FINAL_MS = 500;
const OUTLINE_FINAL_MS = 1500;
/**
 * How long what a page sent waits for the agents to answer a sync, in
 * milliseconds, and before that for those on their way to being armed. An
 * agent whose page keeps the thread busy answers late, but what it sent
 * before is on its way meanwhile. See syncAgents().
 */
const AGENT_SYNC_MS = 1000;
/** The most items of one agent message that are read. */
const AGENT_ITEMS = 250;

/** Whether `sender` is one of this extension's own pages, such as the popup or Settings, rather than a content script. */
function fromExtensionPage(sender) {
  return typeof sender?.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

/** The agent as a content script for every frame of every page, the netcapture server's origins excepted. */
function agentScript(run) {
  const own = [...run.capture.serverOrigins];
  return {
    id: AGENT.id,
    js: [...AGENT.files],
    matches: ['<all_urls>'],
    ...(own.length ? { excludeMatches: own.map((origin) => `${origin}/*`) } : {}),
    allFrames: true,
    matchOriginAsFallback: true,
    runAt: 'document_start',
    world: 'ISOLATED',
    persistAcrossSessions: false,
  };
}

/**
 * Register the agent for the capture, replacing a registration left by an
 * earlier worker or version, once chrome.storage.local is closed to content
 * scripts (see storageClosed), and never where it cannot be. A server
 * address the match patterns cannot exclude is left out of the pattern: the
 * worker does not arm an agent there all the same.
 */
async function registerAgent(run) {
  if (!chrome.scripting) return;
  await unregisterAgent();
  if (!(await storageClosed)) {
    // A Chrome that cannot keep the secret from content scripts runs no
    // agent: nothing a person does is recorded, and a gap says so.
    run.agents = false;
    const kinds = [
      ...(run.actions ? ['click', 'submit', 'key', 'scroll', 'input', 'file', 'drag'] : []),
      ...(run.outlines ? ['outline'] : []),
      ...(run.snapshots ? ['snapshot'] : []),
      ...(run.screenshots ? ['screenshot'] : []),
      ...(run.storage ? ['storage', 'idb'] : []),
    ];
    run.page?.gap({ reason: 'agent-unavailable', kinds });
    return;
  }
  const script = agentScript(run);
  try {
    await chrome.scripting.registerContentScripts([script]);
  } catch (err) {
    if (!script.excludeMatches) return console.warn('[har] agent', String(err));
    delete script.excludeMatches;
    await chrome.scripting.registerContentScripts([script]).catch((e) => console.warn('[har] agent', String(e)));
  }
}

function unregisterAgent() {
  return chrome.scripting ? chrome.scripting.unregisterContentScripts({ ids: [AGENT.id] }).catch(() => {}) : Promise.resolve();
}

/** A message to every frame of a tab's agents, or with `frameId` to one, answered or not. */
function toAgents(tabId, msg, options = undefined) {
  (options ? chrome.tabs.sendMessage?.(tabId, msg, options) : chrome.tabs.sendMessage?.(tabId, msg))?.catch?.(() => {});
}

/**
 * Put the agent into every frame of a tab now recorded, and ask the agents
 * there to say hello: those injected now, which say it themselves too, and
 * those the registered script put into documents before the tab was
 * attached. A tab whose page is on another site is left to the registered
 * script, should it go to one of the sites. Not awaited: a tab whose page
 * shows a dialog takes the script once it is closed.
 */
function injectAgent(run, tabId, url) {
  if (!run.agents || live !== run || !chrome.scripting) return;
  if (url && /^https?:/i.test(url) && !run.page.onSites(url)) return;
  toAgents(tabId, { t: 'recheck' });
  chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, files: [...AGENT.files], injectImmediately: true })
    // A page no extension may script, such as an error page, has no agent.
    .catch(() => {})
    .then(() => {
      if (live === run && run.attached.has(tabId)) toAgents(tabId, { t: 'recheck' });
    });
}

/**
 * After a worker restart: the agents of the tabs the resumed capture
 * records, whose ports went with the old worker, asked to reconnect now,
 * rather than when they next try, so that what they hold reaches this
 * worker before what their pages send meanwhile is masked (see
 * askAgents()). Their hellos wait for the tabs to be adopted. Not waited
 * for.
 */
function recallAgents(run) {
  chrome.tabs
    .query({})
    .then((tabs) => {
      if (live !== run || run.stopping) return;
      const activeOnly = run.config.scope === 'active-tab' && run.activeTabId != null;
      for (const tab of tabs) if (tab.id != null && (!activeOnly || tab.id === run.activeTabId)) toAgents(tab.id, { t: 'recheck' });
    })
    .catch(() => {});
}

/**
 * Whether the agent in the frame `sender` names may arm: the tab is one the
 * capture records, not refused, the page is not being prerendered, and the
 * page recorder agrees (see agentMayArm()). Never while Stop runs.
 */
function mayArm(run, sender, msg) {
  if (!run?.page || !run.agents || run.stopping || run.agentsClosed) return false;
  const tabId = sender?.tab?.id;
  if (tabId == null || !run.attached.has(tabId) || run.refused.has(tabId)) return false;
  if (msg?.prerendering === true || sender.documentLifecycle === 'prerender') return false;
  const top = sender.frameId === 0;
  const url = helloUrl(sender, msg);
  const topUrl = top ? url : sender.tab.url || run.page.tabs.get(tabId)?.url;
  return run.page.agentMayArm({ topUrl, frameUrl: url, frameOrigin: sender.origin, parentOrigin: parentOrigin(msg) });
}

/**
 * The URL of the document an agent says hello from, now: the one it read
 * (`msg.url`), when that is of the origin of the one Chrome gave, and
 * Chrome's otherwise. Chrome gives a content script's sender the URL its
 * document was created at, also after the page moved on within it, as a
 * single-page app's router does with history.pushState(), which cannot leave
 * the origin. A document of an opaque origin is taken at Chrome's URL.
 */
function helloUrl(sender, msg) {
  const read = msg?.url;
  if (typeof read !== 'string' || !read || read === sender.url || read.length > 16_384) return sender.url;
  try {
    const origin = new URL(sender.url).origin;
    return origin !== 'null' && new URL(read).origin === origin ? read : sender.url;
  } catch {
    return sender.url;
  }
}

/** The origin of a frame's parent, as its agent's hello gives it (location.ancestorOrigins), or undefined. */
function parentOrigin(msg) {
  const origin = msg?.parent;
  return typeof origin === 'string' && origin.length <= 2048 && /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]+$/i.test(origin) ? origin : undefined;
}

/** The selectors of Never describe elements matching, as agents are armed with them, and as the policy counts them. */
function ignoreList(run) {
  return pageIgnoreList(run.config.pageIgnore);
}

/** What an agent is armed with: the worker's boot, what it records, whether to mask, and what never to describe. */
function armReply(run) {
  return {
    arm: true,
    boot: BOOT,
    // `snapshots`: the top frame asks for a snapshot after a settle, for a
    // screenshot too, with screenshots and neither snapshots nor outlines.
    policy: {
      actions: run.actions,
      outlines: run.outlines,
      snapshots: run.agentShots,
      maskCredentials: run.config.maskCredentials !== false,
      // `storage`: it reads its frame's Web Storage and databases (page/storage.js).
      ...(run.storage ? { storage: true } : {}),
    },
    ignore: ignoreList(run),
  };
}

/**
 * The answer to an agent's hello, or null when it may not arm: armReply(),
 * and for a frame inside an element never described, in its parent's page
 * or any above, `frameIgnored`, with which it describes nothing.
 */
async function armAnswer(run, sender, msg) {
  if (!mayArm(run, sender, msg)) return null;
  const frameIgnored = sender.frameId !== 0 && (await inIgnoredFrame(run, sender.tab.id, msg?.path));
  // Stop may have begun meanwhile, or the tab been let go.
  if (live !== run || !mayArm(run, sender, msg)) return null;
  return frameIgnored ? { ...armReply(run), frameIgnored: true } : armReply(run);
}

/** How long the frames of a tab have to say which of their own frames are never described, in milliseconds. */
const AGENT_FRAMES_MS = 1500;

/**
 * Whether the frame at `path`, its indexes in window.frames from the top as
 * its hello gives them, is inside an element Never describe keeps out, in
 * its parent's page or any above. A frame cannot see past a parent of
 * another origin, so every frame of the tab is asked which of its own
 * frames are (the agent's frames()). Without an answer from a frame on the
 * way, as from a page showing a dialog, the frame is taken to be inside
 * one: a frame is never described for want of an answer. Nothing is asked
 * with no selectors set.
 */
async function inIgnoredFrame(run, tabId, path) {
  const ignore = ignoreList(run);
  if (!ignore.length || !chrome.scripting) return false;
  if (!Array.isArray(path) || !path.length || !path.every((i) => Number.isSafeInteger(i) && i >= 0)) return true;
  let timer;
  const results = await Promise.race([
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: reportFrames, args: [ignore] }).catch(() => null),
    new Promise((resolve) => {
      timer = setTimeout(resolve, AGENT_FRAMES_MS, null);
    }),
  ]);
  clearTimeout(timer);
  if (!Array.isArray(results)) return true;
  const answered = new Set();
  const ignored = new Set();
  for (const report of results) {
    const result = report?.result;
    if (!result || !Array.isArray(result.path) || !Array.isArray(result.ignored)) continue;
    answered.add(result.path.join('.'));
    for (const i of result.ignored) ignored.add([...result.path, i].join('.'));
  }
  for (let n = 0; n < path.length; n++) {
    if (!answered.has(path.slice(0, n).join('.')) || ignored.has(path.slice(0, n + 1).join('.'))) return true;
  }
  return false;
}

/** Run in every frame of a tab by inIgnoredFrame(): what the frame's agent says of its frames, or null. */
function reportFrames(selectors) {
  try {
    return globalThis.__netcapture?.frames?.(selectors) ?? null;
  } catch {
    return null;
  }
}

/** How long an agent's hello waits for its tab to be attached, while that is under way, in milliseconds. */
const AGENT_ADOPT_MS = 5_000;

/**
 * Wait, at most AGENT_ADOPT_MS, for the tab of an agent saying hello to be
 * attached, while that is under way: while the capture starts, or resumes
 * after a restart, and attaches the tabs open, or while the tab's own
 * attach runs. Turned away meanwhile, an agent that reconnects after a
 * worker restart would drop the actions it held across it, and a frame
 * the first action it made.
 */
async function adoption(run, tabId) {
  if (!run || tabId == null || run.attached.has(tabId)) return;
  await waitAtMost(AGENT_ADOPT_MS, run.adopting);
  const attaching = run.attaching.get(tabId);
  if (attaching && !run.attached.has(tabId)) await waitAtMost(AGENT_ADOPT_MS, attaching);
}

/** The longest an agent is taken to be on its way to being armed (see arrive()): longer than its hello can wait. */
const AGENT_ARRIVAL_MS = AGENT_ADOPT_MS + 2 * AGENT_FRAMES_MS;

/**
 * The agents on their way to being armed: a hello being answered, or
 * answered and its port still to connect, and a port whose hello is being
 * answered, as a frame's first, or an agent's after a worker restart. Each
 * holds what it records meanwhile, live values too, and sends it once it is
 * armed, before it can answer a sync: a sync waits for them (see
 * askAgents()). Each settles once it is armed, or turned away, or its port
 * goes, and at most AGENT_ARRIVAL_MS after it came.
 */
const arrivals = new Set();

/**
 * Whether an agent of tab `tabId` saying hello may be armed, for a sync to
 * wait for it: not in a tab the capture no longer records, or once Stop has
 * begun. A worker that has not resumed the capture yet cannot tell.
 */
function mayArrive(tabId) {
  const run = live;
  if (!run) return true;
  if (!run.agents || run.stopping || run.agentsClosed || run.refused.has(tabId)) return false;
  return run.attached.has(tabId) || run.attaching.has(tabId) || !run.tabsAdopted;
}

/**
 * The agent `sender` names, on its way to being armed (see arrivals), as a
 * `kind` of 'hello' or 'port': settle() once it is armed or let go, with
 * what it waits for then, if anything. A port takes the place of its
 * document's hello, which then settles with it. Null when it may not arm.
 */
function arrive(sender, kind) {
  const tabId = sender?.tab?.id;
  if (tabId == null || !mayArrive(tabId)) return null;
  let resolve;
  const arrival = { kind, key: sender.documentId ?? `${tabId}:${sender.frameId}`, settled: new Promise((r) => (resolve = r)), timer: null };
  arrival.settle = (after) => {
    if (!arrivals.delete(arrival)) return;
    clearTimeout(arrival.timer);
    resolve(after);
  };
  arrival.expire = (ms) => {
    clearTimeout(arrival.timer);
    arrival.timer = setTimeout(() => arrival.settle(), ms);
  };
  arrival.expire(AGENT_ARRIVAL_MS);
  if (kind === 'port') for (const hello of arrivals) if (hello.kind === 'hello' && hello.key === arrival.key) hello.settle(arrival.settled);
  arrivals.add(arrival);
  return arrival;
}

/** An agent's hello, from runtime.sendMessage: armed, or not. A worker still resuming the capture answers once it has. */
async function agentHello(sender, msg) {
  const arrival = arrive(sender, 'hello');
  let answer = null;
  try {
    if (!live) await lifecycle.catch(() => {});
    await adoption(live, sender?.tab?.id);
    answer = await armAnswer(live, sender, msg);
  } finally {
    // Armed, it connects its port at once, which takes its place.
    if (answer) arrival?.expire(AGENT_SYNC_MS);
    else arrival?.settle();
  }
  return answer ?? { arm: false };
}

/**
 * An armed agent's port: its hello once more, answered as the first was,
 * then what it records, in order, until it or the worker lets go. A port
 * from an extension page, or from a frame that may not arm, is refused.
 */
function agentPort(port) {
  const sender = port.sender;
  if (!sender?.tab || fromExtensionPage(sender)) return port.disconnect();
  let binding = null;
  let gone = false;
  let chain = Promise.resolve();
  // Until it is armed or let go, a sync waits for it: it sends what it held once armed.
  const arrival = arrive(sender, 'port');
  const handle = async (msg) => {
    if (!binding) {
      if (msg?.t !== 'hello') return;
      if (!live) await lifecycle.catch(() => {});
      const run = live;
      if (gone) return;
      await adoption(run, sender.tab.id);
      if (gone) return;
      const answer = await armAnswer(run, sender, msg);
      if (gone) return;
      if (!answer) {
        arrival?.settle();
        return refuseAgent(port);
      }
      binding = {
        run,
        port,
        tabId: sender.tab.id,
        frameId: sender.frameId,
        url: sender.url,
        origin: sender.origin,
        parent: parentOrigin(msg),
        topUrl: sender.tab.url,
        /** Inside an element Never describe keeps out, in a frame above: nothing of its storage is recorded. */
        frameIgnored: answer.frameIgnored === true,
        flushed: null,
        /** The syncs asked of it and not answered yet, by number: what settles each. See syncAgents(). */
        syncs: new Map(),
      };
      // The schemas of an origin's databases are read by the lowest armed
      // frame of it in the tab alone: the others would read the same.
      const below = run.storage && [...run.ports].some((b) => b.tabId === binding.tabId && b.origin === binding.origin && b.frameId < binding.frameId && !b.frameIgnored);
      run.ports.add(binding);
      port.postMessage({ t: 'arm', ...answer, ...(below ? { schemas: false } : {}) });
      // A sync asked from now on reaches it after the arm, on which it sends what it held.
      arrival?.settle();
      // A top frame's page, whose databases the debugger then says the changes of.
      if (run.storage && binding.frameId === 0) run.activity?.watchIdb(binding.tabId).catch(() => {});
      return;
    }
    if (msg?.t === 'flushed') return binding.flushed?.();
    // After every value it sent before it, which this port delivered first.
    if (msg?.t === 'synced') return answerSync(binding, msg.n);
    const { run } = binding;
    if (msg?.t === 'outline' && live === run && run.page && !run.agentsClosed && run.attached.has(binding.tabId) && !run.refused.has(binding.tabId)) {
      // Not waited for: a load's outline waits for its navigation, and the
      // actions after it go on meanwhile.
      run.page.agentOutline(binding, msg.item);
      return;
    }
    if (msg?.t === 'snap' && live === run && run.page && !run.agentsClosed && run.attached.has(binding.tabId) && !run.refused.has(binding.tabId)) {
      // Nor is a snapshot: the recorder takes it once the page lets it.
      run.page.agentSnapshot(binding, msg.item);
      return;
    }
    if ((msg?.t === 'storage' || msg?.t === 'idb') && live === run && run.activity && !run.agentsClosed && run.attached.has(binding.tabId) && !run.refused.has(binding.tabId)) {
      // Nor is what it read of its frame's storage: masked once the agents have synced.
      if (msg.t === 'storage') run.activity.agentStorage(binding, msg.item);
      else run.activity.agentSchema(binding, msg.item);
      return;
    }
    if ((msg?.t !== 'acts' && msg?.t !== 'live') || !Array.isArray(msg.items) || live !== run || !run.page || run.agentsClosed) return;
    // From a tab the capture no longer records, whenever it arrives: dropped.
    if (!run.attached.has(binding.tabId) || run.refused.has(binding.tabId)) return;
    // The values of fields being edited, in memory only, for masking.
    if (msg.t === 'live') return run.page.agentLive(binding, msg.items.slice(0, AGENT_ITEMS));
    for (const item of msg.items.slice(0, AGENT_ITEMS)) run.page.agentAction(binding, item);
  };
  port.onMessage.addListener((msg) => {
    chain = chain
      .then(() => handle(msg))
      .catch((err) => {
        console.warn('[har] agent', String(err));
        if (!binding) arrival?.settle();
      });
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    gone = true;
    arrival?.settle();
    if (!binding) return;
    binding.run.ports.delete(binding);
    binding.flushed?.();
    releaseSyncs(binding);
    binding = null;
  });
}

function refuseAgent(port) {
  try {
    port.postMessage({ t: 'disarm' });
    port.disconnect();
  } catch {
    // Gone already.
  }
}

/** Disarm a tab's agents: its armed ones over their ports, and any reconnecting meanwhile. */
function disarmTab(run, tabId) {
  if (!run?.agents) return;
  for (const binding of [...run.ports]) {
    if (binding.tabId !== tabId) continue;
    run.ports.delete(binding);
    releaseSyncs(binding);
    refuseAgent(binding.port);
  }
  toAgents(tabId, { t: 'disarm' });
}

/**
 * Ask an armed agent of `origin` in a tab for the schemas of its databases,
 * which the debugger says changed: the top frame's, if it is of that origin.
 */
function askSchema(run, tabId, origin) {
  if (live !== run || run.agentsClosed) return;
  const bindings = [...run.ports].filter((b) => b.tabId === tabId && b.origin === origin && !b.frameIgnored).sort((a, b) => a.frameId - b.frameId);
  try {
    bindings[0]?.port.postMessage({ t: 'idb' });
  } catch {
    // Gone meanwhile; its next arming reads them.
  }
}

/**
 * Stop's first step for the agents: each armed one sends what it still
 * holds, at most AGENT_FINAL_MS, and from then on nothing an agent sends
 * is recorded.
 */
async function finalAgents(run) {
  if (!run.agents) return;
  const flushed = [];
  for (const binding of run.ports) {
    flushed.push(new Promise((resolve) => (binding.flushed = resolve)));
    try {
      binding.port.postMessage({ t: 'final' });
    } catch {
      binding.flushed();
    }
  }
  await waitAtMost(run.outlines ? OUTLINE_FINAL_MS : AGENT_FINAL_MS, Promise.all(flushed));
  run.agentsClosed = true;
  // What they send now is not taken, so nothing waits for it, nor for those on their way.
  for (const binding of run.ports) releaseSyncs(binding);
  for (const arrival of [...arrivals]) arrival.settle();
}

/** Numbers the syncs asked of the agents. */
let syncCount = 0;

/**
 * Settled once every page agent of the capture has handed over the values
 * it sent before this was asked for, or null when there is none to wait
 * for. The capture masks a request, a frame a page sent and a WebSocket's
 * URL once it is settled, and the page recorder a navigation's URL and a
 * tab's (see Capture.agentsSynced()).
 *
 * An agent sends a credential's value before the page's own listeners run,
 * and so before the page can send it, but over its port, while the debugger
 * reports what the page sends on a channel of its own, which may arrive
 * first. Each agent is asked to sync and answers on its port, which delivers
 * what it sent in order: its answer comes after every value it sent before.
 * Every agent of the capture is asked, not only those of the tab that sent
 * it: what one tab's agent sent masks every tab, and a page can hand a code
 * typed in one to another, as a verification popup does to its opener. The
 * agents on their way to being armed are waited for first (see arrivals),
 * as are, after a worker restart, those of the tabs the resume adopts: an
 * agent holds what it records until it is armed, and sends it then.
 *
 * One round runs at a time, and those who ask meanwhile share the next,
 * which starts when it ends. A round waits at most AGENT_SYNC_MS for the
 * agents on their way, and AGENT_SYNC_MS for the answers; not at all once
 * Stop has closed the agents, whose values are no longer taken.
 */
function syncAgents(run) {
  if (live !== run || !run.agents || run.agentsClosed) return null;
  if (!run.ports.size && !arrivals.size && !regathering(run)) return null;
  const rounds = run.syncs;
  // Asked for after the round running began: the next, which serves all who ask before it begins.
  if (rounds.next) return rounds.next;
  const begin = () => {
    const round = askAgents(run).finally(() => {
      if (rounds.running === round) rounds.running = null;
    });
    rounds.running = round;
    return round;
  };
  if (!rounds.running) return begin();
  rounds.next = rounds.running.then(() => {
    rounds.next = null;
    return begin();
  });
  return rounds.next;
}

/**
 * Whether the capture resumed after a worker restart and is still adopting
 * the tabs open: their agents' ports went with the old worker, and they are
 * on their way back (see recallAgents()).
 */
function regathering(run) {
  return run.resumed && !run.tabsAdopted;
}

/** One round of syncAgents(): the agents on their way armed first, then each armed agent asked, and its answer waited for. */
async function askAgents(run) {
  if (live !== run || run.agentsClosed) return;
  await waitAtMost(
    AGENT_SYNC_MS,
    (async () => {
      if (regathering(run)) await run.adopting;
      await Promise.all([...arrivals].map((arrival) => arrival.settled));
    })(),
  );
  if (live !== run || run.agentsClosed) return;
  const asked = [];
  const answers = [];
  for (const binding of run.ports) {
    const n = ++syncCount;
    answers.push(new Promise((resolve) => binding.syncs.set(n, resolve)));
    asked.push([binding, n]);
    try {
      binding.port.postMessage({ t: 'sync', n });
    } catch {
      answerSync(binding, n);
    }
  }
  if (asked.length) await waitAtMost(AGENT_SYNC_MS, Promise.all(answers));
  for (const [binding, n] of asked) answerSync(binding, n);
}

/** Sync `n` of an agent answered, or given up on. */
function answerSync(binding, n) {
  const resolve = binding.syncs.get(n);
  binding.syncs.delete(n);
  resolve?.();
}

/** Every sync an agent was asked and has not answered, given up on: its port went, or it is no longer heard. */
function releaseSyncs(binding) {
  for (const n of [...binding.syncs.keys()]) answerSync(binding, n);
}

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

async function start({ label, project = null, windowId = null, resume = null, stopSignal = null, pages = undefined }) {
  if (live) return status();

  // The project and the settings are fixed here, and a resume takes them from
  // the state rather than from storage. Chunks are addressed by (project,
  // captureId), so switching project mid-capture would strand everything
  // already uploaded under the old name, and settings saved mid-capture would
  // otherwise take effect only if the worker happened to restart. The popup
  // passes the picked project in rather than relying on storage having
  // settled first.
  const config = captureConfig(await loadConfig(), { project, resume });
  if (!resume) {
    await selectProject(config.project);
    // What earlier captures left queued stays theirs and goes on uploading to
    // them (see drain()). Only what they keep in this browser for Save .har
    // goes when the next one starts, as in 1.0: a capture recorded with
    // uploads off, and the page activity of one finished on a server that
    // does not keep it.
    for (const record of await store.listCaptures()) {
      if (!record.uploadEnabled || record.finished) await discardQueue(record.captureId);
    }
  }

  const captureId = resume ? resume.captureId : newCaptureId(label);
  const prior = resume ? await store.getCapture(captureId) : null;
  // A resumed capture whose policy is not pinned yet, because its worker
  // stopped before the Start's handshake answered, has it pinned now, from
  // the settings it started with, as its start would have it pinned before
  // it goes (see sendStart()). One whose start went without a policy, as one
  // begun by release 1.0, is given none.
  const pinsPolicy = !resume || (!prior?.policy && Boolean(prior?.unsentStart));
  const uploader = new Uploader(config);
  // Where this server shows snapshots from, by its last handshake that
  // answered, which the popup asks for as it opens, and read before anything
  // is attached: nothing is recorded there either (see Capture.onServer). A
  // handshake that names a new one adds it (see viewOriginLearnt()). With no
  // word from it, or an old one, a new capture attaches nothing until the
  // server has answered, for VIEW_ORIGIN_WAIT_MS at most.
  const { serverFeatures } = await chrome.storage.local.get({ serverFeatures: null });
  const lastWord = serverFeatures?.serverBase === config.serverBase ? serverFeatures : null;
  const knownViewOrigin = lastWord?.viewOrigin ?? null;
  const askFirst = !resume && !(lastWord && Date.now() - lastWord.at < FEATURES_KEPT_MS);
  // Page activity, as the policy pins it, or will: a resumed capture records
  // what its policy says, and one given no policy records none. Until the
  // server answers, what it offers is unknown, which leaves snapshots and
  // screenshots on, to be pinned off if it lacks blobs; with uploads off
  // there is no server to keep them.
  const recording = prior?.policy ?? (pinsPolicy ? resolvePolicy({ record: config.record, settings: config, server: uploader.enabled ? 'unknown' : null }) : null);
  const actions = recording?.actions === true;
  const outlines = recording?.outlines === true;
  const snapshots = recording?.snapshots === true;
  const screenshots = recording?.screenshots === true;
  // The background stream: the browser's log messages, and storage.
  const consoleLog = recording?.console === 'browser';
  const storage = recording?.storage === 'changes';
  // Whether this browser session saw the capture start, which only a worker
  // restart leaves true (see LIVE_KEY).
  const sameSession = resume
    ? (await chrome.storage.session?.get(LIVE_KEY).catch(() => null))?.[LIVE_KEY] === captureId
    : false;
  await chrome.storage.session?.set({ [LIVE_KEY]: captureId }).catch(() => {});
  // The active tab of the window whose popup asked for Start, or of the last
  // focused window when the request names none.
  const inWindow = Number.isInteger(windowId) ? { windowId } : { currentWindow: true };
  const activeTab = (await chrome.tabs.query({ active: true, ...inWindow }))[0];
  // A resume keeps recording the tab that was active when the capture
  // started. Tab ids do not survive a browser restart, so when that tab is
  // gone it falls back to the active one.
  const startTab =
    resume?.activeTabId != null ? await chrome.tabs.get(resume.activeTabId).catch(() => null) : null;
  // The sites page activity is recorded on: those the popup asked for, or by
  // default the site of the active tab, or none when it shows no site, such
  // as a new tab page. A resumed capture keeps those it started with (see
  // captureConfig()).
  if (!resume) {
    const site = siteOf(activeTab?.url);
    config.pages = normalizePages(pages ?? (site ? [site] : []));
  }

  /** How this capture is uploaded, while recording and after Stop. See contextFor(). */
  const ctx = {
    captureId,
    config,
    uploader,
    handshaken: false,
    /** The handshake under way, which uploads wait for. See handshake(). */
    handshaking: null,
    /** The policy being pinned, which the capture's start waits for. See pinPolicy(). */
    pinning: null,
    /**
     * Largest batch this server will accept, in bytes.
     *
     * Starts at the configured flush size, is lowered to whatever the server
     * advertises at handshake, and is halved again on a 413. It only shrinks
     * within a capture; growing it back would rediscover the same limit.
     */
    maxBatchBytes: config.flushBytes,
    /** Estimated bytes queued since the last upload, which call for the next one. */
    pendingBytes: 0,
    /** Bytes of blobs filed and not yet known to be on the server, which call for an upload too (see BLOB_BATCH). */
    pendingBlobBytes: 0,
    /** Events queued since the last upload, and the timer that uploads them. See queueEvent(). */
    pendingEvents: 0,
    eventTimer: null,
    /** The record's eventsRefused, for sendsEvents(). */
    eventsRefused: Boolean(prior?.eventsRefused),
    /** The record's blobsOff, for takesBlobs(). */
    blobsOff: prior?.blobsOff ?? null,
  };
  contexts.set(captureId, ctx);

  const run = {
    captureId,
    config,
    ctx,
    attached: new Set(),
    refused: new Set(),
    /** Tabs Chrome detached, by the timer that attaches them again. */
    reattach: new Map(),
    /** Attaches under way, by tab: what an agent's hello waits for (see adoption()). */
    attaching: new Map(),
    /** Settled once Start, or a resume, has attached the tabs open, or given up on them, and set then; see adopted(). */
    adopting: null,
    adopted: null,
    tabsAdopted: false,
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
    /** What a view origin learnt late is taking back, which an upload goes after (see viewOriginLearnt()). */
    takingBack: null,
    /** What it could not keep, as the state counts it (see notKept()), from before a restart for a resume. */
    notKept: resume?.notKept ?? null,
    stopping: false,
    capture: null,
    /** Page activity, with Actions on (see page.js). */
    page: null,
    /** Value links, with Actions on (see links.js): what was committed, compared with what requests send. */
    links: null,
    /** Whether the page agent records, with Actions, Outlines, Snapshots, Screenshots or Storage on, and the ports of the armed ones. See injectAgent(). */
    agents: actions || outlines || snapshots || screenshots || storage,
    /** The page streams it records: Actions, Outlines, Snapshots, Screenshots, Console and Storage. */
    actions,
    outlines,
    snapshots,
    screenshots,
    console: consoleLog,
    storage,
    /** The background stream's recorder, with Console or Storage on (see activity.js). */
    activity: null,
    /** Whether a top frame's agent asks for snapshots: with them on, or with screenshots and no outline to follow. */
    agentShots: snapshots || (screenshots && !outlines),
    /** The snapshots and screenshots recorder, and the assets map its snapshots name their resources from (see snapshots.js). */
    shots: null,
    assets: snapshots ? new AssetsMap() : null,
    /** Whether the tabs open at Start are reloaded (see reloadTab()), never on a resume. */
    reloadAtStart: !resume && recording?.reloadAtStart === true,
    ports: new Set(),
    /** Set by Stop once the agents have handed over what they held: nothing they send is recorded after. */
    agentsClosed: false,
    /** The syncs with the agents: the round running and the next. See syncAgents(). */
    syncs: { running: null, next: null },
    /** Whether this resumes a capture after a restart. */
    resumed: Boolean(resume),
    /** Events a resumed capture recorded before, for the count the popup shows. */
    eventsBefore: resume?.events || 0,
    /** Whether its session event has been recorded. See sendSession(). */
    sessionSent: false,
    /**
     * Whether its large bodies, and with snapshots its assets, are filed as
     * blobs (see fileBlobs()): its policy says the server offered them at
     * Start. Set once the policy is pinned; until then, bodies stay in their
     * entries, and with snapshots the assets are held as blobs, as for a
     * server not known yet, for its first page's snapshot to name them, and
     * put back inline should the server not take blobs (see inlineBatch());
     * when the server turns out not to take them (ctx.blobsOff), they stay
     * in their entries.
     */
    blobs: filesBlobs(prior) || (!resume && uploader.enabled && snapshots),
    /** Which bodies are filed as blobs: those of BLOB_MIN_BYTES or more, with no limit on bodies; assets, with snapshots (see toReferences()). */
    blobKinds: { large: fullBodies(recording), assets: snapshots },
    /**
     * The request limit its policy pinned, which its bodies are filed
     * against until this worker's handshake answers (see fileBlobs()).
     */
    serverLimit: pinnedLimit(prior),
  };
  run.adopting = new Promise((resolve) => {
    run.adopted = () => {
      run.tabsAdopted = true;
      resolve();
    };
  });
  live = run;

  // Its link events are the page recorder's, made below. A resumed capture
  // counts on from the links it made before, for its cap (LINKS.perCapture).
  if (actions) {
    run.links = new ValueLinker({ emit: (fields) => run.page?.emit(fields) ?? null });
    if (resume) run.links.stats.links = Number(resume.links) || 0;
  }

  // The exclude filter leaves out documents too, the include filter only
  // requests: the page of a document it leaves out is untitled, and with
  // Actions it is no navigation of the page activity.
  const exclude = compileMatchers(config.excludeUrls);
  const excluded = (url) => exclude.some((match) => match(url));
  run.capture = new Capture({
    config,
    matches: urlFilter(config),
    excluded,
    // Body reads, and the question what a session first seen after a worker
    // restart is (see Capture.sessionTarget), without a time limit: a body
    // Chrome hands over late, after a dialog the page showed, is still kept,
    // and a late answer still names the requests that session made
    // meanwhile. Nothing waits for them but Stop, which waits at most
    // STOP_GRACE_MS (see sendCommand in cdp.js).
    send: sendCommand,
    // What the page agent reported of the credential fields being edited,
    // which are masked wherever a request sends them. None without Actions.
    secrets: () => run.page?.secrets() ?? null,
    // Settled once the agents have handed over the values they sent before
    // it was asked for, which a request or a frame may carry.
    synced: () => syncAgents(run),
    // Handed each request and each frame a page sends just before they are
    // masked, which is once the agents have synced.
    links: run.links,
    // A page's title is its document's, as the tab shows it.
    tabInfo: (tabId) => chrome.tabs.get(tabId),
    // A live channel's frames are clipped to what the capture keeps of one.
    segments: { ...SEGMENTS, frameBytes: config.wsFrameBytes ?? SEGMENTS.frameBytes },
    budget: bodyBudget,
    // Resolves once the entry is stored, which frees its body's place in the
    // budget.
    onEntry: (entry) => {
      // Estimated from the body sizes plus a fixed allowance for headers. This
      // runs once per request, and serialising a large entry only to measure it
      // is more expensive than the write itself.
      // An entry whose bodies may be filed as blobs is counted once it is:
      // such a body goes in no chunk, so it calls for no upload by its size,
      // its chunk carrying a reference of a few dozen bytes.
      const filing = run.blobs && !ctx.blobsOff;
      if (!filing) ctx.pendingBytes += pendingBytesOf(entry);
      return queueWrite(run, async () => {
        const filed = await keepEntry(run, filing ? await fileBlobs(run, entry) : { entry, blobs: [] }, filing ? run.assets : null);
        if (!filed) return;
        if (filing) ctx.pendingBytes += pendingBytesOf(filed.entry);
        for (const blob of filed.blobs) ctx.pendingBlobBytes += blob.payload.length;
        const state = await writeState({
          entries: run.capture.stats.entries,
          bytes: run.capture.stats.bytes,
        });
        if (state.entries % config.flushEntries === 0 || ctx.pendingBytes >= config.flushBytes || ctx.pendingBlobBytes >= BLOB_BATCH.bytes) {
          flushSoon(captureId);
        }
      });
    },
    onPage: (page) => {
      queueWrite(run, () => store.appendPage(captureId, page).catch((err) => notKept(run, 'pages', err)));
    },
    // With Storage on, cookies gain what Chrome says of them.
    cookies: storage,
  });

  run.capture.addServerOrigin(knownViewOrigin);
  if (resume) {
    run.capture.stats.entries = resume.entries || 0;
    run.capture.stats.bytes = resume.bytes || 0;
  }

  // Every page stream records through the page recorder, snapshots,
  // screenshots, the console and storage alone too: their events go through
  // its envelope.
  if (actions || outlines || snapshots || screenshots || consoleLog || storage) {
    run.page = new PageRecorder({
      boot: BOOT,
      maskUrl: (url) => run.capture.maskUrl(url),
      mask: run.capture.mask,
      pageRef: (tabId) => run.capture.pageRef(tabId),
      documentRequest: (source, loaderId) => run.capture.documentRequest(source, loaderId),
      onServer: (url) => run.capture.onServer(url),
      excluded,
      // As Start chose them, from its pinned settings on a resume, as the
      // exclude filter is: the policy describes them, and a long list there
      // is clipped, with a count of what it left out (see clipPolicy()).
      pages: config.pages,
      agents: run.agents,
      actions,
      outlines,
      snapshots: run.agentShots,
      // A snapshot a top frame's agent asked for, which the recorder takes, with its screenshot.
      onSnapshot: (tabId, want) => (live === run && run.shots ? run.shots.want(tabId, want) : null),
      // A top frame's outline, which a screenshot follows when snapshots are
      // off; but for Snapshot now's and Stop's, which take their own, once
      // whether their outline is taken or not.
      onOutline: (event, visible) => {
        if (event.reason === 'manual' || event.reason === 'stop') return;
        if (live === run && run.shots && !run.shots.snapshots && event.tab != null) run.shots.shot(event.tab, { reason: event.reason, of: event.of, visible, at: event.t }).catch(() => {});
      },
      // A route of a tab's page: its top frame's agent takes the new view's outline and snapshot.
      onRoute: (tabId) => {
        if ((run.outlines || run.agentShots) && live === run && run.attached.has(tabId)) toAgents(tabId, { t: 'route' }, { frameId: 0 });
      },
      // A tab whose page leaves them, or goes where nothing is recorded, has its agents disarmed.
      onLeave: (tabId) => disarmTab(run, tabId),
      // One whose page moves within its document to a view that is recorded
      // has them asked to say hello again: its top frame's agent said it at
      // a view that was not, and was turned away.
      onEnter: (tabId) => {
        if (run.agents && live === run && run.attached.has(tabId)) toAgents(tabId, { t: 'recheck' });
      },
      links: run.links,
      tabInfo: (tabId) => chrome.tabs.get(tabId),
      // Every command the recorder sends while recording has a time limit.
      send: sendCommandWithin,
      // A navigation's URL, and a tab's, is masked once the agents have
      // handed over the values they sent before it, as a request's is.
      synced: () => syncAgents(run),
      onEvent: (event, blobs, stored) => queueEvent(run, event, blobs, stored),
    });
    // A resumed capture counts on from the outlines it recorded before, for
    // its cap (OUTLINE_LIMITS.perCapture), as its links are.
    if (resume) run.page.outlineCount = Number(resume.outlines) || 0;
  }
  if (run.page && (consoleLog || storage)) {
    run.activity = new ActivityRecorder({
      page: run.page,
      console: consoleLog,
      storage,
      mask: run.capture.mask,
      live: () => run.capture.liveValues(),
      // Storage by every state of a credential field in the last minute, as a page may store each.
      typed: () => run.page.typedSecrets(),
      // Masked once the agents have handed over the values typed before, as a request is.
      synced: () => syncAgents(run),
      // A failed request's message says nothing its entry does not, when it has one.
      entryFor: (url) => run.capture.matches(url) && !run.capture.onServer(url),
      // A large value is a blob when the capture's bodies are, on a server
      // that takes them, while one upload carries it and the local queue of
      // blobs has room for it, as for a snapshot.
      asBlob: () => run.blobs && !ctx.blobsOff,
      fits: (blob) => blobOpBytes({ captureId: run.captureId, project: run.config.project, ...blob }) <= blobLimit(run),
      room: async () => LOCAL_BLOBS_MAX - (await store.localBlobBytes()),
      send: sendCommandWithin,
      askSchema: (tabId, origin) => askSchema(run, tabId, origin),
      // What a session is of: a frame's or a worker's, a prerendered page's.
      target: (source) => run.capture.sessionTarget(source),
      prerendering: (target) => run.capture.prerendering(target),
    });
    // And from the log and storage events, for their caps.
    if (resume) run.activity.counts = { logs: resume.logs, storage: resume.storageEvents };
  }
  if (run.page && (snapshots || screenshots)) {
    run.shots = new SnapshotRecorder({
      page: run.page,
      assets: run.assets ?? new AssetsMap(),
      snapshots,
      screenshots,
      cacheKey: captureId,
      mask: config.maskCredentials !== false,
      ignore: ignoreList(run),
      deps: shotDeps(run),
    });
    // And from the snapshots and screenshots, and with the assets map it kept.
    if (resume) {
      run.shots.counts = { snapshots: Number(resume.snapshots) || 0, screenshots: Number(resume.screenshots) || 0 };
      if (run.assets) run.assets.load(await store.assetRows(captureId).catch(() => []));
    }
  }
  // The armed agents' ports went with the old worker: they are asked back now.
  if (resume && run.agents) recallAgents(run);

  // What a resume needs to carry on as this capture started. Rewriting it on a
  // resume changes nothing, except for a capture begun by 1.0.0, which saved
  // none, or one whose tab did not survive a browser restart: what it resumed
  // with is then kept for any later restart.
  const pinned = { settings: pinSettings(config), activeTabId: run.activeTabId };
  const startedAt = Date.now();
  if (!resume) {
    await store.putCapture(
      store.newCapture({
        captureId,
        project: config.project,
        label: label || '',
        startedAt,
        settings: pinned.settings,
        uploadEnabled: uploader.enabled,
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
      }),
    );
  } else {
    // Its record says where its chunks go. One begun by 1.0.0 had no
    // settings, and keeps those it resumed with from now on, as the state
    // does.
    const record = await store.updateCapture(captureId, (r) => ({ ...r, settings: r.settings ?? pinned.settings }));
    if (!record) {
      await store.putCapture({
        ...store.newCapture({
          captureId,
          project: config.project,
          label: resume.label || '',
          startedAt: resume.startedAt ?? null,
          settings: pinned.settings,
          uploadEnabled: uploader.enabled,
        }),
        seq: resume.seq || 0,
        uploaded: resume.uploaded || 0,
      });
    }
  }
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
        },
    // Written through immediately: this is what tells the next worker that a
    // capture is in progress if this one is evicted.
    { now: true },
  );

  // Ask what the server accepts and offers, and pin the policy once it has
  // answered, or failed to. Asked now, as the tabs are attached, rather than
  // waited for: a server slow to answer would hold up recording for as long.
  // What is recorded depends on the answer only for the origin it shows
  // snapshots from, which is waited for a moment when it is not known (see
  // askFirst above), and taken back when it is learnt later (see
  // viewOriginLearnt()). Uploads wait for it (see uploadQueued()), so the
  // first chunk is not held to the conservative default limit, and the start
  // carries the policy to a server that keeps it, and goes after what is
  // taken back. A resumed capture keeps the policy it pinned, or has it pinned now
  // when its start has not gone yet (see pinsPolicy above), and one whose
  // start went without one, begun by an earlier version, is given none: part
  // of it may have been recorded with settings that version did not keep.
  ctx.pinning = handshake(ctx)
    .then(() => (pinsPolicy ? pinPolicy(captureId, ctx) : pinnedPolicy(captureId)))
    // Recording starts, or resumes, with the policy pinned (see sendSession()).
    .then((record) => {
      run.blobs = filesBlobs(record);
      run.serverLimit = pinnedLimit(record);
      // What the server offered decides snapshots and screenshots: pinned off without blobs.
      if (record?.policy) {
        run.blobKinds = { large: fullBodies(record.policy), assets: record.policy.snapshots === true };
        if (run.shots) {
          run.shots.snapshots = record.policy.snapshots === true;
          run.shots.screenshots = record.policy.screenshots === true;
          // Agents armed from now on ask for snapshots only when they are recorded.
          run.agentShots = run.shots.snapshots || (run.shots.screenshots && !run.outlines);
          if (run.page) run.page.snapshots = run.agentShots;
        }
      }
      sendSession(run, record?.policy ?? null, { t: startedAt });
    })
    .catch((err) => console.warn('[har] policy', String(err)))
    .finally(() => {
      ctx.pinning = null;
    });

  // A resumed capture records that it resumed, with the policy it pinned, at
  // once when it has one, and what it may have missed meanwhile: since the
  // old worker last wrote the state, events that were never recorded, and
  // value links that do not cross the restart.
  if (resume && run.page) {
    if (!pinsPolicy) sendSession(run, prior?.policy ?? null);
    run.page.gap({ reason: sameSession ? 'worker-restart' : 'extension-reloaded', since: resume.aliveAt ?? null });
  }

  // After `live` is set, so a drain run ending meanwhile leaves it open.
  await syncKeepalive();
  // Registered before the tabs are attached, which then get it injected; a
  // resumed capture registers it again, as an extension reload drops it.
  if (askFirst) await unlessStopped(stopSignal, () => waitAtMost(VIEW_ORIGIN_WAIT_MS, handshake(ctx)));
  if (run.agents) await registerAgent(run);
  // A tab whose page does not answer is attached when it does, and is not
  // waited for: Start, and the Stop or Push now queued behind it, would
  // otherwise wait until its dialog was closed. Stop detaches it meanwhile.
  // The tabs open when a new capture starts have their pages recorded as
  // they are (navigate how existing); a resumed capture recorded them before.
  await unlessStopped(stopSignal, () => waitAtMost(ATTACH_WAIT_MS, attachEverything({ existing: !resume })));
  run.adopted();
  await scheduleTicks();

  // Start answers with the policy pinned, for the popup to show.
  await unlessStopped(stopSignal, () => ctx.pinning ?? Promise.resolve());
  if (uploader.enabled) {
    if (uploader.protocolMismatch) await writeState({ lastError: uploader.protocolMismatch });
    if (uploader.browseUrl) await writeState({ browseUrl: uploader.browseUrl });
  }

  // Sends the capture's start. A resumed capture's went out before, or goes
  // with its next upload, as does that of a capture Stop is waiting for. Only
  // this capture's uploads come first: an earlier capture still uploading
  // what it left does not hold it up.
  if (uploader.enabled && !resume) await unlessStopped(stopSignal, () => flush(captureId));

  return status();
}

/**
 * Whether a capture whose record is `record` files its large bodies as blobs:
 * its policy uses them (see usesBlobs() in policy.js: it keeps every body
 * with no limit, and its server offered the blobs feature at Start, or did
 * not answer then), and none of its uploads or handshakes has found the
 * server not to take them since (blobsOff). The blobs of a capture whose
 * server did not answer at Start are held here until one does (design
 * 4.10): uploaded to a server that takes them, put back inline otherwise
 * (see blobsWithdrawn() and inlineBatch()).
 */
function filesBlobs(record) {
  return Boolean(record?.uploadEnabled && usesBlobs(record.policy) && !record.blobsOff);
}

/** The request limit a capture's policy pinned from its server's handshake, or null. */
function pinnedLimit(record) {
  const limit = Number(record?.policy?.server?.maxChunkBytes);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

/**
 * An entry as a capture whose server takes blobs stores it: its large bodies
 * hashed and made references, with the blobs to store beside it (see
 * toReferences() in blobs.js), within what one blob op may take of the
 * server's limit, and what the local queue has room for. A failure keeps the
 * entry as it is, its bodies inline, as for a server without the feature.
 *
 * The server's limit is what this worker's handshake said, or until it
 * answers, what the capture's policy pinned from the handshake at Start: a
 * worker restarted while the server is out of reach has only the uploader's
 * conservative default, 20,000,000 bytes, and a body the server takes would
 * be left out as too large for it, for good. A capture whose server never
 * answered has no limit pinned: a body too large for the default stays in
 * its entry.
 */
async function fileBlobs(run, entry) {
  const { ctx } = run;
  const limit = !ctx.handshaken && run.serverLimit ? run.serverLimit : ctx.uploader.maxChunkBytes;
  try {
    return await toReferences(entry, {
      captureId: run.captureId,
      project: run.config.project,
      large: run.blobKinds.large,
      asset: run.blobKinds.assets ? isAsset : () => false,
      maxOpBytes: limit - BLOB_OP_MARGIN,
      // Unknown, before any handshake of the server has answered: a body too
      // large for the default stays inline, for the upload to cut when the
      // server's limit turns out smaller (see fitBeforeSend()).
      limitKnown: ctx.handshaken || Boolean(run.serverLimit),
      room: LOCAL_BLOBS_MAX - (await store.localBlobBytes()),
      // A body whose blob the capture holds already, as a script every page
      // loads, is referred to again at no cost, however full the queue is,
      // and one whose blob the server has however large its own op would be.
      kept: async (digest) => {
        const [row] = await store.blobRows(run.captureId, [digest]);
        return row?.size ? 'payload' : row?.state === 'present' ? 'server' : null;
      },
    });
  } catch (err) {
    console.warn('[har] blobs', String(err));
    return { entry, blobs: [] };
  }
}

// ---------------------------------------------------------------------------
// Snapshots and screenshots (snapshots.js)
// ---------------------------------------------------------------------------
//
// The snapshot recorder is pure; what it needs of Chrome is here. A
// snapshot surveys a tab's frames and has each chosen frame serialize
// itself through chrome.scripting, which runs a function in the agent's
// isolated world of a frame whether the agent is armed or not, and never
// in the page's: nothing passes through the page. A screenshot is the
// debugger's Page.captureScreenshot, as WebP, which Chrome encodes.

/** How long the survey of a tab's frames, and a frame's serialization, are waited for, in milliseconds. */
const SURVEY_MS = 1500;
const SERIALIZE_MS = 5000;

/** Run in every frame of a tab: what its agent says of the frame, or null. */
function surveyFrame() {
  try {
    return globalThis.__netcapture?.snapInfo?.() ?? null;
  } catch {
    return null;
  }
}

/** Run in one frame: its agent's snapshot of it (page/snapshot.js), or null. */
function serializeFrame(request) {
  try {
    return globalThis.__netcapture?.snapshot?.(request) ?? null;
  } catch {
    return null;
  }
}

/** Run in one frame: the digests of its parts stored, for its agent's sheet cache. */
function snapDoneIn(nonce, digests) {
  try {
    globalThis.__netcapture?.snapDone?.(nonce, digests);
  } catch {
    // An agent gone meanwhile.
  }
}

/** `promise`, or `fallback` once `ms` have passed. */
function within(ms, promise, fallback = null) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms, fallback)))]).finally(() => clearTimeout(timer));
}

/** The frame a snapshot's request goes to: by its document, so that a frame that loaded another meanwhile is not asked. */
const frameTarget = (tabId, frame) => (frame.documentId ? { tabId, documentIds: [frame.documentId] } : { tabId, frameIds: [frame.frameId] });

/** What the snapshot recorder of `run` needs of Chrome (see SnapshotRecorder in snapshots.js). */
function shotDeps(run) {
  return {
    async survey(tabId) {
      if (!chrome.scripting) return [];
      const results = await within(SURVEY_MS, chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: surveyFrame }).catch(() => null));
      const out = [];
      for (const report of Array.isArray(results) ? results : []) {
        const result = report?.result;
        if (!result || typeof result !== 'object' || !Array.isArray(result.path)) continue;
        // Never a frame of the netcapture server, or one the exclude filter
        // leaves out, nor a top frame whose page the capture does not record,
        // as one the tab loaded since its snapshot was asked for.
        if (result.top === true ? !run.page.recordable(result.url) : !run.page.frameMayArm({ frameUrl: result.url })) continue;
        const children = (Array.isArray(result.children) ? result.children : []).filter((c) => !c?.readable || run.page.frameMayArm({ frameUrl: c.url }));
        out.push({ ...result, children, frameId: report.frameId, documentId: report.documentId });
      }
      return out;
    },
    async serialize(tabId, frame, request) {
      const results = await within(SERIALIZE_MS, chrome.scripting.executeScript({ target: frameTarget(tabId, frame), func: serializeFrame, args: [request] }).catch(() => null));
      return Array.isArray(results) ? (results[0]?.result ?? null) : null;
    },
    done(tabId, frame, nonce, digests) {
      chrome.scripting?.executeScript({ target: frameTarget(tabId, frame), func: snapDoneIn, args: [nonce, digests] }).catch(() => {});
    },
    async shown(tabId) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab?.active) return false;
      const win = await chrome.windows.get(tab.windowId).catch(() => null);
      return Boolean(win) && win.state !== 'minimized';
    },
    async screenshot(tabId) {
      const target = { tabId };
      try {
        const metrics = await sendCommandWithin(target, 'Page.getLayoutMetrics', {}, SCREENSHOT_LIMITS.timeoutMs);
        // Device pixels to CSS pixels, from the two viewports Chrome reports.
        const css = Number(metrics?.cssVisualViewport?.clientWidth);
        const device = Number(metrics?.visualViewport?.clientWidth);
        const asked = screenshotParams(metrics, { dpr: css > 0 && device > 0 ? device / css : 1 });
        if (!asked) return { skipped: 'hidden' };
        const shot = await sendCommandWithin(target, 'Page.captureScreenshot', asked.params, SCREENSHOT_LIMITS.timeoutMs);
        return typeof shot?.data === 'string' ? { data: shot.data, w: asked.w, h: asked.h } : { skipped: 'timeout' };
      } catch {
        return { skipped: 'timeout' };
      }
    },
    hash: sha256,
    fits(blob) {
      return blobOpBytes({ captureId: run.captureId, project: run.config.project, ...blob }) <= blobLimit(run);
    },
    // What one blob op carries of a text: its payload as a JSON string, the op's other members aside.
    blobRoom() {
      const head = blobOpBytes({ captureId: run.captureId, project: run.config.project, digest: `sha256:${'0'.repeat(64)}`, bytes: 99_999_999, encoding: 'text', payload: '' });
      return blobLimit(run) - head + 2;
    },
    room: async () => LOCAL_BLOBS_MAX - (await store.localBlobBytes()),
    maskText: (html) => maskMarkup(html, run.page.mask ? run.page.liveText() : null),
    // A frame of the netcapture server, or one the exclude filter leaves out, is not named in its parent's snapshot.
    frameUrl: (url) => run.page.frameMayArm({ frameUrl: url }),
    // The requests under way when a snapshot is stitched, filed, at most
    // FILED_MS: an entry waits for the agents to sync before it is, and the
    // resources of a page just loaded would be missing from its snapshot.
    filed: () =>
      waitAtMost(
        FILED_MS,
        Promise.allSettled([...run.inflight]).then(() => run.writes),
      ),
  };
}

/** The most bytes one blob op of `run` may take: the request limit the server said, or assumed before it said, less a margin. */
function blobLimit(run) {
  const { ctx } = run;
  const limit = !ctx.handshaken && run.serverLimit ? run.serverLimit : ctx.uploader.maxChunkBytes;
  return limit - BLOB_OP_MARGIN;
}

/** How long a snapshot waits for the requests under way to be filed, in milliseconds. */
const FILED_MS = 3000;

/**
 * How a tab's current entry was reached, when that was always a GET: typed
 * or pasted, a bookmark, a start page, a search, a link. A form's submit
 * may be a POST, and an entry a person reloaded, or one restored, says
 * `reload` or `other` whatever it was loaded with.
 */
const GET_TRANSITIONS = new Set(['typed', 'address_bar', 'auto_bookmark', 'auto_toplevel', 'generated', 'keyword', 'keyword_generated', 'link']);

/**
 * Reload a tab open at Start (Reload open tabs at Start), so that its first
 * page is recorded whole: a page whose current entry was reached by a GET
 * (GET_TRANSITIONS) reloaded without the cache, and any other loaded again
 * at its URL, never submitted again. DevTools' Page.reload sends again what
 * the entry was loaded with, a POST included, with no prompt: a page a form
 * submitted and the person reloaded since says `reload`, and would repeat
 * an order. Through sendCommandWithin(), so that a tab showing a dialog
 * holds nothing up; it is reloaded once it answers. Only a web page on the
 * page sites, or with no page stream on, any web page recorded.
 */
async function reloadTab(run, tabId, url) {
  if (!run.reloadAtStart || !/^https?:/i.test(String(url ?? ''))) return;
  if (run.page && !run.page.recordable(url)) return;
  try {
    const history = await sendCommandWithin({ tabId }, 'Page.getNavigationHistory', {});
    const current = history?.entries?.[history.currentIndex];
    const again = /^https?:/i.test(String(current?.url ?? '')) ? current.url : url;
    if (GET_TRANSITIONS.has(current?.transitionType)) {
      await sendCommandWithin({ tabId }, 'Page.reload', { ignoreCache: true });
    } else {
      await sendCommandWithin({ tabId }, 'Page.navigate', { url: again });
    }
  } catch (err) {
    console.warn('[har] reload at start', String(err));
  }
}

/** How long Stop waits for the snapshots and screenshots of the tabs it records, in milliseconds. */
const SHOTS_FINAL_MS = 3000;

/**
 * Stop's snapshots: of each tab recorded whose page is on the page sites, as
 * it is now, and its screenshot, at most SHOTS_FINAL_MS, while the tabs are
 * attached; then nothing more is taken, and one not done is recorded as
 * not taken (SnapshotRecorder.final()).
 */
async function finalShots(run) {
  if (!run.shots) return;
  await run.shots.final(
    [...run.attached].filter((tabId) => run.shots.records(tabId)),
    SHOTS_FINAL_MS,
  );
}

/**
 * What an entry adds to the bytes waiting for an upload, as onEntry
 * estimates them: its bodies' sizes plus a fixed allowance for headers. A
 * response body that is a reference counts nothing: its chunk carries a few
 * dozen bytes of it.
 */
function pendingBytesOf(entry) {
  const content = entry.response?.content;
  return (referenceDigest(content) ? 0 : content?.size || 0) + (entry.request?.postData?.text?.length || 0) + 2048;
}

/**
 * Record a capture's session event, once: when it starts, once its policy is
 * pinned, which the event carries, and when it resumes. A capture stopped
 * before its server answered records it at Stop, with whatever policy is
 * pinned by then.
 */
function sendSession(run, policy, { t } = {}) {
  if (!run.page || run.sessionSent) return;
  run.sessionSent = true;
  run.page.session({ t, resumed: run.resumed, extension: chrome.runtime.getManifest().version, chrome: chromeVersion(), policy });
}

/**
 * Queue an event the page recorder made, after the writes before it, and
 * call for an upload once EVENTS_FLUSH.count are waiting, or
 * EVENTS_FLUSH.ms after the first of them, when the capture's uploads send
 * its events (see sendsEvents()). Events that stay here call for none: the
 * chunk such a call sends carries only the few entries queued by then, and
 * the entries' own triggers and the alarm decide.
 *
 * `blobs` are those its detail refers to, and `stored` is called once it
 * and they are. An event that cannot be queued, tried again as every write
 * is (see WRITE_ATTEMPTS in store.js), is counted as not kept, its blobs
 * with it: there is no version of a snapshot without them, as an entry has
 * without its body (see keepEntry()).
 */
function queueEvent(run, event, blobs = [], stored = null) {
  const { captureId, ctx } = run;
  queueWrite(run, async () => {
    try {
      await store.appendEvent(captureId, event, blobs);
    } catch (err) {
      return notKept(run, 'events', err);
    }
    stored?.();
    for (const blob of blobs) ctx.pendingBlobBytes += blob.payload.length;
    await writeState(
      {
        events: run.eventsBefore + run.page.stats.events,
        links: run.links?.stats.links ?? 0,
        outlines: run.page.outlineCount,
        ...(run.shots ? run.shots.counts : {}),
        ...(run.activity ? { logs: run.activity.counts.logs, storageEvents: run.activity.counts.storage } : {}),
      },
      { captureId },
    );
    if (!sendsEvents(ctx)) return;
    // Blobs waiting call for an upload once they come to as much as a batch may refer to.
    if (ctx.pendingBlobBytes >= BLOB_BATCH.bytes) flushSoon(captureId);
    // Counted once stored, so that the upload it calls for finds it queued.
    ctx.pendingEvents += 1;
    if (ctx.pendingEvents >= EVENTS_FLUSH.count) {
      flushSoon(captureId);
    } else if (!ctx.eventTimer) {
      ctx.eventTimer = setTimeout(() => {
        ctx.eventTimer = null;
        if (live === run && !run.stopping) flushSoon(captureId);
      }, EVENTS_FLUSH.ms);
    }
  });
}

/**
 * Queue an entry, and the blobs it made, as fileBlobs() filed it, with what
 * it adds to `assets`, the assets map of a capture whose bodies are filed,
 * and resolve to what was queued, { entry, blobs }. A store write that
 * fails is tried again (see WRITE_ATTEMPTS in store.js); one that still
 * fails with blobs to write, as when Chrome cannot write them, has the
 * entry queued with the bodies that refer to them left out, `_bodySkipped:
 * 'write-failed'`, so that its request is recorded, and each such body
 * counted as not kept. Resolves to null when not even that could be, or the
 * entry made no blob, the entry counted as not kept.
 *
 * The map takes an asset once it is stored, from the entry as it was: a
 * snapshot names what the map says, and an entry whose body was left out,
 * or that was not kept at all, gives it no body to name.
 */
async function keepEntry(run, filed, assets = null) {
  const queue = async (entry, blobs) => {
    await store.appendEntry(run.captureId, entry, blobs, assets?.adds(entry) ?? null);
    assets?.note(entry);
  };
  try {
    await queue(filed.entry, filed.blobs);
    return filed;
  } catch (err) {
    const entry = withoutBlobs(filed.entry, new Map(filed.blobs.map((blob) => [blob.digest, 'write-failed'])));
    if (entry !== filed.entry) {
      try {
        await queue(entry, []);
        const left = ['response', 'request'].filter((part) => entry[part] !== filed.entry[part]).length;
        notKept(run, 'bodies', err, left);
        return { entry, blobs: [] };
      } catch (again) {
        notKept(run, 'entries', again);
        return null;
      }
    }
    notKept(run, 'entries', err);
    return null;
  }
}

/**
 * Count what a capture could not keep in this browser, even after its
 * write was tried again: `n` more of `kind` ('entries', 'bodies', 'pages'
 * or 'events') in its state, with `err`, which the popup shows, and in the
 * worker's log. Nothing is lost without a trace.
 */
function notKept(run, kind, err, n = 1) {
  console.warn(`[har] not kept (${kind}):`, String(err));
  // Counted on the run, at once, so that two failures together both count.
  const counted = { entries: 0, bodies: 0, pages: 0, events: 0, ...run.notKept };
  run.notKept = { ...counted, [kind]: counted[kind] + n, error: String(err) };
  writeState({ notKept: run.notKept }, { captureId: run.captureId }).catch(() => {});
}

/**
 * Run `work`, a write of what a capture recorded, after the writes before
 * it, which must stay in order, and resolve once it has, whether it failed
 * or not: one that fails loses only what it was for, which the work counts
 * (see notKept()), and the writes after it go on. Chained as they were, one
 * failure failed every write after it, unseen, for the rest of the capture.
 */
function queueWrite(run, work) {
  run.writes = run.writes.then(work).catch((err) => console.warn('[har] write', String(err)));
  return run.writes;
}

/**
 * Stop recording, in two phases, so that no single event of the service
 * worker runs long: Chrome ends a worker whose event runs past five minutes,
 * and an upload against a slow server, request timeouts and all, can take
 * that long.
 *
 * The first runs here, inside the popup's message, one at a time with Start
 * and the resume (see serially()): it detaches the tabs, queues everything
 * recorded, marks the capture stopped and answers. The second, the upload of
 * what is left and the finish, is the drain's (see drain()), which starts at
 * once and runs from the flush alarm under the keepalive; a Start can begin
 * meanwhile.
 */
async function stop() {
  if (!live) return status();
  const ctx = live;
  ctx.stopping = true;
  // An agent's hello waiting for the tabs to be attached waits no more.
  ctx.adopted?.();
  // What a socket still open now is taken to have lasted until.
  const endedAt = Date.now();

  // No flush starts while the last entries are being filed; the drain sets
  // the alarm again for what is left.
  await chrome.alarms.clear(FLUSH_ALARM);
  // A worker restarted from here on finishes this Stop rather than resuming
  // the capture (see finishInterruptedStop()).
  await writeState({ stopping: true, endedAt }, { now: true });
  for (const timer of ctx.reattach.values()) clearTimeout(timer);
  ctx.reattach.clear();
  // The armed agents hand over what they still hold, while the tabs are
  // attached, and are then recorded no more; then the snapshots and
  // screenshots of the pages as they are, which need the debugger too.
  await finalAgents(ctx);
  await finalShots(ctx);
  const agentTabs = new Set([...ctx.attached, ...[...ctx.ports].map((binding) => binding.tabId)]);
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
  if (ctx.agents) {
    for (const tabId of agentTabs) disarmTab(ctx, tabId);
    await unregisterAgent();
  }
  await ctx.capture.drain({ endedAt });
  if (ctx.page) {
    // Recorded before its server answered: the session event goes now.
    sendSession(ctx, (await store.getCapture(ctx.captureId))?.policy ?? null);
    // Storage the agents handed over at Stop, masked and recorded, and the gaps of the caps.
    await ctx.activity?.drain();
    // Navigations still waiting for their titles, and dialogs still open.
    await ctx.page.drain();
  }
  clearTimeout(ctx.ctx.eventTimer);
  await ctx.writes.catch(() => {});
  await chrome.storage.session?.remove(LIVE_KEY).catch(() => {});

  const { captureId } = ctx;
  const record = await store.updateCapture(captureId, { stopped: true, endedAt, entries: ctx.capture.stats.entries });
  live = null;

  const end = {
    recording: false,
    stopping: false,
    draining: uploadable(record),
    endedAt,
    pending: (await store.counts(captureId)).entries,
  };
  if (stuck.length) {
    const tabs = stuck.map((t) => `${t.url ? ctx.capture.maskUrl(t.url) : `tab ${t.tabId}`}: ${t.message}`).join('; ');
    end.detachError = `${stuck.length} tab${stuck.length > 1 ? 's' : ''} could not be detached, and may still show the debugging banner until closed (${tabs}).`;
  }
  await writeState(end, { now: true });
  // The second phase, from the flush alarm, and from now: not awaited, since
  // it is not this message's work. Should this worker go, the alarm or the
  // keepalive starts the next, which picks the drain up (see drain()). The
  // keepalive stays while any drain needs it, an earlier capture's included.
  await scheduleTicks();
  if (end.draining) drainSoon();
  await syncKeepalive();
  return status();
}

/**
 * Finish a Stop whose first phase a worker restart cut short: the state says
 * recording, and stopping. Resuming the capture would attach the tabs again,
 * so this worker does what is left of the first phase that it can: it
 * detaches every tab, which may still be held, and marks the capture stopped.
 * What the old worker had not filed yet went with it, as on any restart.
 */
async function finishInterruptedStop(state) {
  await detachAll(new Set());
  await unregisterAgent();
  await chrome.storage.session?.remove(LIVE_KEY).catch(() => {});
  const record = await store.updateCapture(state.captureId, { stopped: true, endedAt: state.endedAt ?? Date.now() });
  await writeState(
    { recording: false, stopping: false, draining: uploadable(record), pending: (await store.counts(state.captureId)).entries },
    { now: true },
  );
  // The old worker's keepalive is still open. The drain that follows keeps
  // it while it has something to upload.
  await syncKeepalive();
}

// ---------------------------------------------------------------------------
// Uploads
// ---------------------------------------------------------------------------

/** Per capture: how it is uploaded, kept for the worker's life. See contextFor(). */
const contexts = new Map();
/** Per capture: its uploads, one after another. See onChain(). */
const chains = new Map();
/** Captures with an upload queued by flushSoon() that has not run yet. */
const flushQueued = new Set();

/**
 * Whether a capture's queue can be uploaded: it was recorded with uploads on,
 * and with its settings, the server among them, pinned. A capture recorded by
 * 1.0.0 has none, and its project is not known (see upgradeFrom1() in
 * store.js): its entries stay for Save .har, or Discard.
 */
function uploadable(record) {
  return Boolean(record?.uploadEnabled && record.settings && !record.finished);
}

/**
 * Why a capture's page activity stays in this browser rather than going to
 * its server: 'server' when the server does not keep events (it does not
 * list the events feature), 'refused' when it took a chunk without counting
 * its events (see uploadQueued()), or null. Only for a capture that records
 * page activity, and uploads.
 *
 * Whether the server keeps events is what uploads go by: what its handshake
 * says now, in this worker, else what the last one an upload went by said,
 * which the capture's record keeps once its context is gone, as after its
 * finish or a worker restart (see noteServerEvents()), else what the server
 * offered when the capture started. Not known, as when no handshake has
 * answered yet, it is not said to be held: nothing is sent meanwhile.
 */
function eventsHeld(record) {
  if (!recordsPageActivity(record?.policy) || !record.uploadEnabled) return null;
  if (record.eventsRefused) return 'refused';
  return serverKeepsEvents(record) === false ? 'server' : null;
}

/** Whether a capture's server keeps events, as eventsHeld() reads it: true, false, or null when not known. */
function serverKeepsEvents(record) {
  const ctx = contexts.get(record.captureId);
  if (ctx?.handshaken) return ctx.uploader.features.includes('events');
  if (typeof record.serverEvents === 'boolean') return record.serverEvents;
  return offeredAtStart(record);
}

/** Whether a capture's server offered events when it started, as its policy pinned: null when it did not answer. */
function offeredAtStart(record) {
  const offered = record.policy?.server;
  return offered && typeof offered === 'object' ? Boolean(offered.events) : null;
}

/**
 * Keep on a capture's record whether its server keeps events, as the
 * handshake its uploads go by says: what the popup shows once the capture's
 * context is gone (see eventsHeld()). Only for a capture that records page
 * activity. Resolves to the record.
 *
 * A server that kept the capture's events and no longer lists the feature,
 * as one whose operator turned it off, is sent no more of them: they stay
 * here, and a gap says so, as for a server that took a chunk without
 * counting its events (see refusedEvents()).
 */
async function noteServerEvents(record, ctx) {
  if (!recordsPageActivity(record.policy)) return record;
  const keeps = ctx.uploader.features.includes('events');
  if (record.serverEvents === keeps) return record;
  const kept = typeof record.serverEvents === 'boolean' ? record.serverEvents : offeredAtStart(record);
  const updated = (await store.updateCapture(record.captureId, { serverEvents: keeps })) ?? record;
  if (kept === true && !keeps && !record.eventsRefused) {
    await refusedEvents(record.captureId, await store.oldestEvents(record.captureId, MAX_BATCH_EVENTS));
  }
  return updated;
}

/**
 * Whether a capture's uploads send its events, as far as its upload context
 * knows: its server's handshake lists the events feature, and the capture
 * has not had a chunk taken without its events counted (see uploadQueued()).
 */
function sendsEvents(ctx) {
  return Boolean(ctx.handshaken && ctx.uploader.features.includes('events') && !ctx.eventsRefused);
}

/** The events a batch carries, for its chunk's events field, or undefined when it carries none. */
const eventsOf = (batch) => (batch.eventKeys?.length ? batch.events : undefined);

/**
 * Whether a capture's uploads send its large bodies as blobs: its server's
 * handshake lists the blobs feature, and none of its uploads has found the
 * server not to take them since (see blobsRefused()). Otherwise an entry
 * that refers to blobs is sent with its bodies inline (see inlineBatch()).
 */
function takesBlobs(ctx) {
  return Boolean(ctx.handshaken && ctx.uploader.features.includes('blobs') && !ctx.blobsOff);
}

/**
 * What uploading a capture needs: its uploader, and the batch size learnt
 * from the server. The live capture's is made by start(). A stopped one's is
 * made from its record, the first time it is needed by this worker: its own
 * settings and project, and the secret as Settings holds it now, so that a
 * secret corrected since is used. Its uploads ask for the handshake until
 * one gets through (see handshake()).
 */
async function contextFor(record) {
  if (live?.captureId === record.captureId) return live.ctx;
  const config = captureConfig(await loadConfig(), { resume: record });
  let ctx = contexts.get(record.captureId);
  if (!ctx) {
    ctx = {
      captureId: record.captureId,
      config,
      uploader: new Uploader(config),
      handshaken: false,
      handshaking: null,
      pinning: null,
      maxBatchBytes: config.flushBytes,
      pendingBytes: 0,
      pendingEvents: 0,
      eventTimer: null,
      eventsRefused: Boolean(record.eventsRefused),
      blobsOff: record.blobsOff ?? null,
    };
    contexts.set(record.captureId, ctx);
  } else if (ctx.uploader.secret !== config.ingestSecret) {
    const learnt = ctx.uploader;
    ctx.uploader = new Uploader(config);
    // Everything the handshake learnt, the features included: the start
    // still to be sent carries its policy only to a server that lists them.
    Object.assign(ctx.uploader, {
      maxChunkBytes: learnt.maxChunkBytes,
      serverProtocol: learnt.serverProtocol,
      ui: learnt.ui,
      viewOrigin: learnt.viewOrigin,
      features: learnt.features,
    });
  }
  ctx.config = config;
  return ctx;
}

/**
 * Ask the capture's server what it accepts and offers, unless it has
 * answered already, and resolve once it has, or failed to: a handshake
 * under way is waited for rather than asked again. The batch size comes down
 * to the server's limit. A server that answers without capabilities, as one
 * that does not implement the handshake, has answered (see
 * Uploader.handshake()).
 *
 * Until one answers, a capture's uploads send nothing and ask again each
 * time (see uploadQueued()), the live capture's included: without an answer
 * its start cannot tell whether the server keeps a policy, and its chunks
 * whether they fit.
 */
function handshake(ctx) {
  if (!ctx.uploader.enabled || ctx.handshaken) return Promise.resolve();
  ctx.handshaking ??= ctx.uploader
    .handshake()
    .then(async (caps) => {
      ctx.handshaken = Boolean(caps);
      ctx.maxBatchBytes = Math.min(ctx.maxBatchBytes, ctx.uploader.maxChunkBytes);
      if (caps) rememberFeatures(ctx.config.serverBase, ctx.uploader);
      if (caps) viewOriginLearnt(ctx.config.serverBase, ctx.uploader.viewOrigin);
      if (caps && !ctx.uploader.features.includes('blobs')) await blobsWithdrawn(ctx);
    })
    .finally(() => {
      ctx.handshaking = null;
    });
  return ctx.handshaking;
}

/**
 * Stop filing blobs for a capture whose policy uses them, when its server's
 * handshake does not list the feature: one that did not answer at Start,
 * or that no longer lists it, as after a worker restart once its operator
 * turned it off. Its bodies would otherwise still be hashed into this
 * browser's queue, against its 1 GiB, only to go inline at upload (see
 * inlineBatch()). Best-effort: an upload finds the same, as a have it does
 * not know.
 */
async function blobsWithdrawn(ctx) {
  if (ctx.blobsOff) return;
  try {
    const record = await store.getCapture(ctx.captureId);
    if (usesBlobs(record?.policy) && !record.blobsOff) {
      await blobsRefused(ctx.captureId, ctx, 'handshake', 'the server does not list the blobs feature');
    }
  } catch (err) {
    console.warn('[har] blobs', String(err));
  }
}

/** How long the features a server last listed are taken to hold, for the popup's notes. */
const FEATURES_KEPT_MS = 10 * 60_000;

/**
 * Keep what a server said it offers, for the popup, which says before Start
 * when page activity would stay in this browser, and when snapshots and
 * screenshots would not be kept and how large a body the server takes (see
 * paintPageNote() in popup.js): its features and its request limit; and for
 * the next Start, the origin of its snapshot viewer when it names one.
 * Best-effort.
 */
function rememberFeatures(serverBase, { features, maxChunkBytes = null, viewOrigin = null }) {
  return chrome.storage.local.set({ serverFeatures: { serverBase, features, maxChunkBytes: Number.isSafeInteger(maxChunkBytes) ? maxChunkBytes : null, viewOrigin, at: Date.now() } }).catch(() => {});
}

/**
 * Record nothing on `origin` from now on, when a handshake of the live
 * capture's server names it as where its snapshot viewer is served from and
 * the capture did not know it: tabs showing it now are let go, as a tab that
 * goes there is (see attachTab()), a frame of it in a recorded page has
 * nothing kept (see Capture.onServer), and what was queued there meanwhile,
 * a token in its URLs among it, goes (see takeBackServerPages()), before any
 * upload (see uploadQueued()). The agent's registration stays as it is: no
 * agent is armed there, and the next Start excludes it.
 */
function viewOriginLearnt(serverBase, origin) {
  const run = live;
  if (!origin || !run?.capture || run.config.serverBase !== serverBase || !run.capture.addServerOrigin(origin)) return;
  run.takingBack = takeBackServerPages(run);
  chrome.tabs
    .query({})
    .then((tabs) => Promise.all(tabs.filter((tab) => tab.id != null && run.capture.onServer(tab.pendingUrl || tab.url)).map((tab) => letGo(run, tab.id))))
    .catch((err) => console.warn('[har] view origin', String(err)));
}

/**
 * Take out of a capture's queue what was recorded on the origins it records
 * nothing on, one of which it has just learnt: entries, pages and events, by
 * their URLs and the pages they were filed under. After the writes under way.
 * The first handshake comes before the first upload, so this is all there is.
 */
function takeBackServerPages(run) {
  const pages = run.capture.pagesOnServer();
  return queueWrite(run, async () => {
    const entries = await store.dropQueued(run.captureId, {
      entry: (entry) => pages.has(entry.pageref) || run.capture.onServer(entry.request?.url),
      page: (page) => pages.has(page.id),
      event: (event) => pages.has(event.page) || run.capture.onServer(event.url),
    });
    run.capture.stats.entries -= entries;
    await writeState({ entries: run.capture.stats.entries }, { captureId: run.captureId });
  });
}

/**
 * Ask the configured server what it offers, unless it was asked in the last
 * FEATURES_KEPT_MS. The popup asks for this as it opens.
 */
async function learnFeatures(config) {
  const { serverFeatures } = await chrome.storage.local.get({ serverFeatures: null });
  if (serverFeatures?.serverBase === config.serverBase && Date.now() - serverFeatures.at < FEATURES_KEPT_MS) return;
  const uploader = new Uploader(config);
  if (await uploader.handshake()) {
    await rememberFeatures(config.serverBase, uploader);
    viewOriginLearnt(config.serverBase, uploader.viewOrigin);
  }
}

/** Chrome's major version, for the policy. */
function chromeVersion() {
  return Number(/Chrome\/(\d+)/.exec(globalThis.navigator?.userAgent ?? '')?.[1]) || null;
}

/**
 * Pin a capture's policy, unless its record holds one: resolve the record of
 * its pinned settings against what its server offered (see resolvePolicy()
 * in policy.js), and keep it in the capture's record, in its start if that
 * is still to be sent, and in the state the popup shows. Pinned once, and
 * never changed: a resume reads it back. Resolves to the capture's record.
 *
 * Called when the Start's handshake has answered, or failed, in which case
 * the server's offer is pinned as unknown; and before a start is sent
 * without one (see sendStart()).
 */
async function pinPolicy(captureId, ctx) {
  const record = await store.getCapture(captureId);
  if (!record || record.policy) return pinnedPolicy(captureId, record);
  const { uploader } = ctx;
  // Settings pinned without Mask credentials were pinned by release 1.0.1,
  // which did not mask, for a start it left unsent (see sendStart()):
  // whatever the capture masked since the update, what it recorded before
  // was not masked, and its policy says so. Release 1.0.0 left no unsent
  // start, and a capture it began is given no policy.
  const maskedThroughout = Boolean(record.settings) && 'maskCredentials' in record.settings;
  const policy = resolvePolicy({
    record: ctx.config.record,
    settings: maskedThroughout ? ctx.config : { ...ctx.config, maskCredentials: false },
    maskRules: MASK_RULES,
    server: !uploader.enabled ? null : ctx.handshaken ? { features: uploader.features, maxChunkBytes: uploader.maxChunkBytes } : 'unknown',
    pages: ctx.config.pages,
    extension: chrome.runtime.getManifest().version,
    chrome: chromeVersion(),
  });
  const pinned = await store.updateCapture(captureId, (r) =>
    r.policy ? r : { ...r, policy, unsentStart: r.unsentStart ? { ...r.unsentStart, policy } : r.unsentStart },
  );
  return pinnedPolicy(captureId, pinned);
}

/** Show the policy a capture's record holds, if any, in the state; resolves to the record. */
async function pinnedPolicy(captureId, record = undefined) {
  const current = record === undefined ? await store.getCapture(captureId) : record;
  if (current?.policy) await writeState({ policy: current.policy }, { captureId });
  return current;
}

/**
 * Run `work` for a capture after everything already queued for it, and
 * resolve to what it returned.
 *
 * One capture's uploads run one at a time, so a seq is never sent by two at
 * once; different captures' go side by side, so a capture still uploading what
 * it left does not hold up the next one's. Awaiting the returned promise waits
 * for a run beginning no earlier than this call, which is what Stop needs.
 */
function onChain(captureId, work) {
  const run = (chains.get(captureId) ?? Promise.resolve())
    .then(work)
    .catch((err) => {
      console.warn('[har] upload', String(err));
      return { error: err };
    });
  chains.set(captureId, run);
  run.then(() => {
    if (chains.get(captureId) === run) chains.delete(captureId);
  });
  return run;
}

/** Upload what a capture has queued, after its uploads under way. Resolves to what runFlush() returned. */
function flush(captureId, opts = {}) {
  return onChain(captureId, () => runFlush(captureId, opts));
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
function flushSoon(captureId) {
  if (flushQueued.has(captureId)) return;
  flushQueued.add(captureId);
  flush(captureId).finally(() => flushQueued.delete(captureId));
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
async function runFlush(captureId, opts = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const result = await uploadQueued(captureId, opts);
    if (!result?.tooLarge || attempt >= TOO_LARGE_RETRIES) return result;
  }
}

/**
 * Upload a capture's queue: one batch, or with `final` all of it, and for a
 * stopped capture whose queue is empty, its finish (see finishCapture()).
 * `deadline` stops a final run from starting another batch after it.
 *
 * Resolves to null when it ran out of work or time, { finished } once a
 * stopped capture is all uploaded, { tooLarge, error } after a 413 that
 * leaves a smaller retry, and { error } after any other failure, which
 * leaves the batch to be sent again.
 */
async function uploadQueued(captureId, { final = false, deadline = Infinity } = {}) {
  let record = await store.getCapture(captureId);
  if (!record || !uploadable(record)) return null;
  const ctx = await contextFor(record);
  if (!ctx.uploader.enabled) return { error: new Error('no ingest secret is set: open Settings to set one') };
  await handshake(ctx);
  // Nothing goes before the server has said what it accepts and offers: a
  // start sent meanwhile would go without its policy to a server that keeps
  // one, and once acknowledged would never be sent again, and a start sent
  // again after a worker restart would replace the one that carried it.
  // Held locally, and asked again with the next upload.
  if (!ctx.handshaken) {
    const err = new Error(`the server did not say what it accepts (${ctx.uploader.handshakeError ?? 'no answer'}); nothing is sent until it does`);
    await reflect(record, { lastError: err.message });
    return { error: err };
  }
  // Pinned once the Start's handshake has answered: the start carries it.
  if (ctx.pinning) {
    await ctx.pinning;
    record = (await store.getCapture(captureId)) ?? record;
  }
  // What the handshake took back waits behind the writes under way, and goes first.
  if (live?.captureId === captureId) await live.takingBack;
  // Whether the events go, as this handshake says, kept for the popup.
  record = await noteServerEvents(record, ctx);

  let batch = null;
  let sent = null; // the seq the batch went out under
  try {
    record = await sendStart(record, ctx);
    for (;;) {
      // Events go only to a server that keeps them: one that lists the
      // events feature, and has not since taken a chunk without counting
      // its events. Otherwise they stay queued here, for Save .har.
      ctx.eventsRefused = Boolean(record.eventsRefused);
      const withEvents = sendsEvents(ctx);
      if (!withEvents) ctx.pendingEvents = 0;
      // The batch pinned for the next seq, or a new one pinned now (see
      // store.pinBatch()). maxBatchBytes is the whole chunk, as the server
      // counts it, so the batch has what the envelope leaves.
      batch = await store.pinBatch(captureId, {
        maxEntries: ctx.config.flushEntries,
        maxBytes: ctx.maxBatchBytes - ctx.uploader.chunkOverhead(captureId, record.seq + 1, [], withEvents ? [] : undefined),
        events: withEvents,
        maxBlobBytes: BLOB_BATCH.bytes,
      });
      // Discarded meanwhile.
      if (!batch) return null;
      if (!batch.entries.length && !batch.pages.length && !batch.events.length) {
        return record.stopped ? await finishCapture(record, ctx) : null;
      }
      if (await fitBeforeSend(captureId, ctx, batch)) continue;
      // Every blob the batch refers to on the server first, or its bodies
      // inline, as the server takes them; or, with its time up, the rest of
      // its blobs left to the next run.
      const provided = await provideBlobs(captureId, ctx, batch, deadline);
      if (provided === 'later') return null;
      if (provided) continue;

      sent = { seq: batch.seq };
      const refs = referencesOf(batch.entries, eventsOf(batch) ?? []).size;
      const reply = await ctx.uploader.chunk(captureId, batch.seq, batch.entries, batch.pages, eventsOf(batch), { refs });
      // A server with the blobs feature counts the blobs a chunk refers to.
      // One that does not, as one rolled back to a version without it, or
      // whose operator turned it off since the handshake, stored the
      // references as members it does not know: the seq is sent again, with
      // its bodies inline, the one seq sent again with other content than it
      // was pinned with, and no blob is used for the capture again.
      if (refs && reply?.refs !== refs) {
        await blobsRefused(captureId, ctx, 'refs', `the server did not count the blobs chunk ${batch.seq} refers to (${typeof reply?.refs === 'number' ? `${reply.refs} of ${refs}` : 'no count'})`);
        await inlineBatch(captureId, ctx, batch);
        continue;
      }
      // A server with the events feature counts the events it stored. One
      // that does not, as one rolled back to a version without it, did not
      // keep them: they stay here, and none is sent to it again.
      const refused = batch.events.length > 0 && reply?.events !== batch.events.length;
      // The local copy is dropped only after the server acknowledged the chunk,
      // and in the same transaction that records its seq as used.
      record = await store.commitBatch(captureId, batch, { keepEvents: refused });
      ctx.pendingBytes = Math.max(0, ctx.pendingBytes - batch.bytes);
      ctx.pendingEvents = Math.max(0, ctx.pendingEvents - batch.events.length);
      if (refs) ctx.pendingBlobBytes = (await store.blobsWaiting(captureId)).bytes;
      // Discarded meanwhile.
      if (!record) return null;
      ctx.eventsRefused = Boolean(record.eventsRefused);
      // A batch pinned with events goes with them to a server that withdrew
      // the feature since, whose gap noteServerEvents() recorded already.
      if (refused && record.serverEvents !== false) await refusedEvents(captureId, batch.events);
      await reflect(record, { lastError: null, retryAt: null });
      if (!final && batch.entries.length < ctx.config.flushEntries && batch.events.length < MAX_BATCH_EVENTS) return null;
      if (Date.now() > deadline) return null;
    }
  } catch (err) {
    // A 413 means the batch itself is too large, so retrying it unchanged would
    // fail forever.
    if (err?.tooBig) {
      const halved = () =>
        Math.max(64_000, Math.min(ctx.uploader.maxChunkBytes, Math.floor(ctx.maxBatchBytes / 2)));
      if (batch?.entries.length === 1) {
        // A batch of one entry is refused for that entry's size, or for the
        // pages and events beside it, and pinBatch always takes the oldest
        // entry, so a smaller batch alone cannot help: the entry would be
        // refused forever and hold up the queue. It is cut down only when it
        // does not fit on its own, and a copy cut down to fit is stored in
        // its place; what is beside it can always go in the next chunk (see
        // selectBatch()). A server's 413 says what it accepts, so the entry
        // is cut only when it is larger than that, alone in a chunk, and the
        // copy keeps everything up to it. The batch size is not halved, since
        // it was not the cause. A proxy's 413 says nothing: the batch size is
        // halved, which sends the entry alone, and only an entry refused alone
        // is cut to half the batch size, halving on each further 413.
        let room = null;
        if (err.maxChunkBytes) {
          ctx.maxBatchBytes = Math.min(ctx.maxBatchBytes, err.maxChunkBytes);
          room = err.maxChunkBytes - ctx.uploader.chunkOverhead(captureId, sent.seq);
        } else {
          ctx.maxBatchBytes = halved();
          if (!batch.pages.length && !batch.events.length) room = ctx.maxBatchBytes;
        }
        if (room != null && byteSize(batch.entries[0]) > room) {
          await store.replaceEntry(captureId, batch.keys[0], fitEntry(batch.entries[0], room));
        }
      } else if (batch && !batch.entries.length && batch.events.length === 1) {
        // An event refused alone, as an outline of up to 262,144 bytes can be
        // by a server or a proxy that takes less: cut down as an entry is, to
        // what the 413 says, or to half the batch size, halving on each
        // further 413, and only when no page beside it could be the cause.
        let room = null;
        const overhead = ctx.uploader.chunkOverhead(captureId, sent.seq, [], []);
        if (err.maxChunkBytes) {
          ctx.maxBatchBytes = Math.min(ctx.maxBatchBytes, err.maxChunkBytes);
          room = err.maxChunkBytes - overhead;
        } else {
          ctx.maxBatchBytes = halved();
          if (!batch.pages.length) room = ctx.maxBatchBytes - overhead;
        }
        if (room != null && byteSize(batch.events[0]) > room) {
          await store.replaceEvent(captureId, batch.eventKeys[0], fitEvent(batch.events[0], room));
        }
      } else {
        // Halve the limit, so that the retry picks a smaller batch.
        ctx.maxBatchBytes = halved();
      }
      // The server stored none of this batch, so the retry pins a new one
      // under the same seq: smaller, or led by the copy cut down to fit,
      // with whatever fits behind it. Pinned as it was, the copy went alone,
      // and while recording the entries behind it waited for the next tick.
      await store.unpin(captureId);
    }
    // Nothing was deleted. After a 413 the new batch goes out at once (see
    // runFlush); otherwise the pinned batch goes out again on the next tick.
    await reflect(record, { lastError: String(err.message || err) });
    return err?.tooBig ? { tooLarge: true, error: err } : { error: err };
  }
}

/**
 * Cut down, before it is sent, a batch's only entry when it is larger than
 * the server accepts in one request, as the handshake, or a 413 since, said;
 * resolves to true when it did, and the batch is to be pinned again.
 *
 * A body up to the cap can be larger than that: No limit keeps what Chrome
 * keeps, up to 32 MiB, and a server on Vercel takes 4,000,000 bytes. Sent as
 * it is, the entry was refused with a 413 first, and the refusal of a
 * platform in front of the server, which names no limit, halved the batch
 * size for the rest of the capture as well. An entry larger than the batch
 * size goes alone (see selectBatch()), so nothing else in the batch is the
 * cause. It is cut as after a 413 (see fitEntry()), with its bodies marked
 * 'too-large-for-server', and stored in its place. A batch that could never
 * fit was never stored by the server, so the batch pinned again under the
 * same seq, led by the cut copy with what fits after it, replaces nothing.
 * One that cannot be cut further is sent as it is.
 *
 * An entry that fits on its own is never cut for what is beside it. A batch
 * pinned before the limit came down can be over it with its pages and
 * events alone to blame: it is pinned again, within the limit, which leaves
 * them for the next chunk.
 */
async function fitBeforeSend(captureId, ctx, batch) {
  if (!batch.entries.length && batch.events.length) return fitEventBeforeSend(captureId, ctx, batch);
  if (batch.entries.length !== 1) return false;
  const limit = ctx.uploader.maxChunkBytes;
  const [entry] = batch.entries;
  const size = byteSize(entry);
  if (size <= limit - ctx.uploader.chunkOverhead(captureId, batch.seq, batch.pages, eventsOf(batch))) return false;
  const room = limit - ctx.uploader.chunkOverhead(captureId, batch.seq);
  if (size <= room) {
    ctx.maxBatchBytes = Math.min(ctx.maxBatchBytes, limit);
    await store.unpin(captureId);
    return true;
  }
  const cut = fitEntry(entry, room, 'too-large-for-server');
  if (byteSize(cut) >= size) return false;
  await store.replaceEntry(captureId, batch.keys[0], cut);
  await store.unpin(captureId);
  return true;
}

/**
 * As fitBeforeSend(), for a batch of events with no entry, whose oldest
 * event goes even when it is larger than the batch size (see
 * selectBatch()): one larger than the server accepts in a chunk on its own,
 * as an outline of up to 262,144 bytes can be, is cut down to fit (see
 * fitEvent() in page.js) and stored in its place, rather than refused on
 * every attempt, which would hold up the queue and the finish behind it.
 * Resolves to true when it was, and the batch is to be pinned again.
 */
async function fitEventBeforeSend(captureId, ctx, batch) {
  const [event] = batch.events;
  const size = byteSize(event);
  const room = ctx.uploader.maxChunkBytes - ctx.uploader.chunkOverhead(captureId, batch.seq, [], []);
  if (size <= room) return false;
  const cut = fitEvent(event, room);
  if (byteSize(cut) >= size) return false;
  await store.replaceEvent(captureId, batch.eventKeys[0], cut);
  await store.unpin(captureId);
  return true;
}

/**
 * Make sure the capture's server has every blob a batch's entries refer to,
 * before the chunk goes: `have` for those not known to be there, then the
 * upload of those it lacks, BLOB_UPLOADS at a time (see blobPlan() in
 * blobs.js), each kept as present as soon as it is uploaded. Resolves to
 * true when the batch changed and is to be pinned again: when the server
 * does not take blobs, its entries go inline (see inlineBatch()); and a body
 * whose blob the server refused, now or for an earlier batch of the
 * capture, is left out of its entry, marked 'blob-rejected', or
 * 'too-large-for-server' when it refused it as too large (413), before the
 * chunk is first sent, and the blob is asked about and uploaded no more. A
 * failure of any other kind, as a server too busy (503) or one that does not
 * answer, fails the upload, nothing changed, and it is tried again. Resolves
 * to 'later' when `deadline` passed before every blob was uploaded: no
 * upload starts after it, and the next run uploads the rest.
 */
async function provideBlobs(captureId, ctx, batch, deadline = Infinity) {
  // The blobs of the events it carries too: a snapshot's documents, parts and resources, a screenshot's image.
  const digests = [...referencesOf(batch.entries, eventsOf(batch) ?? [])];
  if (!digests.length) return false;
  if (!takesBlobs(ctx)) return inlineBatch(captureId, ctx, batch);
  const rows = await store.blobRows(captureId, digests);
  const { ask, upload, refused: before } = blobPlan(rows);
  const missing = new Set(upload);
  for (let i = 0; i < ask.length; i += HAVE_MAX) {
    const part = ask.slice(i, i + HAVE_MAX);
    let reply;
    try {
      reply = await ctx.uploader.have(captureId, part);
    } catch (err) {
      if (err.status !== 400) throw err;
      reply = null;
    }
    // An op the server does not know, as from one whose operator turned
    // blobs off since the handshake, or an answer that is not one.
    if (!Array.isArray(reply?.missing)) {
      await blobsRefused(captureId, ctx, 'have', 'the server did not answer which blobs it lacks');
      return inlineBatch(captureId, ctx, batch);
    }
    const lacks = new Set(reply.missing);
    for (const digest of part) if (lacks.has(digest)) missing.add(digest);
    await store.markPresent(captureId, part.filter((digest) => !lacks.has(digest)));
  }
  const queue = [...missing];
  const refused = new Map(before);
  const fresh = new Map();
  let failure = null;
  let late = false;
  const uploader = async () => {
    while (queue.length && !failure) {
      if (Date.now() > deadline) {
        late = true;
        return;
      }
      const digest = queue.shift();
      const row = rows[digests.indexOf(digest)];
      const payload = await store.blobText(captureId, digest);
      if (payload == null) {
        refused.set(digest, 'blob-rejected');
        continue;
      }
      try {
        await ctx.uploader.blob(captureId, { digest, bytes: row.bytes, encoding: row.encoding, payload });
        // Kept as it goes, whatever fails beside it or after: a worker
        // stopped meanwhile does not ask about or upload it again.
        await store.markPresent(captureId, [digest]);
      } catch (err) {
        if (err.tooBig) fresh.set(digest, 'too-large-for-server');
        else if (err.status === 400) fresh.set(digest, 'blob-rejected');
        else failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BLOB_UPLOADS, queue.length) }, uploader));
  // Refused for the capture, for the entries of later batches too.
  await store.markRejected(captureId, fresh);
  for (const [digest, reason] of fresh) refused.set(digest, reason);
  if (failure) throw failure;
  if (!refused.size) return late ? 'later' : false;
  for (let i = 0; i < batch.entries.length; i++) {
    const next = withoutBlobs(batch.entries[i], refused);
    if (next !== batch.entries[i]) await store.replaceEntry(captureId, batch.keys[i], next);
  }
  // An event's reference to a blob refused is left out of it, saying why.
  for (let i = 0; i < batch.eventKeys.length; i++) {
    const next = withoutEventBlobs(batch.events[i], refused);
    if (next !== batch.events[i]) await store.replaceEvent(captureId, batch.eventKeys[i], next);
  }
  await store.unpin(captureId);
  return true;
}

/**
 * Put a batch's entries' bodies back inline, from the blobs this browser
 * holds, for a server that does not take blobs, and leave out what its
 * events refer to, with a gap, and let go of its pin:
 * resolves to true, the batch to be pinned again. An entry that is then too
 * large for the server is cut down as fitBeforeSend() cuts one, its bodies
 * marked 'too-large-for-server'.
 *
 * The seq may have been stored already, references and all, when this
 * follows a chunk whose reply did not count them: the next chunk sent under
 * it replaces that, as a chunk always replaces its seq.
 */
async function inlineBatch(captureId, ctx, batch) {
  const room = ctx.uploader.maxChunkBytes - ctx.uploader.chunkOverhead(captureId, batch.seq);
  // What an event refers to is never put back inline (design 7.6): its
  // references are left out, and a gap says which kinds lost them.
  const dropped = [];
  for (let i = 0; i < batch.eventKeys.length; i++) {
    const next = withoutEventBlobs(batch.events[i], null);
    if (next === batch.events[i]) continue;
    await store.replaceEvent(captureId, batch.eventKeys[i], next);
    dropped.push(batch.events[i]);
  }
  if (dropped.length) await refusedEvents(captureId, dropped);
  for (let i = 0; i < batch.entries.length; i++) {
    const entry = batch.entries[i];
    const digests = [...referencesOf([entry])];
    if (!digests.length) continue;
    // A body whose blob the server refused stays left out, for that reason.
    const rows = await store.blobRows(captureId, digests);
    const { refused } = blobPlan(rows);
    // Each with the encoding it is stored in, which the body that refers to
    // it may not share (see payloadFor() in blobs.js).
    const stored = new Map();
    for (const [at, digest] of digests.entries()) {
      if (!refused.has(digest)) stored.set(digest, { text: await store.blobText(captureId, digest), encoding: rows[at]?.encoding });
    }
    let next = inlined(withoutBlobs(entry, refused), stored);
    if (byteSize(next) > room) next = fitEntry(next, room, 'too-large-for-server');
    await store.replaceEntry(captureId, batch.keys[i], next);
  }
  await store.unpin(captureId);
  return true;
}

/**
 * Stop using blobs for a capture, whose server was found not to take them:
 * kept in its record, so that a restarted worker sends its bodies inline
 * too, and its recording files no more of them (see filesBlobs()).
 */
async function blobsRefused(captureId, ctx, why, detail) {
  ctx.blobsOff = why;
  console.warn('[har] blobs off:', detail);
  await store.updateCapture(captureId, { blobsOff: why });
}

/** Gap events a server's refusal made, numbered apart from the page recorder's. */
let serverGaps = 0;

/**
 * Record that a server took a chunk without keeping its events: a gap
 * event, reason server-unsupported, with the kinds the chunk carried and the
 * time of its earliest event. It stays here with them. Through the page
 * recorder while the capture records; queued directly once it has stopped.
 */
async function refusedEvents(captureId, events) {
  const times = events.map((e) => e?.t).filter((t) => typeof t === 'number');
  const kinds = [...new Set(events.map((e) => e?.kind).filter((kind) => typeof kind === 'string'))];
  const fields = {
    reason: 'server-unsupported',
    ...(times.length ? { since: Math.min(...times) } : {}),
    ...(kinds.length ? { kinds } : {}),
  };
  if (live?.captureId === captureId && live.page && !live.page.closed) return live.page.gap(fields);
  await store.appendEvent(captureId, { id: `${BOOT}.s${++serverGaps}`, kind: 'gap', t: Date.now(), ...fields });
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
async function sendStart(record, ctx) {
  if (!record.unsentStart) return record;
  // A start never goes without its policy. One can still be unpinned when a
  // worker restart came before the Start's handshake answered, or when 1.0.1
  // began the capture: either pinned its settings when it started, which the
  // policy is made from, and nothing went to the server meanwhile.
  if (!record.policy) record = (await pinPolicy(record.captureId, ctx)) ?? record;
  try {
    await ctx.uploader.start(record.unsentStart);
    return (await store.updateCapture(record.captureId, { unsentStart: null })) ?? record;
  } catch (err) {
    await reflect(record, { lastError: `start: ${String(err.message || err)}` });
    return record;
  }
}

/**
 * Finish a stopped capture whose queue is empty, and forget it: everything it
 * recorded is on the server. finish merges into the metadata, so sending it
 * again after an answer that was lost is safe.
 *
 * A 404 once the server has acknowledged the start means it holds no such
 * capture, as when it was deleted there meanwhile. Sending finish again could
 * not change that, and nothing else is left to send, so the capture is
 * forgotten all the same, and the refusal shown.
 */
async function finishCapture(record, ctx) {
  let refused = null;
  // A server with the events feature keeps the number of events the capture
  // recorded, for one that records page activity: those the server
  // acknowledged and those kept here, which it did not keep, so that a
  // reader comparing the number with the events stored sees what is missing,
  // as with `netcapture import`.
  const held = (await store.counts(record.captureId)).events;
  const counted = recordsPageActivity(record.policy) && ctx.uploader.features.includes('events');
  try {
    await ctx.uploader.finish(record.captureId, {
      endedAt: new Date(record.endedAt ?? Date.now()).toISOString(),
      entries: record.uploaded,
      chunks: record.seq,
      ...(counted ? { events: (record.uploadedEvents ?? 0) + held } : {}),
    });
  } catch (err) {
    if (!/^ingest 404\b/.test(String(err.message)) || record.unsentStart) throw err;
    refused = `finish: ${String(err.message || err)}`;
  }
  // Page activity the server does not keep stays here, for Save .har, until
  // it is discarded or the next capture starts. Nothing is left to upload.
  if (held) {
    await store.updateCapture(record.captureId, { finished: true, pin: null, failures: 0, retryAt: null, lastError: null });
  } else {
    await store.discardCapture(record.captureId);
  }
  contexts.delete(record.captureId);
  await reflect({ ...record }, { pending: 0, draining: false, lastError: refused, retryAt: null });
  return { finished: true };
}

/**
 * Mirror a capture's upload into the state, when it is the capture the popup
 * shows. `patch` adds to, or overrides, what the record says.
 *
 * Checked again when the patch is merged (see writeState()): a Start can
 * show its new capture while the count is read.
 */
async function reflect(record, patch = {}) {
  if (!record || (await readState()).captureId !== record.captureId) return;
  const pending = (await store.counts(record.captureId)).entries;
  await writeState(
    { seq: record.seq, uploaded: record.uploaded, pending, ...patch },
    { now: true, captureId: record.captureId },
  );
}

/**
 * Note an attempt to upload a stopped capture that failed: the drain tries
 * again RETRY_MIN_MS later, and twice as long after each further failure, up
 * to RETRY_MAX_MS, so that a server gone for good is not asked every 30
 * seconds for ever. Any upload that gets through resets it (see
 * store.commitBatch()), and Push now tries at once.
 */
async function noteFailure(captureId, err) {
  const message = String(err?.message || err);
  const record = await store.getCapture(captureId);
  if (!record) return;
  const failures = (record.failures || 0) + 1;
  const retryAt = Date.now() + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1));
  // The state first, so that once the record says so, the state does too.
  await reflect(record, { lastError: message, retryAt });
  await store.updateCapture(captureId, { failures, lastError: message, retryAt });
}

/** Delete a capture's queue and record, after any upload of it under way. */
async function discardQueue(captureId) {
  await onChain(captureId, () => store.discardCapture(captureId));
  contexts.delete(captureId);
}

// ---------------------------------------------------------------------------
// The drain: what stopped captures left, uploaded from the flush alarm
// ---------------------------------------------------------------------------

let drainChain = Promise.resolve();
/** A run is queued by drainSoon() and has not begun yet. */
let drainQueued = false;
/** A run is under way. See keepaliveWanted(). */
let drainRunning = false;

/**
 * Upload what stopped captures still have queued, each to its own server and
 * project, oldest capture first, and finish each once it is all uploaded.
 *
 * Runs from the flush alarm, one run at a time, each under the offscreen
 * keepalive (a request still waiting does not keep the worker alive) and
 * starting no upload after DRAIN.runMs; what is left goes with the next.
 * A capture whose attempt failed is tried again when noteFailure() said, or
 * at once with `force`, as Push now asks. A worker restarted meanwhile picks
 * up where this one stopped, from what the queue and the records say: the
 * drain never attaches anything.
 */
function drain(opts = {}) {
  drainChain = drainChain.then(() => drainOnce(opts)).catch((err) => console.warn('[har] drain', String(err)));
  return drainChain;
}

/**
 * drain(), unless a run is queued that has not begun yet: that one will see
 * whatever is due by the time it begins. A run already under way may not, as
 * when Stop comes while it is busy with an earlier capture, so it does not
 * count.
 */
function drainSoon() {
  if (drainQueued) return;
  drainQueued = true;
  drainChain = drainChain
    .then(() => {
      drainQueued = false;
      return drainOnce();
    })
    .catch((err) => console.warn('[har] drain', String(err)));
}

async function drainOnce({ force = false } = {}) {
  drainRunning = true;
  try {
    const now = Date.now();
    const due = (await store.listCaptures()).filter(
      (r) => r.stopped && uploadable(r) && (force || r.retryAt == null || r.retryAt <= now),
    );
    if (due.length) {
      await syncKeepalive();
      const deadline = now + DRAIN.runMs;
      for (const record of due) {
        if (Date.now() > deadline) break;
        const result = await flush(record.captureId, { final: true, deadline });
        if (result?.error) await noteFailure(record.captureId, result.error);
      }
    }
  } finally {
    // Closed unless a capture records, or another run is queued: a run with
    // nothing due also lets go of a keepalive a restarted worker inherited.
    drainRunning = false;
    await syncKeepalive();
  }
  await scheduleTicks();
}

/**
 * Keep the flush alarm set while it has something to do: every 30 seconds
 * while recording, and otherwise for the next stopped capture due to be tried
 * again. Cleared when nothing is left.
 */
async function scheduleTicks() {
  if (live && !live.stopping) return chrome.alarms.create(FLUSH_ALARM, { periodInMinutes: 0.5 });
  const waiting = (await store.listCaptures()).filter((r) => r.stopped && uploadable(r));
  if (!waiting.length) return chrome.alarms.clear(FLUSH_ALARM);
  const due = Math.min(...waiting.map((r) => r.retryAt ?? 0));
  return chrome.alarms.create(FLUSH_ALARM, { when: Math.max(Date.now() + RETRY_MIN_MS, due) });
}

// The popup tells a profile that recorded before credentials were masked,
// once, that they now are (see maskNoticeAfterInstall()).
chrome.runtime.onInstalled.addListener(({ reason }) => {
  chrome.storage.local
    .get(null)
    .then((stored) => {
      const notice = maskNoticeAfterInstall(reason, stored);
      if (notice) return chrome.storage.local.set({ maskNotice: notice });
    })
    .catch((err) => console.warn('[har] install notice', String(err)));
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== FLUSH_ALARM) return;
  if (live && !live.stopping) {
    flushSoon(live.captureId);
    // The state is written at least this often while recording, so that its
    // aliveAt says when a worker restart began, near enough.
    writeState({}).catch(() => {});
  }
  drainSoon();
});

// ---------------------------------------------------------------------------
// What the popup shows
// ---------------------------------------------------------------------------

/**
 * The state, with the entries the shown capture has queued, and `waiting`:
 * every stopped capture with something left to upload, the shown one
 * included, for the popup to list with Save .har and Discard.
 */
async function status() {
  const state = await readState();
  const waiting = [];
  for (const record of await store.listCaptures()) {
    if (!record.stopped || !record.uploadEnabled) continue;
    const queued = await store.counts(record.captureId);
    waiting.push({
      captureId: record.captureId,
      project: record.project,
      label: record.label,
      entries: queued.entries,
      pages: queued.pages,
      events: queued.events,
      uploadable: uploadable(record),
      // Uploaded and finished, its page activity kept here (see finishCapture()).
      finished: Boolean(record.finished),
      eventsHeld: eventsHeld(record),
      lastError: record.lastError,
      retryAt: record.retryAt,
    });
  }
  // Whether the shown capture's upload is still under way after Stop: what
  // its record says, rather than what the state last mirrored.
  const shown = await store.getCapture(state.captureId);
  const draining = Boolean(!state.recording && shown?.stopped && uploadable(shown));
  // The blobs the shown capture has waiting to upload, for one that stores
  // its large bodies as blobs: how many, and their bytes.
  const blobs = usesBlobs(shown?.policy) ? await store.blobsWaiting(state.captureId) : null;
  return { ...state, draining, eventsHeld: eventsHeld(shown), blobs, pending: (await store.counts(state.captureId)).entries, waiting };
}

// ---------------------------------------------------------------------------
// Local HAR, for when no server is configured or the server is unreachable
// ---------------------------------------------------------------------------

/** Save .har files being made or downloaded, which the offscreen document holds. See keepaliveWanted(). */
let savesUnderWay = 0;
/** Downloads of Save .har under way, by id: the object URL each reads, let go once it is done. */
const saveUrls = new Map();
/** How long a Save .har's file is held at most, should Chrome never say its download ended. */
const SAVE_HELD_MS = 60 * 60_000;
/**
 * The chrome.storage.session key of the Save .har downloads under way, by
 * id, with the object URL each reads: what a worker restarted meanwhile
 * needs to keep the offscreen document, which holds the file, open until
 * Chrome is done reading it, as while the person keeps the Save As dialog
 * open. Chrome clears session storage, and closes the document, when the
 * extension is reloaded.
 */
const SAVES_KEY = 'netcaptureSaves';

/**
 * Hold a Save .har's file for download `id` until it is done (see
 * letGoOfSave()), or SAVE_HELD_MS at most, and keep the offscreen document
 * open meanwhile.
 */
function holdSave(id, url) {
  if (saveUrls.has(id)) return;
  savesUnderWay += 1;
  const timer = setTimeout(() => letGoOfSave(id), SAVE_HELD_MS);
  saveUrls.set(id, { url, timer });
}

/** Write the downloads under way to session storage, for a restarted worker. Best-effort. */
function noteSaves() {
  const saves = Object.fromEntries([...saveUrls].map(([id, { url }]) => [id, url]));
  return chrome.storage.session.set({ [SAVES_KEY]: saves }).catch(() => {});
}

/**
 * Take over the Save .har downloads an earlier worker left under way: each
 * Chrome still reads is held as this worker's own, and the file of each it
 * is done with let go. Before this worker first opens or closes the
 * offscreen document (see syncKeepalive()), which would otherwise close it
 * under a download whose Save As dialog is still open, and take the file
 * with it, and with nothing to say so.
 */
async function restoreSaves() {
  try {
    const { [SAVES_KEY]: saves = {} } = await chrome.storage.session.get(SAVES_KEY);
    const ids = Object.keys(saves ?? {});
    if (!ids.length) return;
    for (const key of ids) {
      const id = Number(key);
      const [item] = (await chrome.downloads.search({ id }).catch(() => [])) ?? [];
      if (item?.state === 'in_progress') holdSave(id, saves[key]);
      else revokeSave(saves[key]);
    }
    await noteSaves();
  } catch (err) {
    console.warn('[har] saves', String(err));
  }
}
const savesRestored = restoreSaves();

/**
 * Save what a capture holds in this browser as a HAR file. The offscreen
 * document makes it, as a Blob from the queue, its large bodies put back
 * from their blobs (see har-export.js), and an object URL of it, which
 * chrome.downloads reads: a service worker has no object URLs, and the data
 * URL release 1.0.1 made held the whole HAR as one string, in base64, which
 * a capture of a whole site can be too large for. The URL is let go once
 * the download is done, and the document closes when nothing else needs it.
 */
async function downloadLocal(captureId) {
  const state = await readState();
  const record = captureId == null ? null : await store.getCapture(captureId);
  // Filed under the capture's own project, whatever was picked since.
  const known = record ?? (state.captureId === captureId ? state : {});
  const about = { project: known.project, label: known.label, startedAt: known.startedAt, policy: known.policy ?? null };
  savesUnderWay += 1;
  let url = null;
  let downloading = false;
  try {
    await syncKeepalive();
    const made = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'export-har',
      captureId,
      about,
      version: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent,
    });
    if (!made?.url) throw new Error(`Save .har: ${made?.error ?? 'the file could not be made'}`);
    url = made.url;
    const id = await chrome.downloads.download({ url, filename: `${captureId || 'capture'}.har`, saveAs: true });
    downloading = true;
    // Counted as the download's from now on, rather than the making's.
    savesUnderWay -= 1;
    holdSave(id, url);
    await noteSaves();
    return { entries: made.entries };
  } finally {
    // Not downloaded: nothing reads it.
    if (!downloading) {
      savesUnderWay -= 1;
      if (url) revokeSave(url);
      await syncKeepalive();
    }
  }
}

/** Let go of a Save .har's file once its download is done. */
function letGoOfSave(id) {
  const held = saveUrls.get(id);
  if (!held) return;
  saveUrls.delete(id);
  clearTimeout(held.timer);
  savesUnderWay = Math.max(0, savesUnderWay - 1);
  revokeSave(held.url);
  noteSaves();
  syncKeepalive();
}

function revokeSave(url) {
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'revoke-har', url }).catch(() => {});
}

chrome.downloads.onChanged?.addListener((delta) => {
  const state = delta?.state?.current;
  if (state === 'complete' || state === 'interrupted') letGoOfSave(delta.id);
});

/** Drop what a stopped capture has queued, as the popup's Discard asks. */
async function discard(captureId) {
  if (!captureId || live?.captureId === captureId) {
    return { ...(await status()), error: 'a capture being recorded cannot be discarded' };
  }
  await discardQueue(captureId);
  await writeState({ pending: 0, draining: false, lastError: null, retryAt: null }, { now: true, captureId });
  await scheduleTicks();
  return status();
}

// ---------------------------------------------------------------------------
// Messages from the popup and options page
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // A content script: the page agent, which may say hello and nothing else.
  if (sender?.tab && !fromExtensionPage(sender)) {
    if (msg?.t !== 'hello') return false;
    agentHello(sender, msg).then(sendResponse, () => sendResponse({ arm: false }));
    return true;
  }
  (async () => {
    switch (msg?.type) {
      case 'status':
        return status();
      case 'unfiled':
        // The recording capture's requests whose entries are not stored
        // yet, with what each waits for, for finding why one is missing:
        // the browser tests ask when a request they expected did not come.
        return { unfiled: live && !live.stopping ? live.capture.unfiled() : [] };
      case 'start': {
        const stopSignal = stopAsked.signal;
        return serially(() => start({ label: msg.label, project: msg.project, windowId: msg.windowId, pages: msg.pages, stopSignal }));
      }
      case 'setProject': {
        // Refused while recording because start() pins the project.
        if (live) return { error: 'stop the current capture before switching project' };
        // Only the setting changes. A stopped capture keeps its own project,
        // which what it left is uploaded to and saved under (see
        // contextFor()), and picking the next project between Stop and Start
        // is the usual order. start() writes the new capture's project, and
        // the popup shows the setting while idle.
        const project = await selectProject(msg.project);
        return { project };
      }
      case 'projects': {
        const config = await loadConfig();
        const [names] = await Promise.all([new Uploader(config).projects(), learnFeatures(config).catch(() => {})]);
        const known = await mergeProjects(names);
        return { project: config.project, projects: known.length ? known : [config.project] };
      }
      case 'stop':
        // A Start or resume ahead of it stops waiting on the server.
        stopAsked.abort();
        stopAsked = new AbortController();
        return serially(stop);
      case 'flush':
        // After a resume or a Stop under way, so it flushes what they leave:
        // the recording capture's queue, and every stopped capture's at once.
        await lifecycle;
        await Promise.all([live && !live.stopping ? flush(live.captureId, { final: true }) : null, drain({ force: true })]);
        return status();
      case 'mark': {
        // The popup's Mark: a note in the page activity, in the tab it was
        // clicked over, the active tab of the popup's window.
        const run = live;
        if (!run?.page || run.stopping) return { ...(await status()), error: 'this capture does not record page activity' };
        const inWindow = Number.isInteger(msg.windowId) ? { windowId: msg.windowId } : { currentWindow: true };
        const [tab] = await chrome.tabs.query({ active: true, ...inWindow });
        await run.page.mark({ tabId: tab?.id ?? null, text: typeof msg.text === 'string' ? msg.text : '' });
        await run.writes;
        return status();
      }
      case 'snapshot': {
        // The popup's Snapshot now: the outlines, the snapshot and the
        // screenshot of the tab it was clicked over, taken now, after a mark
        // of the moment with Actions on.
        const run = live;
        if (!run?.page || !(run.outlines || run.shots) || run.stopping) return { ...(await status()), error: 'this capture does not record outlines, snapshots or screenshots' };
        const inWindow = Number.isInteger(msg.windowId) ? { windowId: msg.windowId } : { currentWindow: true };
        const [tab] = await chrome.tabs.query({ active: true, ...inWindow });
        // A tab with no agents armed by this capture has nothing to outline:
        // the popup says so, rather than that it was taken.
        const notRecorded = async () => ({ ...(await status()), error: 'this tab is not recorded, or its page is not on the page sites' });
        if (tab?.id == null || !run.attached.has(tab.id)) return notRecorded();
        const asked = await run.page.snapshotNow({ tabId: tab.id, text: typeof msg.text === 'string' ? msg.text : '' });
        if (asked == null || !run.attached.has(asked)) return notRecorded();
        if (run.outlines) toAgents(asked, { t: 'outline' });
        // Not waited for: the popup is answered once the mark is queued.
        if (run.shots) {
          const of = run.page.tabs.get(asked)?.manual?.of ?? undefined;
          const taken = run.shots.snapshots ? run.shots.want(asked, { reason: 'manual', of }) : run.shots.shot(asked, { reason: 'manual', of });
          taken.catch((err) => console.warn('[har] snapshot now', String(err)));
        }
        await run.writes;
        return status();
      }
      case 'download':
        return downloadLocal(msg.captureId ?? (await readState()).captureId);
      case 'discard':
        return discard(msg.captureId);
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
// handled, so a Start or Stop that woke this worker waits for it. Then the
// drain picks up whatever stopped captures still have to send.
{
  const stopSignal = stopAsked.signal;
  serially(async () => {
    const state = await readState();
    if (state.recording && state.stopping) await finishInterruptedStop(state);
    else if (state.recording && !live) await start({ label: state.label, resume: state, stopSignal });
    // A registration a worker or a version before this one left, with no capture recording page activity.
    if (!live?.agents) await unregisterAgent();
  })
    .catch((err) => console.warn('[har] resume failed', String(err)))
    .finally(() => drainSoon());
}
