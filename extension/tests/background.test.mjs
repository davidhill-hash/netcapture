// The recorder in background.js, end to end: the real worker and store modules
// against stand-ins for chrome.*, IndexedDB and a netcapture server. Most
// checks queue entries straight into the store, as capture.js does after
// recording them.
//
//   node extension/tests/background.test.mjs

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { installFakeIndexedDB } from './fake-indexeddb.mjs';

const idb = installFakeIndexedDB();

// --- chrome.*, only what background.js calls --------------------------------
const listeners = {};
const event = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
const storage = {};
/** chrome.storage.session: survives a worker restart, cleared when the extension is reloaded or updated. */
const sessionStorage = {};
// The tabs start empty, as a new browser's do, so that a capture's upload
// carries only what a check records: a tab that shows a page when recording
// starts gets a page of the capture (a baseline page). The checks of page
// activity, below, give them pages to show.
const tabs = [
  { id: 7, active: true, url: 'about:blank' },
  { id: 9, active: false, url: 'about:blank' },
];
const attached = []; // tab ids, in attach order
let focusedWindow = 1; // the window chrome.tabs.query's currentWindow means in the worker
const windowStates = new Map(); // windowId -> its state, 'normal' unless set

// The debugger as chrome/browser/extensions/api/debugger/debugger_api.cc runs
// it: a session belongs to the extension, not to the worker, so it survives a
// worker restart; a second attach to a tab the extension holds is refused; a
// command reaches only a tab the extension holds; and detaching answers every
// command still waiting with an error.
const held = new Set(); // tabs this extension holds a debugger session on
const forbidden = new Set(); // tabs Chrome will not let the extension debug
const failEnable = new Set(); // held tabs whose next Network.enable fails
const slowAttach = new Set(); // tabs whose attach Chrome carries out only when it answers
const slowEnable = new Set(); // tabs whose Network.enable is not answered until they are detached
const failDetach = new Map(); // tabId -> Chrome's reason for refusing to detach it
const waiting = new Set(); // getResponseBody calls not answered yet
const commands = []; // every command sent to a session: { target, method, params }
const sessions = new Map(); // `${tabId}:${sessionId}` -> TargetInfo of a frame or worker Chrome auto-attached
const bodies = {}; // requestId -> body; a body not listed is never sent
const downloads = []; // what Save .har handed to chrome.downloads
downloads.inProgress = new Set(); // the ids of those Chrome is still reading
/** The object URLs the offscreen document made, to the Blob each names, until revoked. */
const objectUrls = new Map();
/** Downloads Chrome has not said are done; unless held, each is done a moment after it starts. */
const savesHeld = { hold: false, pending: [] };
const scheduled = new Set(); // names of the alarms set
const keepalive = { open: false, opened: 0, hold: null }; // the offscreen document that keeps the worker alive
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
/** The content scripts registered (chrome.scripting), by id, and every executeScript of files asked for. */
const registered = new Map();
const injections = [];
/**
 * Every executeScript of a function: { tabId, args }, and what each frame of
 * the tab answers it, as executeScript resolves: by default the top frame,
 * which holds no frame never described.
 */
const frameQueries = [];
/** Every executeScript of a function, with the function's name and its whole target. */
const scriptCalls = [];
const frameAnswers = { reports: (tabId) => [{ frameId: 0, result: { path: [], ignored: [] } }] };
/** What the debugger answers a screenshot's commands with, and a tab's navigation history. */
const screenshots = {
  metrics: { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 }, visualViewport: { clientWidth: 2560, clientHeight: 1600 } },
  answer: () => ({ data: Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ').toString('base64') }),
  history: { currentIndex: 0, entries: [{ id: 1, url: 'https://example.com/', transitionType: 'typed' }] },
};
/** What each worker asked chrome.storage.local.setAccessLevel(); `refuse` makes it fail. */
const accessLevels = [];
/** Messages the worker sent to tabs' content scripts: { tabId, msg }. */
const tabMessages = [];
const reply = (done, result, error) => {
  chrome.runtime.lastError = error ? { message: error } : undefined;
  try {
    done(result);
  } finally {
    chrome.runtime.lastError = undefined;
  }
};
const notAttached = (tabId) => `Debugger is not attached to the tab with id: ${tabId}.`;
let objectUrlCount = 0;
/** URL.createObjectURL and revokeObjectURL, as the offscreen document has them. */
const fakeUrls = {
  createObjectURL: (blob) => {
    const url = `blob:chrome-extension://${EXTENSION_ID}/save-${++objectUrlCount}`;
    objectUrls.set(url, blob);
    return url;
  },
  revokeObjectURL: (url) => void objectUrls.delete(url),
};

globalThis.chrome = {
  runtime: {
    lastError: undefined,
    id: EXTENSION_ID,
    getURL: (path = '') => `chrome-extension://${EXTENSION_ID}/${path}`,
    onConnect: event('connect'),
    onMessage: event('message'),
    onInstalled: event('installed'),
    getManifest: () => ({ version: '0.0.0-test' }),
    // Only the offscreen document answers the worker's messages, and only
    // while it is open, as Chrome delivers them.
    sendMessage: async (msg) => {
      if (msg?.target !== 'offscreen') throw new Error('Could not establish connection. Receiving end does not exist.');
      if (!keepalive.open) throw new Error('Could not establish connection. Receiving end does not exist.');
      const { answerOffscreen } = await import('../har-export.js');
      return answerOffscreen(msg, fakeUrls);
    },
  },
  storage: {
    local: {
      get: async (defaults) => ({ ...defaults, ...structuredClone(storage) }),
      set: async (values) => void Object.assign(storage, structuredClone(values)),
      // Every call, and whether Chrome refuses it, as one without support for local storage would.
      setAccessLevel: async (options) => {
        accessLevels.push(structuredClone(options));
        if (accessLevels.refuse) throw new Error('This StorageArea is not available for setting access level');
      },
    },
    session: {
      get: async (keys) => {
        const wanted = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys ?? sessionStorage);
        return Object.fromEntries(wanted.filter((k) => k in sessionStorage).map((k) => [k, structuredClone(sessionStorage[k])]));
      },
      set: async (values) => void Object.assign(sessionStorage, structuredClone(values)),
      remove: async (keys) => {
        for (const key of [].concat(keys)) delete sessionStorage[key];
      },
    },
  },
  action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
  offscreen: {
    hasDocument: async () => {
      const hold = keepalive.hold;
      keepalive.hold = null;
      if (hold) {
        hold.caught();
        await hold.released;
      }
      return keepalive.open;
    },
    createDocument: async () => void ((keepalive.open = true), keepalive.opened++),
    closeDocument: async () => void (keepalive.open = false),
  },
  alarms: {
    create: async (name) => void scheduled.add(name),
    clear: async (name) => scheduled.delete(name),
    onAlarm: event('alarm'),
  },
  windows: { get: async (id) => ({ id, state: windowStates.get(id) ?? 'normal' }) },
  tabs: {
    // A tab without a windowId is in window 1, the last focused one unless a
    // test says otherwise.
    query: async (filter) =>
      structuredClone(
        tabs.filter(
          (t) =>
            (!filter.active || t.active) &&
            (filter.windowId == null || (t.windowId ?? 1) === filter.windowId) &&
            (!filter.currentWindow || (t.windowId ?? 1) === focusedWindow),
        ),
      ),
    get: async (id) => {
      const tab = tabs.find((t) => t.id === id);
      if (!tab) throw new Error(`No tab with id: ${id}.`);
      return structuredClone(tab);
    },
    onCreated: event('tabCreated'),
    onUpdated: event('tabUpdated'),
    onRemoved: event('tabRemoved'),
    onActivated: event('tabActivated'),
  },
  debugger: {
    attach: ({ tabId }, _version, done) => {
      attached.push(tabId);
      if (forbidden.has(tabId)) return setTimeout(() => reply(done, undefined, 'Cannot attach to this target.'), 0);
      // Chrome holds the session as soon as it handles the call, before the
      // callback runs, so a second call can arrive in between. It handles the
      // call on another thread, so a detach sent meanwhile can come first.
      const refused = held.has(tabId);
      if (!slowAttach.has(tabId)) held.add(tabId);
      setTimeout(() => {
        if (slowAttach.delete(tabId)) held.add(tabId);
        reply(done, undefined, refused ? `Another debugger is already attached to the tab with id: ${tabId}.` : undefined);
      }, 0);
    },
    detach: ({ tabId }, done) => {
      if (held.has(tabId) && failDetach.has(tabId)) return reply(done, undefined, failDetach.get(tabId));
      if (!held.delete(tabId)) return reply(done, undefined, notAttached(tabId));
      for (const call of waiting) {
        if (call.tabId !== tabId) continue;
        waiting.delete(call);
        reply(call.done, undefined, 'Detached while handling command.');
      }
      reply(done);
    },
    sendCommand: (target, method, params, done) => {
      const { tabId } = target;
      commands.push({ target: { ...target }, method, params });
      if (!held.has(tabId)) return reply(done, undefined, notAttached(tabId));
      // As when the renderer is navigating or has crashed.
      if (method === 'Network.enable' && failEnable.delete(tabId)) {
        return reply(done, undefined, 'Inspected target navigated or closed');
      }
      // As for a tab busy loading a page.
      if (method === 'Network.enable' && slowEnable.delete(tabId)) return void waiting.add({ tabId, done });
      // Sent to a child session without a targetId, it describes that session's target.
      if (method === 'Target.getTargetInfo' && target.sessionId) {
        const info = sessions.get(`${tabId}:${target.sessionId}`);
        return info ? reply(done, { targetInfo: structuredClone(info) }) : reply(done, undefined, `No session with given id: ${target.sessionId}`);
      }
      // What a screenshot asks for (see screenshots), as a tab of 1280 x 800 CSS pixels at two device pixels each answers it.
      if (method === 'Page.getLayoutMetrics') return reply(done, screenshots.metrics);
      if (method === 'Page.captureScreenshot') return screenshots.answer ? reply(done, screenshots.answer(params)) : void waiting.add({ tabId, done });
      if (method === 'Page.getNavigationHistory') return reply(done, structuredClone(screenshots.history));
      // The storage key of a tab's page, as Chrome gives a first-party one: its origin and a slash.
      if (method === 'Storage.getStorageKey') return reply(done, { storageKey: 'https://example.com/' });
      if (method !== 'Network.getResponseBody') return reply(done, {});
      // The page takes a moment to send a body, and a page busy in a script
      // may not send it at all.
      const call = { tabId, done };
      waiting.add(call);
      // A body is a string, or { body, base64Encoded } for one Chrome hands
      // over as base64.
      const body = bodies[params.requestId];
      if (body !== undefined) {
        setTimeout(() => waiting.delete(call) && reply(done, typeof body === 'object' ? body : { body, base64Encoded: false }), 20);
      }
    },
    onEvent: event('debuggerEvent'),
    onDetach: event('debuggerDetach'),
  },
  downloads: {
    download: async (options) => {
      const id = downloads.push(options);
      downloads.inProgress.add(id);
      const done = () => {
        downloads.inProgress.delete(id);
        listeners.downloadChanged?.({ id, state: { previous: 'in_progress', current: 'complete' } });
      };
      if (savesHeld.hold) savesHeld.pending.push(done);
      else setTimeout(done, 0);
      return id;
    },
    search: async ({ id }) => (id >= 1 && id <= downloads.length ? [{ id, state: downloads.inProgress.has(id) ? 'in_progress' : 'complete' }] : []),
    onChanged: event('downloadChanged'),
  },
  scripting: {
    registerContentScripts: async (scripts) => {
      for (const script of scripts) {
        if (registered.has(script.id)) throw new Error(`Duplicate script ID '${script.id}'`);
        registered.set(script.id, structuredClone(script));
      }
    },
    unregisterContentScripts: async ({ ids } = {}) => {
      const known = (ids ?? [...registered.keys()]).filter((id) => registered.has(id));
      if (ids && known.length !== ids.length) throw new Error(`Nonexistent script ID '${ids.find((id) => !registered.has(id))}'`);
      for (const id of known) registered.delete(id);
    },
    getRegisteredContentScripts: async ({ ids } = {}) => [...registered.values()].filter((s) => !ids || ids.includes(s.id)).map((s) => structuredClone(s)),
    executeScript: async (injection) => {
      if (typeof injection.func === 'function') {
        frameQueries.push({ tabId: injection.target.tabId, allFrames: injection.target.allFrames, args: structuredClone(injection.args) });
        scriptCalls.push({ func: injection.func.name, allFrames: injection.target.allFrames, target: structuredClone(injection.target), args: structuredClone(injection.args) });
        return frameAnswers.reports(injection.target.tabId, injection);
      }
      injections.push(structuredClone(injection));
      return [];
    },
  },
};
chrome.tabs.sendMessage = async (tabId, msg, options) => {
  tabMessages.push({ tabId, msg: structuredClone(msg), ...(options ? { options: structuredClone(options) } : {}) });
};

/**
 * A runtime port, as an agent's end and the worker's see it: the worker's
 * postMessage() lands in `sent`, its disconnect() closes the port without
 * telling itself; post() is the agent sending, drop() the agent's end going,
 * which the worker hears. deliver() is a message the agent sent before the
 * worker let the port go, which the worker's listener handles after. The
 * agent answers each sync the worker asks for, as an armed one does, unless
 * `holdSyncs` is set: answerSyncs() then answers those asked, and those to
 * come.
 */
function fakePort(name, sender) {
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    name,
    sender,
    sent: [],
    disconnected: false,
    holdSyncs: false,
    heldSyncs: [],
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage: (msg) => {
      if (port.disconnected) throw new Error('Attempting to use a disconnected port object');
      port.sent.push(structuredClone(msg));
      if (msg?.t !== 'sync') return;
      if (port.holdSyncs) port.heldSyncs.push(msg.n);
      else setTimeout(() => port.post({ t: 'synced', n: msg.n }), 0);
    },
    answerSyncs: () => {
      port.holdSyncs = false;
      for (const n of port.heldSyncs.splice(0)) port.post({ t: 'synced', n });
    },
    disconnect: () => void (port.disconnected = true),
    post: (msg) => {
      if (!port.disconnected) for (const fn of messageListeners) fn(structuredClone(msg));
    },
    deliver: (msg) => {
      for (const fn of messageListeners) fn(structuredClone(msg));
    },
    drop: () => {
      port.disconnected = true;
      for (const fn of disconnectListeners) fn(port);
    },
  };
  return port;
}

// --- a netcapture server ------------------------------------------------------
const server = {
  up: true,
  maxChunkBytes: 20_000_000,
  /** A proxy in front with a smaller limit, which answers 413 with its own page. */
  proxyMaxBytes: Infinity,
  posts: [],
  handshakes: 0,
  /** A server that does not implement the handshake: GET /api/ingest is 404. */
  noHandshake: false,
  /** The origin the handshake says the snapshot viewer is served from, or none. */
  viewOrigin: null,
  /** The optional protocol features the handshake lists, or none for a server of 1.0. */
  features: null,
  /** 413s answered */
  tooLarge: 0,
  onFinish: null,
  refuseFinish: false,
  /** project/captureId of every capture a start was received for */
  started: new Set(),
  /**
   * true, or a test of a request's init and URL, for a server that accepts
   * requests and does not answer them until answer() is called.
   */
  stalls: false,
  /** Answers every request this many milliseconds late. */
  delay: 0,
  /** Requests accepted and not answered yet. */
  unanswered: new Set(),
  /** Requests received, answered or not. */
  requests: 0,
  /** The speed in bytes per second at which a request's body reaches it, or 0 for at once. */
  uplink: 0,
  /**
   * A test of a request's body, for one the server stores and then does not
   * answer, as when the answer is lost on the way back.
   */
  loseAnswer: null,
  /**
   * With the events feature listed, whether a chunk's reply counts its
   * events, as the feature says it must. false is a server that lists the
   * feature and does not keep events, as one rolled back to a version
   * without it, whose handshake the client has already read. A function
   * of the number a chunk carried gives the count the reply says.
   */
  countEvents: true,
  /**
   * A test of a request's body, for one the server stores and answers 200,
   * and whose reply is then cut off as it is read, as when the connection
   * drops.
   */
  breakReply: null,
  /**
   * With the blobs feature listed: the blobs each project has, by digest,
   * as bytes; whether a chunk's reply counts the blobs it refers to (false
   * is a server rolled back to a version without the feature, whose
   * handshake the client has read); whether it knows the have and blob ops
   * (false is one whose operator turned the feature off since); and a test
   * of a blob op, for one it refuses with `refuseBlob`'s status.
   */
  blobs: new Map(),
  countRefs: true,
  blobOps: true,
  refuseBlob: null,
};
const sha256 = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** The distinct digests a chunk's entries, and anything under its events' detail, refer to, as the server counts them. */
const chunkRefs = (entries, events = []) => {
  const isRef = (h) => h && typeof h === 'object' && !Array.isArray(h) && !('text' in h) && typeof h._blob?.digest === 'string';
  const found = (entries ?? []).flatMap((e) => [e?.response?.content, e?.request?.postData]).filter(isRef).map((h) => h._blob.digest);
  const walk = (value) => {
    if (!value || typeof value !== 'object') return;
    if (isRef(value)) found.push(value._blob.digest);
    for (const child of Object.values(value)) walk(child);
  };
  for (const event of events ?? []) walk(event?.detail);
  return new Set(found).size;
};
/** A have or blob op, as a server with the blobs feature answers it; null to answer it as any other op. */
function blobAnswer(body) {
  if (body.op !== 'have' && body.op !== 'blob') return null;
  if (!server.features?.includes('blobs') || !server.blobOps) return Response.json({ error: `unknown op ${body.op}` }, { status: 400 });
  const kept = server.blobs.get(body.project) ?? new Map();
  server.blobs.set(body.project, kept);
  if (body.op === 'have') return Response.json({ ok: true, missing: body.digests.filter((d) => !kept.has(d)) });
  if (server.refuseBlob?.(body)) return Response.json({ error: 'refused' }, { status: server.refuseBlob(body) === true ? 400 : server.refuseBlob(body) });
  const bytes = 'data' in body ? Buffer.from(body.data, 'base64') : Buffer.from(body.text, 'utf8');
  if (bytes.length !== body.bytes || sha256(bytes) !== body.digest) return Response.json({ error: 'digest mismatch' }, { status: 400 });
  kept.set(body.digest, bytes);
  return Response.json({ ok: true, digest: body.digest, bytes: body.bytes });
}
/**
 * Hold a request until answer(), or `ms` have passed. One its client gives up
 * on meanwhile fails as fetch() does then, with the signal's reason.
 */
const stall = ({ signal }, ms = Infinity) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const call = { resolve };
    server.unanswered.add(call);
    const timer = ms === Infinity ? null : setTimeout(() => done() && resolve(), ms);
    const done = () => {
      clearTimeout(timer);
      return server.unanswered.delete(call);
    };
    signal?.addEventListener('abort', () => done() && reject(signal.reason), { once: true });
  });
/** The server answers every request it has been holding. */
const answer = () => {
  for (const call of server.unanswered) call.resolve();
  server.unanswered.clear();
};
globalThis.fetch = async (_url, init = {}) => {
  server.requests += 1;
  if (typeof server.stalls === 'function' ? server.stalls(init, String(_url)) : server.stalls) await stall(init);
  if (server.delay) await stall(init, server.delay);
  if (server.uplink && init.body) await stall(init, (init.body.byteLength / server.uplink) * 1000);
  if ((init.method || 'GET') === 'GET') {
    server.handshakes += 1;
    if (server.noHandshake) return new Response('Not Found', { status: 404 });
    return Response.json({ protocol: 1, maxChunkBytes: server.maxChunkBytes, ...(server.features && { features: server.features }), ...(server.viewOrigin && { viewOrigin: server.viewOrigin }) });
  }
  if (!server.up) return new Response('unavailable', { status: 503 });
  if (init.body.byteLength > server.proxyMaxBytes) {
    server.tooLarge += 1;
    return new Response('<h1>413 Request Entity Too Large</h1>', { status: 413 });
  }
  // The limit applies after decompression, as on a real server.
  const text = gunzipSync(Buffer.from(init.body)).toString();
  if (Buffer.byteLength(text) > server.maxChunkBytes) {
    server.tooLarge += 1;
    return Response.json({ error: 'chunk too large', maxChunkBytes: server.maxChunkBytes }, { status: 413 });
  }
  const body = JSON.parse(text);
  const id = `${body.project}/${body.captureId}`;
  if (body.op === 'start') server.started.add(id);
  // A capture the server has no metadata for, as when its start never arrived.
  if (body.op === 'finish' && (server.refuseFinish || !server.started.has(id))) {
    return Response.json({ error: 'no such capture' }, { status: 404 });
  }
  server.posts.push(body);
  const blobReply = blobAnswer(body);
  if (blobReply) return blobReply;
  if (body.op === 'finish') server.onFinish?.();
  if (server.loseAnswer?.(body)) {
    await stall(init);
    throw new Error('the answer was lost');
  }
  if (server.breakReply?.(body)) {
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true,"se'));
          controller.error(new Error('connection reset'));
        },
      }),
      { status: 200 },
    );
  }
  const counted = body.op === 'chunk' && server.features?.includes('events') && server.countEvents;
  const stored = Array.isArray(body.events) ? body.events.length : 0;
  const refs = body.op === 'chunk' && server.features?.includes('blobs') && server.countRefs ? { refs: chunkRefs(body.entries, body.events) } : {};
  return Response.json({ ok: true, ...(counted ? { events: typeof server.countEvents === 'function' ? server.countEvents(stored) : stored } : {}), ...refs });
};
const chunks = (captureId) => server.posts.filter((p) => p.op === 'chunk' && p.captureId === captureId);
/** The JSON a request carries, as the server reads it, or null for one without a body. */
const bodyOf = (init) => (init.body ? JSON.parse(gunzipSync(Buffer.from(init.body)).toString()) : null);

Object.assign(storage, { serverBase: 'https://netcapture.example.test', ingestSecret: 'test-secret', uploadEnabled: true });

const store = await import('../store.js');
/**
 * The first worker. Its DRAIN is set by checks that run before the first
 * restart below: a restarted worker is another instance of the module.
 */
const worker = await import('../background.js');
const send = (msg) => new Promise((resolve) => listeners.message(msg, {}, resolve));
/**
 * Save .har, read back from the object URL it hands to chrome.downloads, as
 * the download reads it: the shown capture's, or `captureId`'s. The URL is
 * read before the download is done, which lets go of it.
 */
const lastSave = { text: null };
const saveHar = async (captureId) => {
  savesHeld.hold = true;
  await send({ type: 'download', captureId });
  const { url } = downloads.at(-1);
  const blob = objectUrls.get(url);
  savesHeld.hold = false;
  for (const done of savesHeld.pending.splice(0)) done();
  lastSave.text = await blob.text();
  return JSON.parse(lastSave.text);
};
/** The capture the popup shows: the one recording, or the last one stopped. */
const shown = async () => (await send({ type: 'status' })).captureId;
/** Queue an entry for the capture being recorded, as capture.js does once it has recorded it. */
const record = async (e) => store.appendEntry(await shown(), e);
const recordPage = async (p) => store.appendPage(await shown(), p);
/** How many entries a capture has queued: the shown capture's unless another is named. */
const queuedFor = async (captureId) => (await store.counts(captureId ?? (await shown()))).entries;
const upload = await import('../upload.js');
const { OUTLINE_LIMITS } = await import('../page.js');
const defaultTimeouts = { ...upload.TIMEOUTS };
/** How `promise` settled within `ms`: { settled, value }, settled false if it had not. */
const within = (promise, ms) => {
  let timer;
  return Promise.race([
    promise.then((value) => ({ settled: true, value })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ settled: false }), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};
/**
 * End a worker a test replaced while its Stop waited for `calls`, commands
 * nothing answers. Chrome would have stopped that worker, but here it is still
 * running: when Stop's grace period ended, 5 s later, it would detach the tabs
 * of whatever was recording by then and write its old state over that
 * capture's, so a worker restarted then would find nothing to resume. It ends
 * now instead: the commands fail, as a detach fails them, and a flush waits
 * for its Stop and for the drain after it.
 */
const endReplacedWorker = async (worker, calls) => {
  for (const call of calls) reply(call.done, undefined, 'Detached while handling command.');
  await new Promise((resolve) => worker({ type: 'flush' }, {}, resolve));
};
/** The flush alarm goes off, as Chrome fires it. */
const alarmFires = () => listeners.alarm({ name: 'har-flush' });
/**
 * Hold back the worker's next question whether the offscreen document is
 * open. `reached` resolves once it is asked, and release() answers it.
 */
const holdKeepaliveCheck = () => {
  let caught;
  let release;
  const reached = new Promise((resolve) => (caught = resolve));
  const released = new Promise((resolve) => (release = resolve));
  keepalive.hold = { caught, released };
  return { reached, release };
};
/**
 * Wait until the drain is done with a stopped capture: all of it uploaded and
 * finished, or its attempt failed and the next is set. Resolves to the status.
 */
const drained = async (captureId, ms = 10_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const status = await send({ type: 'status' });
    const item = status.waiting.find((w) => w.captureId === captureId);
    if (!item || !item.uploadable || item.retryAt != null) return status;
    if (Date.now() > deadline) throw new Error(`the drain of ${captureId} did not end within ${ms / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
/**
 * Restart the worker into the capture it records, and resolve to the status
 * once it has resumed, which a flush waits for (see serially()). It resumes
 * from the state stored, and the workers earlier checks replaced still run
 * here, as none would in Chrome, so that what they still write can lie over
 * that state just then, at no moment a test could wait for: a restart that
 * found another capture's is tried again, with this one's put back.
 */
const restartInto = async (captureId, tag) => {
  const deadline = Date.now() + 30_000;
  let state = await store.getMeta('state', {});
  while (state.captureId !== captureId && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1));
    state = await store.getMeta('state', {});
  }
  for (let tries = 1; tries <= 5; tries += 1) {
    await import(`../background.js?${tag}-${tries}`);
    await send({ type: 'flush' });
    const status = await send({ type: 'status' });
    if (status.recording && status.captureId === captureId) return status;
    await store.setMeta('state', state);
  }
  throw new Error(`the worker did not resume ${captureId}`);
};
/**
 * Stop, and wait for the uploads it leaves to the drain. Resolves to the
 * status then, which is what Stop answered with before its upload moved out
 * of its message.
 */
const stopAndDrain = async () => {
  const stopped = await send({ type: 'stop' });
  return drained(stopped.captureId);
};

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the worker, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the worker before check()');
    }
    results.push(`  ok   ${name}`); if (process.env.TRACE) console.log(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`); if (process.env.TRACE) console.log(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

/**
 * Wait for `cond` to hold, polling.
 *
 * Bounded, so that a regression which means it never holds fails the run with
 * a message instead of leaving it spinning until CI's job timeout.
 */
// The limit is long, as it is what a slow shared runner has to stay within, and
// a wait that is answered does not come near it.
const until = async (cond, what, ms = 30_000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
};

/**
 * Wait for `cond`, which may be async, for 5 s at most, and go on either way:
 * the check after it says what did not happen.
 */
const settled = async (cond) => {
  for (const deadline = Date.now() + 5000; !(await cond()) && Date.now() < deadline; ) await new Promise((resolve) => setTimeout(resolve, 5));
};

const entry = (path) => ({
  startedDateTime: '2026-10-14T00:00:00.000Z',
  request: { method: 'GET', url: `https://example.com/${path}`, headers: [] },
  response: { status: 200, headers: [], content: { size: 0, mimeType: 'text/plain' } },
});

// --- Save .har before any capture -------------------------------------------
{
  // A fresh install: the popup's Save .har sends the shown capture's id, null.
  savesHeld.hold = true;
  const opened = keepalive.opened;
  const saved = await send({ type: 'download', captureId: null });
  const blob = downloads.length ? objectUrls.get(downloads.at(-1).url) : null;
  const har = blob ? JSON.parse(await blob.text()) : null;
  const heldOpen = keepalive.open;
  savesHeld.hold = false;
  for (const done of savesHeld.pending.splice(0)) done();
  await until(() => !keepalive.open, 'the offscreen document closed after the download');
  check('Save .har is made in the offscreen document, which stays open until the download is done, and then closes', () => {
    assert.equal(keepalive.opened, opened + 1);
    assert.equal(heldOpen, true);
    assert.equal(objectUrls.size, 0);
    assert.equal(downloads.at(-1).url.startsWith(`blob:chrome-extension://${EXTENSION_ID}/`), true);
    assert.deepEqual([downloads.at(-1).filename, downloads.at(-1).saveAs], ['capture.har', true]);
  });

  check('Save .har with no capture yet saves an empty HAR, as 1.0.1 did, rather than failing', () => {
    assert.equal(saved.error, undefined);
    assert.equal(saved.entries, 0);
    assert.deepEqual(har?.log.entries, []);
  });
}

// --- an entry larger than the server accepts --------------------------------
{
  // A server whose limit went down after the Start's handshake: the entry is
  // sent, and the server's 413 says what it takes.
  const limit = 200_000;
  const capture = await send({ type: 'start', label: 'socket', project: 'acme-shop' });
  server.maxChunkBytes = limit;
  // A socket left open for a while: 70 frames of 64,000 characters.
  await record({
    ...entry('socket'),
    _resourceType: 'WebSocket',
    _webSocketMessages: Array.from({ length: 70 }, (_, i) => ({ type: 'receive', time: i, opcode: 1, data: 'x'.repeat(64_000) })),
  });
  await record(entry('after-1'));
  await record(entry('after-2'));
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);
  const queued = (await queuedFor());
  await stopAndDrain();

  check('the server refuses it as too large', () => assert.ok(server.tooLarge > refusals));
  check('one Push now cuts it to fit and uploads it', () => {
    assert.equal(pushed.pending, 0);
    assert.equal(pushed.lastError, null);
  });
  check('an entry over the limit does not hold up the queue behind it', () => {
    assert.deepEqual(sent.map((e) => e.request.url.split('/').pop()), ['socket', 'after-1', 'after-2']);
    assert.equal(queued, 0);
  });
  check('it is uploaded without the frames that did not fit', () => {
    const socket = sent[0];
    assert.ok(socket._webSocketMessages.length > 0 && socket._webSocketMessages.length < 70);
    assert.equal(socket._webSocketMessagesDropped, 70 - socket._webSocketMessages.length);
  });
  check('and keeps as many frames as the server\'s limit has room for', () => {
    // The 413 said 200,000 bytes, so one more frame would not have fitted.
    const size = Buffer.byteLength(JSON.stringify(sent[0]));
    const frame = Buffer.byteLength(JSON.stringify(sent[0]._webSocketMessages[0]));
    assert.ok(size + frame > limit, `kept ${size} bytes of a ${limit} byte limit, in ${frame} byte frames`);
  });
  server.maxChunkBytes = 20_000_000;
}

{
  // A proxy's 413 says nothing about its limit, so the entry is cut by
  // halving until it gets through. It counts the compressed body, so the
  // frames differ: repeated characters would compress to almost nothing.
  server.proxyMaxBytes = 300_000;
  const capture = await send({ type: 'start', label: 'proxied', project: 'acme-shop' });
  await record({
    ...entry('proxied'),
    _resourceType: 'WebSocket',
    _webSocketMessages: Array.from({ length: 70 }, (_, i) => ({
      type: 'receive',
      time: i,
      opcode: 1,
      data: randomBytes(48_000).toString('base64'),
    })),
  });
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);
  await stopAndDrain();
  server.proxyMaxBytes = Infinity;

  check('an entry a proxy refuses without saying its limit still gets through', () => {
    assert.equal(sent.length, 1);
    assert.ok(sent[0]._webSocketMessagesDropped > 0);
  });
  check('cut down 413 by 413 within one Push now', () => {
    assert.ok(server.tooLarge - refusals > 1, `${server.tooLarge - refusals} refusals`);
    assert.equal(pushed.pending, 0);
  });
}

{
  // A large socket still open at Stop is emitted by Stop itself, so Stop's
  // own upload is the first to meet the 413, with the flush alarm cleared.
  server.maxChunkBytes = 200_000;
  const capture = await send({ type: 'start', label: 'socket-at-stop', project: 'acme-shop' });
  await record(entry('before-stop'));
  await record({
    ...entry('open-socket'),
    _resourceType: 'WebSocket',
    _webSocketMessages: Array.from({ length: 70 }, (_, i) => ({ type: 'receive', time: i, opcode: 1, data: 'x'.repeat(64_000) })),
  });
  const stopped = await stopAndDrain();
  server.maxChunkBytes = 20_000_000;
  const finish = server.posts.find((p) => p.op === 'finish' && p.captureId === capture.captureId);

  check('Stop uploads an entry it had to cut instead of leaving it queued', () => {
    assert.equal(stopped.pending, 0);
    assert.equal(stopped.lastError, null);
    assert.equal(chunks(capture.captureId).flatMap((c) => c.entries).length, 2);
    assert.equal(finish?.entries, 2);
  });
}

{
  // A response too large for the server, recorded before a few small ones,
  // and the flush alarm alone, which uploads one batch while recording. Cut
  // down, the response is small, so the requests behind it fit in the chunk
  // the server takes in place of the one it refused. The server's limit
  // went down after the Start's handshake, so the entry is sent first.
  const capture = await send({ type: 'start', label: 'cut-and-behind', project: 'acme-shop' });
  server.maxChunkBytes = 200_000;
  await record({
    ...entry('big'),
    response: { status: 200, headers: [], content: { size: 600_000, mimeType: 'application/json', text: 'x'.repeat(600_000) } },
  });
  for (const n of [1, 2, 3]) await record(entry(`behind-${n}`));
  const refusals = server.tooLarge;
  alarmFires();
  const carriesBig = (c) => c.entries.some((e) => e.request.url.endsWith('/big'));
  await until(() => chunks(capture.captureId).some(carriesBig), 'the cut response to be uploaded');
  const refused = server.tooLarge - refusals;
  const accepted = chunks(capture.captureId).find(carriesBig);
  // The server has the chunk; the queue drops what it carried once the answer is back.
  const settled = Date.now() + 2_000;
  let queued;
  while ((queued = await queuedFor(capture.captureId)) && Date.now() < settled) await new Promise((resolve) => setTimeout(resolve, 5));
  await stopAndDrain();
  server.maxChunkBytes = 20_000_000;

  check('an entry cut down to fit goes with the entries behind it that fit, under the seq the server refused', () => {
    assert.equal(refused, 1);
    assert.equal(accepted.seq, 1);
    // The 413 refused the batch of four and said the limit, so the response,
    // then alone, was cut before it was sent again.
    assert.equal(accepted.entries[0].response.content._bodySkipped, 'too-large-for-server');
    assert.deepEqual(accepted.entries.map((e) => e.request.url.split('/').pop()), ['big', 'behind-1', 'behind-2', 'behind-3']);
  });
  check('so one tick of the alarm leaves nothing queued', () => assert.equal(queued, 0));
}

{
  // The same, with the server's limit known from the handshake: the
  // response is cut before it is sent, so nothing is refused.
  server.maxChunkBytes = 200_000;
  const capture = await send({ type: 'start', label: 'cut-before', project: 'acme-shop' });
  await record({
    ...entry('big'),
    request: { method: 'POST', url: 'https://example.com/big', headers: [], postData: { mimeType: 'text/plain', text: 'p'.repeat(150_000) } },
    response: { status: 200, headers: [], content: { size: 600_000, mimeType: 'application/json', text: 'x'.repeat(600_000) } },
  });
  for (const n of [1, 2, 3]) await record(entry(`behind-${n}`));
  const refusals = server.tooLarge;
  alarmFires();
  const carriesBig = (c) => c.entries.some((e) => e.request.url.endsWith('/big'));
  await until(() => chunks(capture.captureId).some(carriesBig), 'the cut response to be uploaded');
  const refused = server.tooLarge - refusals;
  const accepted = chunks(capture.captureId).find(carriesBig);
  const settled = Date.now() + 2_000;
  let queued;
  while ((queued = await queuedFor(capture.captureId)) && Date.now() < settled) await new Promise((resolve) => setTimeout(resolve, 5));
  await stopAndDrain();
  server.maxChunkBytes = 20_000_000;

  check('an entry larger than the limit the handshake gave is cut before it is sent, and nothing is refused', () => {
    assert.equal(refused, 0);
    assert.equal(accepted.seq, 1);
    assert.deepEqual(accepted.entries.map((e) => e.request.url.split('/').pop()), ['big', 'behind-1', 'behind-2', 'behind-3']);
  });
  check('its response body is marked too-large-for-server, and its request body, which fits, is kept', () => {
    const [big] = accepted.entries;
    assert.equal(big.response.content._bodySkipped, 'too-large-for-server');
    assert.equal(big.response.content.text, undefined);
    assert.equal(big.response.content.size, 600_000);
    assert.equal(big.request.postData.text.length, 150_000);
    assert.equal(big.request.postData._bodySkipped, undefined);
  });
  check('and one tick of the alarm leaves nothing queued', () => assert.equal(queued, 0));
}

{
  // A server on Vercel: the application takes 4,000,000 bytes a chunk, and
  // the platform in front refuses a compressed body over 4.5 MB with its own
  // 413, which names no limit. A 6 MB binary body is 8 MB of base64, over
  // 4.5 MB however well it compresses. Sent, the platform's 413 would halve
  // the batch size for the rest of the capture.
  server.maxChunkBytes = 4_000_000;
  server.proxyMaxBytes = 4_500_000;
  const capture = await send({ type: 'start', label: 'vercel', project: 'acme-shop' });
  await record({
    ...entry('video.webm'),
    response: { status: 200, headers: [], content: { size: 6_000_000, mimeType: 'video/webm', text: randomBytes(6_000_000).toString('base64'), encoding: 'base64' } },
  });
  await record(entry('after-video'));
  const refusals = server.tooLarge;
  const first = await send({ type: 'flush' });
  // Then about 1.2 MB of text, which goes in one chunk unless the batch size
  // was halved from 1,500,000 bytes.
  for (let n = 0; n < 10; n++) {
    await record({ ...entry(`text-${n}`), response: { status: 200, headers: [], content: { size: 120_000, mimeType: 'text/plain', text: 't'.repeat(120_000) } } });
  }
  const before = chunks(capture.captureId).length;
  const second = await send({ type: 'flush' });
  const sent = chunks(capture.captureId);
  await stopAndDrain();
  server.maxChunkBytes = 20_000_000;
  server.proxyMaxBytes = Infinity;

  check('a body larger than the server takes in one request is left out before the send, not after a 413', () => {
    assert.equal(server.tooLarge, refusals);
    const video = sent[0].entries[0];
    assert.equal(video.request.url, 'https://example.com/video.webm');
    assert.equal(video.response.content._bodySkipped, 'too-large-for-server');
    assert.equal(video.response.content.encoding, undefined);
    assert.deepEqual(sent[0].entries.map((e) => e.request.url.split('/').pop()), ['video.webm', 'after-video']);
    assert.equal(first.pending, 0);
    assert.equal(first.lastError, null);
  });
  check('and the batch size stays as it was for what the capture records next', () => {
    assert.equal(sent.length - before, 1);
    assert.equal(sent.at(-1).entries.length, 10);
    assert.equal(second.pending, 0);
  });
}

{
  // What the popup shows after a 413, from the server and from a proxy.
  const { Uploader } = await import('../upload.js');
  const uploader = new Uploader({ serverBase: 'https://netcapture.example.test', ingestSecret: 'test-secret', uploadEnabled: true });
  await uploader.handshake(); // the server says it takes 20,000,000 bytes
  const big = { ...entry('big'), _webSocketMessages: [{ type: 'receive', time: 0, opcode: 1, data: randomBytes(3000).toString('base64') }] };
  server.maxChunkBytes = 1000;
  const fromServer = await uploader.chunk('20261015-000000-413', 1, [big], []).catch((err) => err);
  server.maxChunkBytes = 20_000_000;
  server.proxyMaxBytes = 1000;
  const fromProxy = await uploader.chunk('20261015-000000-413', 1, [big], []).catch((err) => err);
  server.proxyMaxBytes = Infinity;

  check("a server's 413 is shown with the limit it states", () => {
    assert.equal(fromServer.tooBig, true);
    assert.equal(fromServer.message, 'chunk too large for this server (max 1000 bytes)');
  });
  check("a proxy's 413 is not shown with a limit the handshake gave, which did not apply", () => {
    assert.equal(fromProxy.tooBig, true);
    assert.doesNotMatch(fromProxy.message, /\d/);
  });
}

// --- batches measured as the server measures them ---------------------------
{
  // A server that takes 60,000 bytes a chunk. The entries are mostly
  // two-byte characters, so counted in characters a batch of them is nearly
  // twice what the server counts; and the page titles are long.
  const limit = 60_000;
  server.maxChunkBytes = limit;
  const capture = await send({ type: 'start', label: 'utf8', project: 'acme-shop' });
  for (let n = 0; n < 12; n++) {
    await record({
      ...entry(`utf8-${n}`),
      response: { status: 200, headers: [], content: { size: 9000, mimeType: 'text/plain', text: 'é'.repeat(9000) } },
    });
  }
  for (let n = 0; n < 200; n++) {
    await recordPage({
      id: `page_utf8_${n}`,
      startedDateTime: '2026-10-15T00:00:00.000Z',
      title: `https://blog.example.com/${'中'.repeat(200)}/${n}`,
      pageTimings: { onContentLoad: -1, onLoad: -1 },
    });
  }
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  const sent = chunks(capture.captureId);
  await stopAndDrain();
  server.maxChunkBytes = 20_000_000;

  check('a batch is measured in UTF-8 bytes, as the server counts it, so none is refused as too large', () => {
    assert.equal(server.tooLarge, refusals, `${server.tooLarge - refusals} refused`);
    for (const c of sent) {
      const size = Buffer.byteLength(JSON.stringify(c));
      assert.ok(size <= limit, `chunk ${c.seq} is ${size} bytes`);
    }
  });
  check('pages count against it too, and every entry and page is uploaded', () => {
    assert.equal(sent.flatMap((c) => c.entries).length, 12);
    assert.equal(new Set(sent.flatMap((c) => c.pages || []).map((p) => p.id)).size, 200);
    assert.equal(pushed.pending, 0);
    assert.equal(pushed.lastError, null);
  });
}

// --- entries a failed Stop left behind --------------------------------------
{
  const first = await send({ type: 'start', label: 'checkout', project: 'acme-shop' });
  for (const n of [1, 2, 3]) await record(entry(`checkout-${n}`));
  server.up = false;
  const stopped = await stopAndDrain();
  const waiting = await queuedFor(first.captureId);
  const alarmSet = scheduled.has('har-flush');
  server.up = true;
  const before = server.posts.length;
  const pushed = await send({ type: 'flush' });
  const posted = server.posts.slice(before);

  check('a Stop that cannot upload leaves its entries waiting, and says when it tries again', () => {
    assert.equal(stopped.recording, false);
    assert.equal(waiting, 3);
    assert.equal(stopped.pending, 3);
    assert.match(stopped.lastError || '', /^ingest 503/);
    assert.ok(stopped.retryAt > Date.now(), `retryAt ${stopped.retryAt}`);
    assert.ok(alarmSet, 'no alarm to try again');
    assert.deepEqual(stopped.waiting.map((w) => [w.captureId, w.entries, w.uploadable]), [[first.captureId, 3, true]]);
  });
  check('Push now after Stop uploads them to the capture that recorded them', () => {
    const sent = posted.filter((p) => p.op === 'chunk');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].captureId, first.captureId);
    assert.equal(sent[0].project, 'acme-shop');
    assert.equal(sent[0].seq, 1);
    assert.equal(sent[0].entries.length, 3);
    assert.equal(pushed.pending, 0);
    assert.equal(pushed.uploaded, 3);
    assert.equal(pushed.lastError, null);
    assert.equal(pushed.retryAt, null);
    assert.deepEqual(pushed.waiting, []);
  });
  check('and finishes that capture with the counts that include them', () => {
    const finish = posted.find((p) => p.op === 'finish');
    assert.equal(finish?.captureId, first.captureId);
    assert.equal(finish.entries, 3);
    assert.equal(finish.chunks, 1);
  });
  check('after which nothing is left for the flush alarm', () => assert.equal(scheduled.has('har-flush'), false));
}

{
  const first = await send({ type: 'start', label: 'cart', project: 'acme-shop' });
  for (const n of [1, 2, 3]) await record(entry(`cart-${n}`));
  server.up = false;
  await stopAndDrain();
  const second = await send({ type: 'start', label: 'posts', project: 'blog' });
  await record(entry('posts-1'));
  const waiting = await queuedFor(first.captureId);
  const own = await queuedFor(second.captureId);
  server.up = true;
  const before = server.posts.length;
  const pushed = await send({ type: 'flush' });
  const posted = server.posts.slice(before);
  await stopAndDrain();

  check('Start goes ahead while a stopped capture has entries waiting', () => {
    assert.equal(second.recording, true);
    // Its own start is what fails, with the server down.
    assert.match(second.lastError || '', /^start: ingest 503/);
    assert.deepEqual(second.waiting.map((w) => [w.captureId, w.entries]), [[first.captureId, 3]]);
  });
  check('and they stay that capture\'s, apart from the new one\'s', () => {
    assert.equal(waiting, 3);
    assert.equal(own, 1);
    assert.equal(second.pending, 0);
  });
  check('Push now uploads each capture\'s to its own project', () => {
    const sent = posted.filter((p) => p.op === 'chunk').map((p) => [p.captureId, p.project, p.seq, p.entries.length]);
    assert.deepEqual(sent.sort(), [
      [first.captureId, 'acme-shop', 1, 3],
      [second.captureId, 'blog', 1, 1],
    ].sort());
    assert.ok(posted.some((p) => p.op === 'finish' && p.captureId === first.captureId));
    assert.ok(!posted.some((p) => p.op === 'finish' && p.captureId === second.captureId), 'the recording capture was finished');
    assert.deepEqual(pushed.waiting, []);
  });
}

{
  // Nobody presses Push now: the alarm tries again once it is due.
  const first = await send({ type: 'start', label: 'search', project: 'acme-shop' });
  for (const n of [1, 2]) await record(entry(`search-${n}`));
  server.up = false;
  const stopped = await stopAndDrain();
  // Not due yet: the alarm going off early changes nothing.
  const early = server.requests;
  alarmFires();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const madeEarly = server.requests - early;
  // Due, with the server still down: the next try is later still.
  await store.updateCapture(first.captureId, { retryAt: Date.now() - 1 });
  const tried = server.requests;
  alarmFires();
  await until(() => server.requests > tried, 'the try');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await send({ type: 'status' });
  // Due again, with the server back.
  server.up = true;
  await store.updateCapture(first.captureId, { retryAt: Date.now() - 1 });
  const before = server.posts.length;
  alarmFires();
  await until(() => server.posts.slice(before).some((p) => p.op === 'finish' && p.captureId === first.captureId), 'the finish');
  let drained = await send({ type: 'status' });
  const finishing = Date.now() + 30_000;
  while ((drained.waiting.length || scheduled.has('har-flush')) && Date.now() < finishing) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    drained = await send({ type: 'status' });
  }

  check('the alarm does not try a stopped capture again before it is due', () => assert.equal(madeEarly, 0));
  check('each failed try waits twice as long before the next', () => {
    const first = stopped.retryAt - Date.now();
    const next = second.retryAt - Date.now();
    assert.ok(first > 0 && first <= 30_000, `first wait ${first} ms`);
    assert.ok(next > 30_000 && next <= 60_000, `second wait ${next} ms`);
  });
  check('once due, the alarm uploads what was left and finishes the capture, without Push now', () => {
    assert.deepEqual(chunks(first.captureId).flatMap((c) => c.entries).map((e) => e.request.url.split('/').pop()), ['search-1', 'search-2']);
    assert.equal(drained.pending, 0);
    assert.equal(drained.lastError, null);
    assert.deepEqual(drained.waiting, []);
    assert.equal(scheduled.has('har-flush'), false);
  });
}

{
  // A server gone for a long time: the waits stop doubling at 15 minutes.
  const capture = await send({ type: 'start', label: 'long-outage', project: 'acme-shop' });
  await record(entry('long-outage-1'));
  server.up = false;
  await stopAndDrain();
  // Nine failed tries noted: a tenth that doubled again would wait 30 s
  // times 2^9, over four hours.
  await store.updateCapture(capture.captureId, { failures: 9, retryAt: Date.now() - 1 });
  alarmFires();
  let noted = null;
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; ) {
    noted = await store.getCapture(capture.captureId);
    if (noted.failures === 10) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const wait = noted.retryAt - Date.now();
  server.up = true;
  await send({ type: 'discard', captureId: capture.captureId });

  check('after many failed tries the next waits no more than 15 minutes', () => {
    assert.equal(noted.failures, 10);
    assert.ok(wait > 15 * 60_000 - 5_000 && wait <= 15 * 60_000, `waits ${wait} ms`);
  });
}

{
  // A long queue: a run of the drain starts no upload once its time is up,
  // and the next alarm goes on with the rest.
  storage.flushEntries = 2;
  const capture = await send({ type: 'start', label: 'long-queue', project: 'acme-shop' });
  delete storage.flushEntries;
  for (const n of [1, 2, 3, 4, 5, 6]) await record(entry(`long-queue-${n}`));
  const runMs = worker.DRAIN.runMs;
  worker.DRAIN.runMs = 50;
  server.delay = 100;
  await send({ type: 'stop' });
  await until(() => chunks(capture.captureId).length > 0, 'the first chunk');
  // Time for two more chunks, were they sent.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const firstRun = {
    chunks: chunks(capture.captureId).length,
    queued: await queuedFor(capture.captureId),
    finished: server.posts.some((p) => p.op === 'finish' && p.captureId === capture.captureId),
    alarm: scheduled.has('har-flush'),
    status: await send({ type: 'status' }),
  };
  worker.DRAIN.runMs = runMs;
  server.delay = 0;
  alarmFires();
  await until(() => server.posts.some((p) => p.op === 'finish' && p.captureId === capture.captureId), 'the finish');
  const waitingThen = firstRun.status.waiting.find((w) => w.captureId === capture.captureId);

  check('a run of the drain starts no upload once its time is up', () => {
    assert.equal(firstRun.chunks, 1);
    assert.equal(firstRun.queued, 4);
    assert.equal(firstRun.finished, false);
  });
  check('and leaves the rest to the next alarm, as no failure', () => {
    assert.ok(firstRun.alarm, 'no alarm set');
    assert.equal(waitingThen?.entries, 4);
    assert.equal(waitingThen.retryAt, null);
    assert.equal(waitingThen.lastError, null);
  });
  check('which uploads it, and finishes the capture', () =>
    assert.deepEqual(chunks(capture.captureId).map((c) => [c.seq, c.entries.length]), [[1, 2], [2, 2], [3, 2]]));
}

{
  const first = await send({ type: 'start', label: 'discarded', project: 'acme-shop' });
  for (const n of [1, 2]) await record(entry(`discarded-${n}`));
  server.up = false;
  await stopAndDrain();
  const second = await send({ type: 'start', label: 'kept', project: 'acme-shop' });
  const refused = await send({ type: 'discard', captureId: second.captureId });
  const discarded = await send({ type: 'discard', captureId: first.captureId });
  const left = await queuedFor(first.captureId);
  server.up = true;
  await send({ type: 'flush' });
  await stopAndDrain();

  check('Discard drops what a stopped capture left, which then never reaches the server', () => {
    assert.equal(left, 0);
    assert.deepEqual(discarded.waiting, []);
    assert.deepEqual(chunks(first.captureId), []);
  });
  check('and is refused for the capture being recorded', () => {
    assert.match(refused.error || '', /being recorded/);
    assert.equal(refused.recording, true);
  });
}

{
  const first = await send({ type: 'start', label: 'payment', project: 'acme-shop' });
  for (const n of [1, 2]) await record(entry(`payment-${n}`));
  server.up = false;
  await stopAndDrain();
  // The next capture's project is usually picked between Stop and Start.
  await send({ type: 'setProject', project: 'blog' });
  const saved = await saveHar();
  const second = await send({ type: 'start', label: 'refund', project: 'blog' });
  const savedLater = await saveHar(first.captureId);
  server.up = true;
  const before = server.posts.length;
  await send({ type: 'flush' });
  const posted = server.posts.slice(before).filter((p) => p.captureId === first.captureId);
  await stopAndDrain();

  check('picking the next project leaves the stopped capture\'s entries in its own', () =>
    assert.deepEqual(posted.map((p) => [p.op, p.captureId, p.project]), [
      ['chunk', first.captureId, 'acme-shop'],
      ['finish', first.captureId, 'acme-shop'],
    ]));
  check('and Save .har files them under it too', () => {
    assert.equal(saved.log._capture.id, first.captureId);
    assert.equal(saved.log._capture.project, 'acme-shop');
    assert.equal(saved.log.entries.length, 2);
  });
  check('also once the next capture is recording', () => {
    assert.equal(second.recording, true);
    assert.equal(savedLater.log._capture.id, first.captureId);
    assert.equal(savedLater.log._capture.project, 'acme-shop');
    assert.deepEqual(savedLater.log.entries.map((e) => e.request.url.split('/').pop()), ['payment-1', 'payment-2']);
  });
}

{
  const first = await send({ type: 'start', label: 'wishlist', project: 'acme-shop' });
  await record(entry('wishlist-1'));
  server.up = false;
  await stopAndDrain();
  server.up = true;
  // The leftovers upload, but the server will not finish the capture: it no
  // longer knows it.
  server.refuseFinish = true;
  const pushed = await send({ type: 'flush' });
  server.refuseFinish = false;
  const uploaded = chunks(first.captureId).flatMap((c) => c.entries).length;

  check('a finish the server refuses as unknown is shown', () => {
    assert.equal(uploaded, 1);
    assert.match(pushed.lastError || '', /^finish: ingest 404/);
  });
  check('and not tried for ever: everything else was uploaded', () => {
    assert.deepEqual(pushed.waiting, []);
    assert.equal(pushed.pending, 0);
    assert.equal(scheduled.has('har-flush'), false);
  });
}

// --- a start the server never received --------------------------------------
{
  // The server is down when the capture starts, and back before Stop.
  server.up = false;
  const capture = await send({ type: 'start', label: 'offline-start', project: 'acme-shop' });
  server.up = true;
  await record(entry('offline-start-1'));
  const stopped = await stopAndDrain();
  const ops = server.posts.filter((p) => p.captureId === capture.captureId).map((p) => p.op);

  check('a start the server did not get is sent again before the first chunk', () => {
    assert.match(capture.lastError || '', /^start: /);
    assert.deepEqual(ops, ['start', 'chunk', 'finish']);
  });
  check('so the capture is finished, not refused as unknown', () => assert.equal(stopped.lastError, null));
}

{
  // Down for the whole capture: Push now after Stop sends the start first.
  server.up = false;
  const capture = await send({ type: 'start', label: 'offline-capture', project: 'acme-shop' });
  await record(entry('offline-capture-1'));
  await stopAndDrain();
  server.up = true;
  const pushed = await send({ type: 'flush' });
  const ops = server.posts.filter((p) => p.captureId === capture.captureId).map((p) => p.op);

  check("Push now after Stop sends a stopped capture's start before its leftovers", () => {
    assert.deepEqual(ops, ['start', 'chunk', 'finish']);
    assert.equal(pushed.lastError, null);
    assert.equal(pushed.pending, 0);
  });
}

{
  // Nothing recorded, and the server down from Start to the next Start.
  server.up = false;
  const first = await send({ type: 'start', label: 'offline-empty', project: 'acme-shop' });
  const stopped = await stopAndDrain();
  const second = await send({ type: 'start', label: 'next', project: 'acme-shop' });
  server.up = true;
  await send({ type: 'flush' });
  await stopAndDrain();
  const ops = server.posts.filter((p) => p.captureId === first.captureId).map((p) => p.op);

  check('a capture whose start never got through waits, with nothing queued, for its start and finish', () =>
    assert.deepEqual(stopped.waiting.map((w) => [w.captureId, w.entries, w.pages]), [[first.captureId, 0, 0]]));
  check('does not hold up the next Start', () => assert.equal(second.recording, true));
  check('and is started and finished once the server is back', () => assert.deepEqual(ops, ['start', 'finish']));
}

{
  // A start waiting for a server that lists the policy feature, and the
  // secret corrected in Settings meanwhile: the drain uploads with a new
  // uploader, made for the new secret, which must still know the server's
  // features.
  server.features = ['policy'];
  server.up = false;
  const capture = await send({ type: 'start', label: 'policy-waits', project: 'acme-shop' });
  await stopAndDrain();
  const { policy } = await store.getCapture(capture.captureId);
  await store.updateCapture(capture.captureId, { retryAt: null });
  storage.ingestSecret = 'corrected-secret';
  server.up = true;
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  storage.ingestSecret = 'test-secret';
  server.features = null;

  check('a start sent after the secret is corrected keeps its policy, for a server that lists the feature', () => {
    assert.equal(policy?.v, 1);
    assert.deepEqual(start?.policy, policy);
  });
}

// --- the policy pinned at Start ------------------------------------------------
{
  // A server that lists the policy feature, and Settings as a person left them.
  server.features = ['policy', 'acme.audit'];
  Object.assign(storage, { redactSecrets: false, scope: 'all-tabs', includeUrls: [], excludeUrls: ['/analytics/'] });
  const capture = await send({ type: 'start', label: 'policy', project: 'acme-shop' });
  const kept = await store.getCapture(capture.captureId);
  await record(entry('policy-1'));
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  await stopAndDrain();
  const policy = kept?.policy;

  check('Start pins the policy: the record resolved, the settings, and what the server offered', () => {
    assert.deepEqual(policy, {
      v: 1,
      preset: 'network',
      bodies: 'text',
      maxBodyBytes: 2_000_000,
      bodyCeiling: 2_000_000,
      maxPostBytes: 1_000_000,
      wsFrameBytes: 65_536,
      actions: false,
      outlines: false,
      snapshots: false,
      screenshots: false,
      console: 'off',
      storage: 'off',
      reloadAtStart: false,
      maskCredentials: true,
      maskRules: 1,
      redactSecrets: false,
      scope: 'all-tabs',
      include: [],
      exclude: ['/analytics/'],
      server: { policy: true, events: false, blobs: false, maxChunkBytes: server.maxChunkBytes },
      extension: '0.0.0-test',
      chrome: null,
    });
  });
  check('Start answers with the pinned policy in the state, for the popup', () => assert.deepEqual(capture.policy, policy));
  check('the start carries it to a server that lists the feature, with the fields of 1.0 as before', () => {
    assert.deepEqual(start?.policy, policy);
    assert.deepEqual([start.scope, start.bodies, start.redacted], ['all-tabs', 'text', false]);
  });
  server.features = null;
  storage.excludeUrls = [];
}

{
  // The same Start against a server of 1.0, which lists no features.
  const capture = await send({ type: 'start', label: 'no-policy', project: 'acme-shop' });
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  const { policy } = (await store.getCapture(capture.captureId)) ?? {};
  await stopAndDrain();

  check('a server without the policy feature is sent no policy', () => {
    assert.ok(start, 'no start');
    assert.equal('policy' in start, false);
  });
  check('the capture pins one all the same, which says the server would not keep it', () =>
    assert.deepEqual(policy?.server, { policy: false, events: false, blobs: false, maxChunkBytes: server.maxChunkBytes }));
}

{
  // Custom: every body, with no cap. The legacy keys say what release 1.0
  // could use, which is not what this capture records with.
  storage.record = { preset: 'custom', bodies: 'all', maxBodyBytes: null, actions: false, outlines: false, snapshots: false, screenshots: false, console: 'off', storage: 'off', reloadAtStart: false };
  Object.assign(storage, { bodies: 'all', maxBodyBytes: 2_000_000 });
  const enabledFrom = commands.length;
  const capture = await send({ type: 'start', label: 'no-limit', project: 'acme-shop' });
  const enabled = commands.slice(enabledFrom).filter((c) => c.method === 'Network.enable');
  bodies.big1 = 'x'.repeat(10);
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'big1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'Image',
    request: { url: 'https://cdn.example.com/hero.webp', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', {
    requestId: 'big1',
    type: 'Image',
    response: { status: 200, mimeType: 'image/webp', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'big1', timestamp: 1000.1, encodedDataLength: 5_000_000 });
  await until(() => commands.some((c) => c.method === 'Network.getResponseBody' && c.params.requestId === 'big1'), 'the 5 MB body read').catch(() => {});
  const asked = commands.some((c) => c.method === 'Network.getResponseBody' && c.params.requestId === 'big1');
  const { policy } = (await store.getCapture(capture.captureId)) ?? {};
  await stopAndDrain();
  storage.record = null;
  Object.assign(storage, { bodies: 'text', maxBodyBytes: 2_000_000 });

  check('No limit is pinned as null, with the ceiling Chrome sets', () => {
    assert.equal(policy?.preset, 'custom');
    assert.equal(policy.bodies, 'all');
    assert.equal(policy.maxBodyBytes, null);
    assert.equal(policy.bodyCeiling, 33_554_432);
  });
  check('and the capture keeps a binary body larger than the 2,000,000 bytes of the legacy keys', () => assert.ok(asked));
  check('every body with no limit pins frames up to 1 MiB, and has Chrome hand request bodies over with their requests up to 1,000,000 bytes, as any record does', () => {
    assert.deepEqual([policy.maxPostBytes, policy.wsFrameBytes], [1_000_000, 1_048_576]);
    assert.ok(enabled.length > 0);
    assert.deepEqual([...new Set(enabled.map((c) => c.params.maxPostDataSize))], [1_000_000]);
  });
}

{
  // Five responses that Chrome says are 30 MiB each: the worker holds at
  // most 128 MiB of bodies at once, so the fifth is asked for only once the
  // first one's entry is stored.
  storage.record = { preset: 'custom', bodies: 'all', maxBodyBytes: null, actions: false, outlines: false, snapshots: false, screenshots: false, console: 'off', storage: 'off', reloadAtStart: false };
  const capture = await send({ type: 'start', label: 'in-flight', project: 'acme-shop' });
  const hold = idb.hold((name, method) => name === 'entries' && method === 'add');
  const huge = (id) => {
    bodies[id] = 'x'.repeat(16);
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Media',
      request: { url: `https://cdn.example.com/${id}.mp4`, method: 'GET', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Media', response: { status: 200, mimeType: 'video/mp4', headers: {} } });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.dataReceived', { requestId: id, dataLength: 30 * 1024 * 1024, encodedDataLength: 1000 });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 1000 });
  };
  const asked = (id) => commands.some((c) => c.method === 'Network.getResponseBody' && c.params.requestId === id);
  for (const id of ['huge1', 'huge2', 'huge3', 'huge4']) huge(id);
  await hold.reached;
  await until(() => ['huge2', 'huge3', 'huge4'].every(asked), 'the bodies that fit read');
  huge('huge5');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const secondWhileFirstUnstored = asked('huge5');
  hold.release();
  await until(() => asked('huge5'), 'the fifth body read');
  await stopAndDrain();
  storage.record = null;
  check('the worker reads a body that does not fit beside those in flight once the first of them is stored', () => {
    assert.equal(secondWhileFirstUnstored, false);
    assert.ok(capture.captureId);
  });
}

{
  // Any other choice tells Chrome what release 1.0 did.
  const enabledFrom = commands.length;
  await send({ type: 'start', label: 'post-limit', project: 'acme-shop' });
  const enabled = commands.slice(enabledFrom).filter((c) => c.method === 'Network.enable');
  await stopAndDrain();
  check('Network only has Chrome hand request bodies over up to 1,000,000 bytes, as release 1.0 did', () => {
    assert.ok(enabled.length > 0);
    assert.deepEqual([...new Set(enabled.map((c) => c.params.maxPostDataSize))], [1_000_000]);
  });
}

{
  // Settings changed while recording, and the worker restarted: the resumed
  // capture keeps the policy it pinned, which its start, still to be sent,
  // carries, and records with the record it pinned, not the one Settings
  // hold by then.
  server.features = ['policy'];
  server.up = false;
  const capture = await send({ type: 'start', label: 'policy-resume', project: 'acme-shop' });
  const pinned = (await store.getCapture(capture.captureId)).policy;
  const pinnedRecord = (await store.getCapture(capture.captureId)).settings.record;
  // Full site: every body, with no cap.
  Object.assign(storage, { redactSecrets: true, record: { preset: 'full' }, bodies: 'all', maxBodyBytes: 2_000_000 });
  const handshakes = server.handshakes;
  await import('../background.js?policy-resume');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  const resumed = await send({ type: 'status' });
  // A binary body after the restart, which the pinned Network only leaves out.
  bodies.resumedBinary = 'x'.repeat(10);
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'resumedBinary',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'Image',
    request: { url: 'https://cdn.example.com/after-restart.webp', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', {
    requestId: 'resumedBinary',
    type: 'Image',
    response: { status: 200, mimeType: 'image/webp', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'resumedBinary', timestamp: 1000.1, encodedDataLength: 3_000_000 });
  const settle = Date.now() + 2_000;
  while (!(await queuedFor(capture.captureId)) && Date.now() < settle) await new Promise((resolve) => setTimeout(resolve, 5));
  server.up = true;
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  const binary = chunks(capture.captureId)
    .flatMap((c) => c.entries)
    .find((e) => e.request.url.endsWith('/after-restart.webp'));
  const asked = commands.some((c) => c.method === 'Network.getResponseBody' && c.params.requestId === 'resumedBinary');
  await stopAndDrain();
  Object.assign(storage, { redactSecrets: false, record: null, bodies: 'text', maxBodyBytes: 2_000_000 });
  server.features = null;

  check('a resumed capture keeps the policy it pinned at Start', () => {
    assert.equal(resumed.captureId, capture.captureId);
    assert.deepEqual(resumed.policy, pinned);
    assert.equal(pinned.preset, 'network');
    assert.equal(pinned.redactSecrets, false);
  });
  check('and its start carries that policy', () => assert.deepEqual(start?.policy, pinned));
  check('and it records with the record it pinned, not the one Settings hold since', () => {
    assert.equal(pinnedRecord?.preset, 'network');
    assert.deepEqual(resumed.settings?.record, pinnedRecord);
    assert.equal(resumed.settings.bodies, 'text');
    assert.equal(resumed.settings.maxBodyBytes, 2_000_000);
  });
  check('so a binary body recorded after the restart is left out, as Network only says', () => {
    assert.equal(binary?.response.content._bodySkipped, 'binary');
    assert.equal(binary.response.content.text, undefined);
    assert.equal(asked, false);
  });
}

{
  // The handshake is slow to answer, and the flush alarm fires meanwhile:
  // the start waits for the answer, so that it carries the policy to a
  // server that keeps it.
  server.features = ['policy'];
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  const starting = send({ type: 'start', label: 'policy-slow', project: 'acme-shop' });
  await until(() => server.unanswered.size > 0, 'the handshake at the server');
  const { captureId } = await send({ type: 'status' });
  await record(entry('policy-slow-1'));
  alarmFires();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const sentEarly = server.posts.filter((p) => p.captureId === captureId).map((p) => p.op);
  server.stalls = false;
  answer();
  const started = await starting;
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === captureId);
  await stopAndDrain();
  server.features = null;

  check('nothing is uploaded before the handshake answers', () => assert.deepEqual(sentEarly, []));
  check('the start then carries the policy, pinned with what the server offered', () => {
    assert.equal(start?.policy?.server?.policy, true);
    assert.deepEqual(start.policy, started.policy);
  });
}

{
  // A handshake that does not answer within its time: the policy is pinned
  // with the server's offer unknown. The start goes once a later handshake
  // says whether the server keeps a policy.
  // The server is down: its handshake is not answered, and its uploads fail.
  Object.assign(upload.TIMEOUTS ?? {}, { get: 50 });
  server.features = ['policy'];
  server.up = false;
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  // within() holds a timer: the request's own time limit does not keep Node running.
  const starting = send({ type: 'start', label: 'policy-unknown', project: 'acme-shop' });
  await within(starting, 2_000);
  const capture = await starting;
  server.stalls = false;
  answer();
  server.up = true;
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);
  const handshakes = server.handshakes;
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  await stopAndDrain();
  server.features = null;

  check('a server whose handshake did not answer at Start is pinned as unknown', () => assert.equal(capture.policy?.server, 'unknown'));
  check('the next upload asks again, and its start carries the policy to the server that keeps it', () => {
    assert.ok(server.handshakes > handshakes, 'no handshake');
    assert.deepEqual(start?.policy, capture.policy);
  });
}

{
  // A handshake that does not answer, against a server whose uploads would
  // succeed: nothing is sent, the start included, until one has answered.
  // Sent meanwhile, the start would go without its policy to a server that
  // keeps one, and once acknowledged would not be sent again.
  Object.assign(upload.TIMEOUTS ?? {}, { get: 50 });
  server.features = ['policy'];
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  const starting = send({ type: 'start', label: 'policy-held', project: 'acme-shop' });
  await within(starting, 2_000);
  const capture = await starting;
  await record(entry('policy-held-1'));
  // within() holds a timer: the request's own time limit does not keep Node running.
  const pushing = send({ type: 'flush' });
  await within(pushing, 2_000);
  const pushed = await pushing;
  const sentEarly = server.posts.filter((p) => p.captureId === capture.captureId).map((p) => p.op);
  const queuedEarly = await queuedFor();
  server.stalls = false;
  answer();
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);
  const again = await send({ type: 'flush' });
  const sent = server.posts.filter((p) => p.captureId === capture.captureId);
  await stopAndDrain();
  server.features = null;

  check('a handshake that does not answer holds every upload, the start included, and says why', () => {
    assert.deepEqual(sentEarly, []);
    assert.equal(queuedEarly, 1);
    assert.match(pushed.lastError ?? '', /^the server did not say what it accepts \(no answer within \d+ s\b/);
  });
  check('once one answers, the start goes with its policy, then the entries', () => {
    assert.deepEqual(sent.map((p) => p.op), ['start', 'chunk']);
    assert.deepEqual(sent[0].policy, capture.policy);
    assert.equal(again.pending, 0);
    assert.equal(again.lastError, null);
  });
}

{
  // A server that does not implement the handshake answers it, with a 404:
  // it offers nothing, and uploads go as to a server of 1.0.
  server.noHandshake = true;
  const capture = await send({ type: 'start', label: 'no-handshake', project: 'acme-shop' });
  await record(entry('no-handshake-1'));
  const pushed = await send({ type: 'flush' });
  const sent = server.posts.filter((p) => p.captureId === capture.captureId);
  await stopAndDrain();
  server.noHandshake = false;

  check('a server that answers the handshake with a 404 is sent the capture, without a policy', () => {
    assert.deepEqual(sent.map((p) => p.op), ['start', 'chunk']);
    assert.equal('policy' in sent[0], false);
    assert.equal(pushed.pending, 0);
    assert.equal(pushed.lastError, null);
    assert.deepEqual(capture.policy?.server, { policy: false, events: false, blobs: false, maxChunkBytes: 20_000_000 });
  });
}

{
  // A worker restart before the Start's handshake answered: the capture's
  // policy was never pinned, and its start waits without one. The resumed
  // capture pins it once its server answers, as Start does, before the
  // start goes.
  server.features = ['policy'];
  server.up = false;
  const capture = await send({ type: 'start', label: 'unpinned-resume', project: 'acme-shop' });
  // What the first worker leaves when it is stopped before the handshake answers.
  await store.updateCapture(capture.captureId, (r) => {
    const { policy: _policy, ...rest } = r;
    const { policy: _sent, ...start } = r.unsentStart;
    return { ...rest, unsentStart: start };
  });
  const { policy: _shown, ...state } = await store.getMeta('state');
  await store.setMeta('state', state);
  const handshakes = server.handshakes;
  await import('../background.js?unpinned-resume');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  // Pinned once the resumed worker's handshake has answered, as at Start.
  let resumed = null;
  for (const deadline = Date.now() + 5_000; !resumed?.policy && Date.now() < deadline; ) {
    resumed = await send({ type: 'status' });
    if (!resumed.policy) await new Promise((resolve) => setTimeout(resolve, 2));
  }
  const startsBefore = server.posts.filter((p) => p.op === 'start' && p.captureId === capture.captureId).length;
  server.up = true;
  const pushed = await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  const kept = (await store.getCapture(capture.captureId))?.policy;
  await stopAndDrain();
  server.features = null;

  check('a capture resumed before its policy was pinned pins it once its server answers, before its start goes', () => {
    assert.ok(resumed?.policy, 'no policy shown after the resume');
    assert.equal(startsBefore, 0);
  });
  check('its start goes with a policy pinned from the settings it started with, which it keeps and shows', () => {
    assert.equal(start?.policy?.preset, 'network');
    assert.equal(start.policy.server?.policy, true);
    assert.deepEqual(start.policy, kept);
    assert.deepEqual(pushed.policy, start.policy);
    assert.deepEqual(resumed.policy, start.policy);
  });
}

{
  // A capture begun by 1.0.1 and stopped, its start never acknowledged:
  // 1.0.1 pinned the body settings without a record, and no policy, and the
  // start waits without one. Uploaded after the update, the start goes with
  // a policy made from the settings 1.0.1 pinned. 1.0.1 did not mask
  // credentials, and pinned no maskCredentials.
  server.features = ['policy'];
  server.up = false;
  const capture = await send({ type: 'start', label: 'from-1.0.1', project: 'acme-shop' });
  await record(entry('from-1.0.1-1'));
  await stopAndDrain();
  const { record: _record, maskCredentials: _masked, ...pinnedBy101 } = (await store.getCapture(capture.captureId)).settings;
  const settings = { ...pinnedBy101, bodies: 'all', maxBodyBytes: 5_000_000 };
  await store.updateCapture(capture.captureId, (r) => {
    const { policy: _policy, ...rest } = r;
    const { policy: _sent, ...start } = r.unsentStart;
    return { ...rest, settings, unsentStart: { ...start, bodies: 'all' }, retryAt: null };
  });
  const { policy: _shown, ...state } = await store.getMeta('state');
  await store.setMeta('state', { ...state, settings });
  // The worker the update starts.
  await import('../background.js?from-1.0.1');
  server.up = true;
  const pushed = await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === capture.captureId);
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);
  server.features = null;

  check('a start 1.0.1 left unsent goes with a policy made from the body settings it pinned', () => {
    assert.equal(start?.policy?.preset, 'custom');
    assert.equal(start.policy.bodies, 'all');
    assert.equal(start.policy.maxBodyBytes, 5_000_000);
    assert.equal(start.policy.bodyCeiling, 5_000_000);
    assert.equal(start.policy.server?.policy, true);
  });
  check('which the popup shows, with the entries 1.0.1 left uploaded', () => {
    assert.deepEqual(pushed.policy, start?.policy);
    assert.equal(sent.length, 1);
    assert.equal(pushed.waiting.length, 0);
  });
  check('and which says credentials were not masked, as 1.0.1 recorded them', () => {
    assert.equal(start?.policy?.maskCredentials, false);
    assert.equal('maskRules' in start.policy, false);
  });
}

{
  // Uploads off: the capture stays in this browser, and Save .har carries
  // its policy.
  storage.uploadEnabled = false;
  const capture = await send({ type: 'start', label: 'policy-local', project: 'acme-shop' });
  await record(entry('policy-local-1'));
  await send({ type: 'stop' });
  const har = await saveHar(capture.captureId);
  storage.uploadEnabled = true;

  check('with uploads off the policy is pinned with no server', () => assert.equal(capture.policy?.server, null));
  check('Save .har carries the policy in log._capture', () => assert.deepEqual(har.log._capture.policy, capture.policy));
}

// --- what release 1.0.0 left ------------------------------------------------
{
  // A capture 1.0.0 stopped with entries queued, and a project picked since:
  // 1.0.0 saved no settings, and wrote the picked project into the state. Its
  // record, as the upgrade of the database writes it, has no settings.
  const first = await send({ type: 'start', label: 'legacy', project: 'acme-shop' });
  await record(entry('legacy-1'));
  server.up = false;
  await stopAndDrain();
  server.up = true;
  await store.updateCapture(first.captureId, { settings: null, project: 'blog', retryAt: null });
  await store.setMeta('state', { ...(await store.getMeta('state')), settings: null, project: 'blog' });
  // The worker the update starts, which reads that state.
  await import('../background.js?updated');
  const before = server.posts.length;
  const pushed = await send({ type: 'flush' });
  const started = await send({ type: 'start', label: 'after', project: 'acme-shop' });
  const saved = await saveHar(first.captureId);
  const discarded = await send({ type: 'discard', captureId: first.captureId });
  await stopAndDrain();
  const posted = server.posts.slice(before).filter((p) => p.captureId === first.captureId);

  check('entries a capture 1.0.0 stopped are not uploaded, since it did not keep their project', () => {
    assert.deepEqual(posted, []);
    assert.deepEqual(pushed.waiting.map((w) => [w.captureId, w.entries, w.uploadable]), [[first.captureId, 1, false]]);
  });
  check('they do not hold up Start', () => assert.equal(started.recording, true));
  check('Save .har keeps them, and Discard drops them', () => {
    assert.equal(saved.log.entries.length, 1);
    assert.deepEqual(discarded.waiting, []);
  });
}

// --- Stop while response bodies are still being read ------------------------
{
  const capture = await send({ type: 'start', label: 'orders', project: 'acme-shop' });
  bodies.s1 = '{"ok":true}';
  for (const id of ['s1', 's2']) {
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'XHR',
      request: { url: `https://api.example.com/v1/orders/${id}`, method: 'GET', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', {
      requestId: id,
      type: 'XHR',
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1 });
  }
  // Stop is clicked while both bodies are being read. s2's never arrives.
  await until(() => waiting.size >= 2, 'reading both response bodies');
  const stopped = await stopAndDrain();
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);
  const body = (id) => sent.find((e) => e.request.url.endsWith(`/${id}`))?.response.content;

  check('Stop waits for a body still being read before it detaches', () => {
    assert.equal(body('s1')?.text, '{"ok":true}');
    assert.equal(body('s1')._bodyUnavailable, undefined);
  });
  check('but not for one that never arrives', () => {
    assert.equal(stopped.recording, false);
    assert.equal(body('s2')?._bodyUnavailable, true);
  });
  check('and leaves no tab attached', () => assert.equal(held.size, 0));
}

// --- Stop in two phases ------------------------------------------------------
//
// Stop answers once the tabs are detached and what was recorded is queued;
// the upload of what is left, and finish, run afterwards, from the drain, under
// the keepalive.
{
  const capture = await send({ type: 'start', label: 'two-phase', project: 'acme-shop' });
  for (const n of [1, 2, 3]) await record(entry(`two-phase-${n}`));
  // The server takes its time over the chunk Stop leaves.
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === capture.captureId;
  const handshakes = server.handshakes;
  const stopped = await within(send({ type: 'stop' }), 2_000);
  const heldAtAnswer = held.size;
  await until(() => server.unanswered.size > 0, 'the chunk at the server');
  const meanwhile = { keepalive: keepalive.open, alarm: scheduled.has('har-flush'), status: await send({ type: 'status' }) };
  server.stalls = false;
  answer();
  const after = await drained(capture.captureId);
  const ops = server.posts.filter((p) => p.captureId === capture.captureId).map((p) => p.op);
  await until(() => !keepalive.open && !scheduled.has('har-flush'), 'the worker let go').catch(() => {});

  check('Stop answers before the upload it leaves is done, with every tab detached', () => {
    assert.ok(stopped.settled, 'Stop had not answered');
    assert.equal(stopped.value.recording, false);
    assert.equal(stopped.value.draining, true);
    assert.equal(stopped.value.pending, 3);
    assert.equal(heldAtAnswer, 0);
  });
  check('the upload runs afterwards, under the keepalive, with the flush alarm set to go on with it', () => {
    assert.ok(meanwhile.keepalive, 'no keepalive');
    assert.ok(meanwhile.alarm, 'no alarm');
    assert.equal(meanwhile.status.draining, true);
  });
  check('then sends what was left, and finish once it is all there', () => {
    assert.deepEqual(ops, ['start', 'chunk', 'finish']);
    assert.equal(server.handshakes, handshakes, 'the handshake Start made was made again');
    assert.equal(after.draining, false);
    assert.equal(after.pending, 0);
    assert.equal(after.uploaded, 3);
    assert.deepEqual(after.waiting, []);
  });
  check('and lets the worker go: no keepalive, no alarm', () => {
    assert.equal(keepalive.open, false);
    assert.equal(scheduled.has('har-flush'), false);
  });
}

{
  // Start while the capture before it is still draining.
  const first = await send({ type: 'start', label: 'draining', project: 'acme-shop' });
  for (const n of [1, 2]) await record(entry(`draining-${n}`));
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === first.captureId;
  await send({ type: 'stop' });
  await until(() => server.unanswered.size > 0, "the first capture's chunk at the server");
  const second = await within(send({ type: 'start', label: 'meanwhile', project: 'blog' }), 2_000);
  await record(entry('meanwhile-1'));
  const secondStarted = server.posts.some((p) => p.op === 'start' && p.captureId === second.value?.captureId);
  const firstHeld = server.unanswered.size > 0;
  server.stalls = false;
  answer();
  await drained(first.captureId);
  await stopAndDrain();
  const sent = (id) => chunks(id).flatMap((c) => c.entries).map((e) => e.request.url.split('/').pop());

  check('Start goes ahead while the capture before it is still draining', () => {
    assert.ok(second.settled, 'Start had not answered');
    assert.equal(second.value.recording, true);
    assert.ok(secondStarted, "the new capture's start was not sent");
    assert.ok(firstHeld, "the first capture's chunk was no longer held");
  });
  check('and each capture gets its own entries, and its finish', () => {
    assert.deepEqual(sent(first.captureId), ['draining-1', 'draining-2']);
    assert.deepEqual(sent(second.value.captureId), ['meanwhile-1']);
    for (const id of [first.captureId, second.value.captureId]) {
      assert.equal(server.posts.filter((p) => p.op === 'finish' && p.captureId === id).length, 1, id);
    }
  });
}

{
  // A capture stopped while the drain is busy with the one before it.
  const first = await send({ type: 'start', label: 'busy-drain', project: 'acme-shop' });
  await record(entry('busy-drain-1'));
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === first.captureId;
  await send({ type: 'stop' });
  await until(() => server.unanswered.size > 0, "the first capture's chunk at the server");
  const second = await send({ type: 'start', label: 'stopped-meanwhile', project: 'acme-shop' });
  await record(entry('stopped-meanwhile-1'));
  await send({ type: 'stop' });
  server.stalls = false;
  answer();
  // No alarm goes off here: the drain has to come round to it by itself.
  const done = await drained(second.captureId, 2_000).then(
    () => true,
    (err) => err,
  );
  await drained(first.captureId);

  check('a capture stopped while the drain is busy with another is drained next, not at the next alarm', () => {
    assert.equal(done, true);
    assert.deepEqual(chunks(second.captureId).flatMap((c) => c.entries).map((e) => e.request.url.split('/').pop()), ['stopped-meanwhile-1']);
  });
}

{
  // A Start shows its new capture while the drain is mirroring the last
  // one's failed attempt into the state: the drain has checked which capture
  // the state shows, and is counting what it has queued.
  const first = await send({ type: 'start', label: 'mirrored', project: 'acme-shop' });
  await record(entry('mirrored-1'));
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === first.captureId;
  await send({ type: 'stop' });
  await until(() => server.unanswered.size > 0, "the first capture's chunk at the server");
  const counting = idb.hold((name, method) => name === 'entries' && method === 'index.count');
  server.stalls = false;
  server.up = false;
  answer();
  await counting.reached;
  server.up = true;
  const second = await send({ type: 'start', label: 'not-mirrored', project: 'blog' });
  counting.release();
  await drained(first.captureId);
  const shownMeanwhile = await send({ type: 'status' });
  await send({ type: 'discard', captureId: first.captureId });
  await stopAndDrain();

  check("a stopped capture's upload does not write its counters or error into the next capture's state", () => {
    assert.equal(second.captureId, shownMeanwhile.captureId);
    assert.equal(shownMeanwhile.lastError, null);
    assert.equal(shownMeanwhile.retryAt, null);
    assert.equal(shownMeanwhile.seq, 0);
  });
  check('while the stopped capture keeps its own, for the popup to list', () => {
    const item = shownMeanwhile.waiting.find((w) => w.captureId === first.captureId);
    assert.match(item?.lastError || '', /^ingest 503/);
    assert.ok(item.retryAt > Date.now());
  });
}

{
  // The drain's first attempt fails and lets the worker go. The retry, from
  // the alarm alone, has to open the keepalive again for its upload.
  const capture = await send({ type: 'start', label: 'retried', project: 'acme-shop' });
  await record(entry('retried-1'));
  server.up = false;
  await stopAndDrain();
  await until(() => !keepalive.open, 'the keepalive closed after the failed attempt').catch(() => {});
  const closedAfterFailure = !keepalive.open;
  const opened = keepalive.opened;
  server.up = true;
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === capture.captureId;
  await store.updateCapture(capture.captureId, { retryAt: Date.now() - 1 });
  alarmFires();
  await until(() => server.unanswered.size > 0, 'the retried chunk at the server');
  const duringRetry = { open: keepalive.open, opened: keepalive.opened - opened };
  server.stalls = false;
  answer();
  // Not drained(): the record's retryAt, set in the past above, says done.
  await until(() => server.posts.some((p) => p.op === 'finish' && p.captureId === capture.captureId), 'the finish');
  await until(() => !keepalive.open, 'the keepalive closed after the retry').catch(() => {});

  check("an alarm's retry of a stopped capture uploads under a keepalive it opens again", () => {
    assert.ok(closedAfterFailure, 'the keepalive stayed open after the failed attempt');
    assert.ok(duringRetry.open, 'no keepalive while the retried chunk waits');
    assert.equal(duringRetry.opened, 1);
  });
  check('and closes it once the capture is finished', () => {
    assert.equal(server.posts.filter((p) => p.op === 'finish' && p.captureId === capture.captureId).length, 1);
    assert.equal(keepalive.open, false);
  });
}

{
  // A capture with nothing to upload, recorded with uploads off, is stopped
  // while an earlier capture's drain waits for the server.
  const first = await send({ type: 'start', label: 'still-draining', project: 'acme-shop' });
  await record(entry('still-draining-1'));
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === first.captureId;
  await send({ type: 'stop' });
  await until(() => server.unanswered.size > 0, "the first capture's chunk at the server");
  storage.uploadEnabled = false;
  await send({ type: 'start', label: 'kept-here', project: 'acme-shop' });
  await record(entry('kept-here-1'));
  const second = await send({ type: 'stop' });
  const openAfterStop = keepalive.open;
  storage.uploadEnabled = true;
  server.stalls = false;
  answer();
  await drained(first.captureId);
  await until(() => !keepalive.open, 'the keepalive closed').catch(() => {});

  check("Stop of a capture with nothing to upload leaves the keepalive to an earlier capture's drain", () => {
    assert.equal(second.draining, false);
    assert.ok(openAfterStop, 'the keepalive was closed under the drain');
  });
  check('which lets it go once it is done', () => assert.equal(keepalive.open, false));
}

{
  // A drain run ends just as a Start begins: the run asks whether the
  // keepalive is open, to close it, and the Start finds it open meanwhile.
  const first = await send({ type: 'start', label: 'ending', project: 'acme-shop' });
  await record(entry('ending-1'));
  server.stalls = (init) => bodyOf(init)?.op === 'chunk' && bodyOf(init).captureId === first.captureId;
  await send({ type: 'stop' });
  await until(() => server.unanswered.size > 0, 'the chunk at the server');
  const asked = holdKeepaliveCheck();
  server.stalls = false;
  answer();
  await asked.reached;
  const starting = send({ type: 'start', label: 'beginning', project: 'blog' });
  await until(
    () => storage.recorderState?.recording === true && storage.recorderState.captureId !== first.captureId,
    'the new capture under way',
  );
  asked.release();
  const second = await starting;
  await new Promise((resolve) => setTimeout(resolve, 20));
  const openWhileRecording = keepalive.open;
  await stopAndDrain();

  check('a drain run ending as a Start begins leaves the keepalive open for the new capture', () => {
    assert.equal(second.recording, true);
    assert.ok(openWhileRecording, 'the new capture records with no keepalive');
  });
}

{
  // The worker is stopped while the drain waits for the server. The offscreen
  // document, still open, starts a new one.
  const capture = await send({ type: 'start', label: 'drain-restart', project: 'acme-shop' });
  for (const n of [1, 2, 3]) await record(entry(`drain-restart-${n}`));
  let stalled = false;
  server.stalls = (init) => {
    const body = bodyOf(init);
    if (stalled || body?.op !== 'chunk' || body.captureId !== capture.captureId) return false;
    return (stalled = true);
  };
  await send({ type: 'stop' });
  await until(() => server.unanswered.size > 0, 'the chunk at the server');
  // That request dies with the old worker: it is never answered.
  server.unanswered.clear();
  server.stalls = false;
  const calls = attached.length;
  await import('../background.js?drain-restart');
  const after = await drained(capture.captureId);
  await until(() => !keepalive.open && !scheduled.has('har-flush'), 'the worker let go').catch(() => {});

  check('a worker restarted during the drain goes on with it, and finishes the capture', () => {
    assert.deepEqual(chunks(capture.captureId).map((c) => [c.seq, c.entries.length]), [[1, 3]]);
    assert.equal(server.posts.filter((p) => p.op === 'finish' && p.captureId === capture.captureId).length, 1);
    assert.equal(after.pending, 0);
    assert.deepEqual(after.waiting, []);
  });
  check('without attaching any tab again', () => {
    assert.deepEqual(attached.slice(calls), []);
    assert.equal(held.size, 0);
  });
  check('and then lets the worker go', () => {
    assert.equal(keepalive.open, false);
    assert.equal(scheduled.has('har-flush'), false);
  });
}

{
  // The worker is stopped during Stop's first phase, while it waits for a
  // body that never comes.
  const capture = await send({ type: 'start', label: 'stop-interrupted', project: 'acme-shop' });
  for (const n of [1, 2]) await record(entry(`stop-interrupted-${n}`));
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'si1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'XHR',
    request: { url: 'https://api.example.com/v1/slow', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', {
    requestId: 'si1',
    type: 'XHR',
    response: { status: 200, mimeType: 'application/json', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'si1', timestamp: 1000.1 });
  await until(() => [...waiting].some((call) => call.tabId === 7), 'the body read');
  send({ type: 'stop' });
  await until(() => storage.recorderState?.stopping === true, 'Stop under way');
  // The old worker goes, and with it its wait for that body: it never ends.
  const unanswered = [...waiting].filter((call) => call.tabId === 7);
  for (const call of unanswered) waiting.delete(call);
  const oldWorker = listeners.message;
  const calls = attached.length;
  await import('../background.js?stop-interrupted');
  await until(() => storage.recorderState?.recording === false, 'the Stop finished by the new worker');
  const after = await drained(capture.captureId);
  const attachedByNew = attached.slice(calls);

  check("a worker restarted during Stop's first phase finishes the Stop instead of recording again", () => {
    assert.deepEqual(attachedByNew, []);
    assert.equal(after.recording, false);
    assert.equal(after.stopping, false);
    assert.equal(held.size, 0);
  });
  check('and uploads what was recorded, and finishes the capture', () => {
    assert.deepEqual(chunks(capture.captureId).flatMap((c) => c.entries).map((e) => e.request.url.split('/').pop()), [
      'stop-interrupted-1',
      'stop-interrupted-2',
    ]);
    assert.equal(server.posts.filter((p) => p.op === 'finish' && p.captureId === capture.captureId).length, 1);
  });
  await endReplacedWorker(oldWorker, unanswered);
}

{
  // The same with uploads off: the capture is kept here for Save .har, and
  // there is nothing to drain.
  storage.uploadEnabled = false;
  await send({ type: 'start', label: 'stop-interrupted-local', project: 'acme-shop' });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'sil1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'XHR',
    request: { url: 'https://api.example.com/v1/slow-local', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', {
    requestId: 'sil1',
    type: 'XHR',
    response: { status: 200, mimeType: 'application/json', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'sil1', timestamp: 1000.1 });
  await until(() => [...waiting].some((call) => call.tabId === 7), 'the body read');
  send({ type: 'stop' });
  await until(() => storage.recorderState?.stopping === true, 'Stop under way');
  const unanswered = [...waiting].filter((call) => call.tabId === 7);
  for (const call of unanswered) waiting.delete(call);
  const oldWorker = listeners.message;
  const openBefore = keepalive.open;
  await import('../background.js?stop-interrupted-local');
  await until(() => storage.recorderState?.recording === false, 'the Stop finished by the new worker');
  await until(() => !keepalive.open, 'the keepalive closed').catch(() => {});
  storage.uploadEnabled = true;

  check('a worker that finishes such a Stop with nothing to upload lets go of the keepalive it inherited', () => {
    assert.ok(openBefore, 'no keepalive while recording');
    assert.equal(keepalive.open, false);
  });
  await endReplacedWorker(oldWorker, unanswered);
}

// --- requests of an out-of-process frame ------------------------------------
{
  // The worker sets up each auto-attached session and hands the attach on to
  // the capture, which then knows what made the requests on that session.
  const capture = await send({ type: 'start', label: 'frames', project: 'acme-shop' });
  listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', {
    sessionId: 'S-pay',
    targetInfo: { targetId: 'T-pay', type: 'iframe', url: 'https://pay.example.com/checkout' },
    waitingForDebugger: false,
  });
  const PAY = { tabId: 7, sessionId: 'S-pay' };
  bodies.pay1 = '{"intent":1}';
  listeners.debuggerEvent(PAY, 'Network.requestWillBeSent', {
    requestId: 'pay1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'Fetch',
    request: { url: 'https://pay.example.com/api/intent', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent(PAY, 'Network.responseReceived', {
    requestId: 'pay1',
    type: 'Fetch',
    response: { status: 200, mimeType: 'application/json', headers: {} },
  });
  listeners.debuggerEvent(PAY, 'Network.loadingFinished', { requestId: 'pay1', timestamp: 1000.1 });
  await stopAndDrain();
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);

  check("a frame's requests are uploaded with the frame they came from", () =>
    assert.deepEqual(
      sent.map((e) => [e.request.url, e._target]),
      [['https://pay.example.com/api/intent', { type: 'iframe', url: 'https://pay.example.com/checkout' }]],
    ));
}

// --- a tab that starts loading while Stop is uploading -----------------------
{
  await send({ type: 'start', label: 'reload', project: 'acme-shop' });
  // Stop has detached by the time it sends finish, and the final upload before
  // it can take a while.
  server.onFinish = () => listeners.tabUpdated(9, { status: 'loading' }, structuredClone(tabs[1]));
  await stopAndDrain();
  server.onFinish = null;
  await new Promise((resolve) => setTimeout(resolve, 10));

  check('a tab event during Stop does not attach the debugger again', () => assert.equal(held.size, 0));
}

// --- sessions Stop must detach although this worker never tracked them ------
{
  await send({ type: 'start', label: 'kept-session', project: 'acme-shop' });
  // A session Chrome kept for this extension from a worker that was stopped,
  // on a tab this worker has not reached.
  tabs.push({ id: 21, url: 'https://example.com/kept' });
  held.add(21);
  await stopAndDrain();
  tabs.pop();

  check('Stop detaches a session this worker had not taken over', () => assert.equal(held.has(21), false));
}

{
  await send({ type: 'start', label: 'late-attach', project: 'acme-shop' });
  // A tab opened just before Stop, whose attach Chrome carries out after
  // Stop has detached everything.
  tabs.push({ id: 23, url: 'https://example.com/late' });
  slowAttach.add(23);
  listeners.tabCreated({ id: 23, pendingUrl: 'https://example.com/late' });
  const stopped = await stopAndDrain();
  await new Promise((resolve) => setTimeout(resolve, 20));
  tabs.pop();

  check('a tab whose attach goes through after Stop detached everything is detached too', () =>
    assert.equal(held.has(23), false));
  check('and not reported as refused', () => assert.deepEqual(stopped.attachErrors, []));
}

{
  await send({ type: 'start', label: 'enabling', project: 'acme-shop' });
  // A tab opened just before Stop, still enabling the Network domain when
  // Stop detaches it.
  tabs.push({ id: 25, url: 'https://example.com/enabling' });
  slowEnable.add(25);
  listeners.tabCreated({ id: 25, pendingUrl: 'https://example.com/enabling' });
  await until(() => [...waiting].some((call) => call.tabId === 25), 'Network.enable on the new tab');
  const stopped = await stopAndDrain();
  await new Promise((resolve) => setTimeout(resolve, 20));
  tabs.pop();

  check("a command Stop's own detach cut short is not reported as an attach failure", () => {
    assert.deepEqual(stopped.attachErrors, []);
    assert.deepEqual(storage.recorderState.attachErrors, []);
  });
  check('and the tab is left detached', () => assert.equal(held.has(25), false));
}

// --- tabs opened while recording --------------------------------------------
{
  await send({ type: 'start', label: 'blank-tab', project: 'acme-shop' });
  const calls = attached.length;
  // A tab created at about:blank and navigated afterwards, as automation
  // tools open a new page: attached now, it records its first load.
  tabs.push({ id: 29, url: '' });
  listeners.tabCreated({ id: 29, url: '', pendingUrl: 'about:blank' });
  // A new tab page, which Chrome does not let an extension debug.
  listeners.tabCreated({ id: 31, url: '', pendingUrl: 'chrome://newtab/' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const blank = held.has(29);
  const stopped = await stopAndDrain();
  tabs.pop();

  check('a tab opened at about:blank is attached before it navigates', () => assert.ok(blank));
  check('a chrome:// tab is still not tried', () => {
    assert.ok(!attached.slice(calls).includes(31));
    assert.deepEqual(stopped.attachErrors, []);
  });
}

// --- a tab Chrome detaches mid-capture --------------------------------------
{
  await send({ type: 'start', label: 'other-extension-frame', project: 'acme-shop' });
  // The page gains another extension's frame. Chrome detaches the recorder,
  // and once that frame has loaded, refuses to attach again.
  const calls = attached.length;
  held.delete(9);
  forbidden.add(9);
  await listeners.debuggerDetach({ tabId: 9 }, 'target_closed');
  listeners.tabUpdated(9, { status: 'loading' }, structuredClone(tabs[1]));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const atOnce = attached.slice(calls).filter((id) => id === 9).length;
  await until(() => attached.slice(calls).includes(9), 'the attach again', 2000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  forbidden.delete(9);
  const stopped = await stopAndDrain();

  check('a tab Chrome detached is not attached again while what caused it is still loading', () =>
    assert.equal(atOnce, 0));
  check('but a moment later, and Chrome\'s refusal then is reported', () =>
    assert.deepEqual(stopped.attachErrors.map((e) => [e.tabId, e.message]), [[9, 'Cannot attach to this target.']]));
}

{
  // A session Chrome will not let go of, as one on a page that has gained
  // another extension's frame.
  tabs[1].url = 'https://example.com/other';
  await send({ type: 'start', label: 'stuck-session', project: 'acme-shop' });
  failDetach.set(9, 'Cannot access a chrome-extension:// URL of different extension');
  const stopped = await stopAndDrain();
  failDetach.delete(9);
  held.delete(9);
  tabs[1].url = 'about:blank';

  check('Stop says when a tab could not be detached, with Chrome\'s reason', () => {
    assert.match(stopped.detachError || '', /1 tab could not be detached/);
    assert.match(stopped.detachError, /https:\/\/example\.com\/other: Cannot access a chrome-extension:\/\/ URL of different extension/);
  });
}

{
  await send({ type: 'start', label: 'chrome-page', project: 'acme-shop' });
  // A recorded tab navigates to chrome://version. Chrome detaches the
  // recorder while the tab still reports its old URL, with the new one
  // pending, and refuses any attach there.
  const calls = attached.length;
  Object.assign(tabs[1], { pendingUrl: 'chrome://version/' });
  forbidden.add(9);
  held.delete(9);
  listeners.debuggerDetach({ tabId: 9 }, 'target_closed');
  await new Promise((resolve) => setTimeout(resolve, 700));
  const onChromePage = await send({ type: 'status' });
  const tried = attached.slice(calls).includes(9);
  // And comes back.
  delete tabs[1].pendingUrl;
  forbidden.delete(9);
  listeners.tabUpdated(9, { status: 'loading' }, structuredClone(tabs[1]));
  await until(() => held.has(9), 'the attach on the way back');
  const stopped = await stopAndDrain();

  check('a recorded tab navigating to a chrome:// page is not tried there, or reported', () => {
    assert.equal(tried, false);
    assert.deepEqual(onChromePage.attachErrors, []);
  });
  check('and is recorded again when it comes back', () => assert.deepEqual(stopped.attachErrors, []));
}

{
  // As above, with Tabs set to the active tab.
  storage.scope = 'active-tab';
  await send({ type: 'start', label: 'chrome-page-active-tab', project: 'acme-shop' });
  Object.assign(tabs[0], { pendingUrl: 'chrome://settings/' });
  forbidden.add(7);
  held.delete(7);
  listeners.debuggerDetach({ tabId: 7 }, 'target_closed');
  await new Promise((resolve) => setTimeout(resolve, 700));
  delete tabs[0].pendingUrl;
  forbidden.delete(7);
  listeners.tabUpdated(7, { status: 'loading' }, structuredClone(tabs[0]));
  const back = await until(() => held.has(7), 'the attach on the way back', 1_000).then(() => true, () => false);
  const stopped = await stopAndDrain();
  storage.scope = 'all-tabs';

  check('with Tabs set to the active tab, that tab is recorded again when it comes back from a chrome:// page', () => {
    assert.ok(back, 'not attached again');
    assert.deepEqual(stopped.attachErrors, []);
  });
}

{
  // The recorded tab gains another extension's frame, with Tabs set to the
  // active tab, and then goes to a page without it.
  storage.scope = 'active-tab';
  await send({ type: 'start', label: 'frame-active-tab', project: 'acme-shop' });
  const calls = attached.length;
  held.delete(7);
  forbidden.add(7);
  listeners.debuggerDetach({ tabId: 7 }, 'target_closed');
  await until(() => attached.slice(calls).includes(7), 'the attach again', 2_000);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const listed = await send({ type: 'status' });
  forbidden.delete(7);
  listeners.tabUpdated(7, { status: 'loading' }, structuredClone(tabs[0]));
  const back = await until(() => held.has(7), 'the attach on the next page', 1_000).then(() => true, () => false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopped = await stopAndDrain();
  storage.scope = 'all-tabs';

  check("with Tabs set to the active tab, that tab is listed when Chrome detaches it for another extension's frame", () =>
    assert.deepEqual(listed.attachErrors.map((e) => e.tabId), [7]));
  check('and recorded again once it goes to a page without the frame', () => {
    assert.ok(back, 'not attached again');
    assert.deepEqual(stopped.attachErrors, []);
  });
}

{
  await send({ type: 'start', label: 'refused-then-attached', project: 'acme-shop' });
  // Refused once, on a page Chrome would not let it debug, then attached on
  // the next page.
  forbidden.add(13);
  tabs.push({ id: 13, url: 'https://example.com/locked' });
  listeners.tabCreated({ id: 13, pendingUrl: 'https://example.com/locked' });
  await until(() => attached.includes(13), 'the refused attach');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const refused = await send({ type: 'status' });
  forbidden.delete(13);
  listeners.tabUpdated(13, { status: 'loading' }, { id: 13, url: 'https://example.com/open' });
  await until(() => held.has(13), 'the attach on the next page');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopped = await stopAndDrain();
  tabs.pop();

  check('a refused tab is listed', () => assert.deepEqual(refused.attachErrors.map((e) => e.tabId), [13]));
  check('until it is attached on a later page', () => assert.deepEqual(stopped.attachErrors, []));
}

// --- netcapture's own server ------------------------------------------------
//
// Nothing on the server's origin is recorded: its web UI sends the secret
// with every request. A tab showing it is treated as one Chrome would not let
// the extension debug, and the extension lets go of a tab that goes there.
{
  const SERVER_PAGE = 'https://netcapture.example.test/captures';
  const OTHER = structuredClone(tabs[1]);
  tabs.push({ id: 41, url: SERVER_PAGE });
  const calls = attached.length;
  const sentBefore = commands.length;
  const capture = await send({ type: 'start', label: 'own-server', project: 'acme-shop' });
  const atStart = attached.slice(calls);

  // A tab opened at the server.
  tabs.push({ id: 43, url: '', pendingUrl: SERVER_PAGE });
  listeners.tabCreated({ id: 43, url: '', pendingUrl: SERVER_PAGE });
  // In a recorded page: a request to the server, one to its own site, a
  // worker of the server, and an out-of-process frame of another site.
  bodies.own1 = '{"projects":[]}';
  bodies.own2 = '{"ok":true}';
  const request = (id, url) => {
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url, method: 'GET', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', {
      requestId: id,
      type: 'Fetch',
      response: { status: 200, mimeType: 'application/json', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1 });
  };
  request('own1', 'https://netcapture.example.test/api/captures?view=projects');
  request('own2', 'https://example.com/api/cart');
  listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', {
    sessionId: 'S-own',
    targetInfo: { type: 'worker', url: 'https://netcapture.example.test/worker.js' },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', {
    sessionId: 'S-other',
    targetInfo: { type: 'iframe', url: 'https://widgets.example.com/' },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const childCommands = commands.slice(sentBefore).filter((c) => c.target.tabId === 7);

  // A recorded tab goes to the server, and comes back.
  Object.assign(tabs[1], { url: SERVER_PAGE });
  listeners.tabUpdated(9, { status: 'loading', url: SERVER_PAGE }, structuredClone(tabs[1]));
  const letGo = await until(() => !held.has(9), 'the tab at the server let go', 1_000).then(() => true, () => false);
  const statusThere = await send({ type: 'status' });
  Object.assign(tabs[1], OTHER);
  listeners.tabUpdated(9, { status: 'loading', url: OTHER.url }, structuredClone(tabs[1]));
  const back = await until(() => held.has(9), 'the tab attached again', 1_000).then(() => true, () => false);

  // The active tab commits the server's page before any tab event says so.
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', url: `${SERVER_PAGE}?project=acme-shop` } });
  const letGoOnCommit = await until(() => !held.has(7), 'the tab let go on its commit', 1_000).then(() => true, () => false);

  const stopped = await stopAndDrain();
  tabs.splice(tabs.findIndex((t) => t.id === 41), 1);
  tabs.splice(tabs.findIndex((t) => t.id === 43), 1);
  const urls = chunks(capture.captureId).flatMap((c) => c.entries).map((e) => e.request.url);

  check("a tab showing the server's origin is not attached at Start", () => {
    assert.ok(!atStart.includes(41), `attached ${atStart}`);
    assert.ok(atStart.includes(7) && atStart.includes(9), `attached ${atStart}`);
  });
  check("nor is a tab opened at the server's origin", () => assert.ok(!attached.slice(calls).includes(43)));
  check('and neither is reported as refused', () => {
    assert.deepEqual(statusThere.attachErrors, []);
    assert.deepEqual(stopped.attachErrors, []);
  });
  check("a worker of the server's origin is detached, and nothing is enabled on it", () => {
    const own = childCommands.filter((c) => c.target.sessionId === 'S-own' || c.params?.sessionId === 'S-own');
    assert.deepEqual(own.map((c) => [c.target.sessionId ?? null, c.method, c.params?.sessionId]), [
      [null, 'Target.detachFromTarget', 'S-own'],
    ]);
  });
  check('a frame of another site is set up as before', () =>
    assert.ok(childCommands.some((c) => c.target.sessionId === 'S-other' && c.method === 'Network.enable')));
  check("a recorded tab that goes to the server's origin is let go", () => assert.ok(letGo));
  check('and recorded again once it leaves', () => assert.ok(back));
  check("a recorded tab that commits the server's page is let go, before any tab event", () => assert.ok(letGoOnCommit));
  check("a request to the server's origin is not uploaded, one to another site is", () =>
    assert.deepEqual(urls, ['https://example.com/api/cart']));
}

{
  // With Tabs set to the active tab, and that tab showing the server.
  storage.scope = 'active-tab';
  const ACTIVE = structuredClone(tabs[0]);
  Object.assign(tabs[0], { url: 'https://netcapture.example.test/captures' });
  const calls = attached.length;
  const started = await send({ type: 'start', label: 'own-server-active-tab', project: 'acme-shop' });
  const atStart = attached.slice(calls);
  Object.assign(tabs[0], ACTIVE);
  listeners.tabUpdated(7, { status: 'loading', url: ACTIVE.url }, structuredClone(tabs[0]));
  const later = await until(() => held.has(7), 'the active tab attached on its next page', 1_000).then(() => true, () => false);
  const stopped = await stopAndDrain();
  storage.scope = 'all-tabs';

  check("with Tabs set to the active tab, that tab is not attached while it shows the server's origin", () => {
    assert.deepEqual(atStart, []);
    assert.equal(started.activeTabId, 7);
    assert.deepEqual(stopped.attachErrors, []);
  });
  check('and is recorded once it goes elsewhere', () => assert.ok(later));
}

// The origin the server serves its snapshot viewer from, when its handshake
// names one, is held to everything above: it shows what earlier captures
// recorded, and a capture of it would be a copy of them (design 4.2).
{
  const VIEW = 'https://view.example.test';
  const VIEW_PAGE = `${VIEW}/view/token/s/abc`;
  const OTHER = structuredClone(tabs[1]);
  server.viewOrigin = VIEW;
  // Known from the handshake the popup asked for as it opened, once what
  // the last one said has gone stale.
  delete storage.serverFeatures;
  await send({ type: 'projects' });
  const remembered = structuredClone(storage.serverFeatures);
  tabs.push({ id: 41, url: VIEW_PAGE });
  const calls = attached.length;
  const sentBefore = commands.length;
  const capture = await send({ type: 'start', label: 'view-origin', project: 'acme-shop' });
  const atStart = attached.slice(calls);
  tabs.push({ id: 43, url: '', pendingUrl: VIEW_PAGE });
  listeners.tabCreated({ id: 43, url: '', pendingUrl: VIEW_PAGE });
  bodies.view1 = '<p>a snapshot</p>';
  bodies.view2 = '{"ok":true}';
  const request = (id, url) => {
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url, method: 'GET', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1 });
  };
  request('view1', VIEW_PAGE);
  request('view2', 'https://example.com/api/cart');
  listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'S-view', targetInfo: { type: 'iframe', url: VIEW_PAGE } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const childCommands = commands.slice(sentBefore).filter((c) => c.target.tabId === 7);

  // A recorded tab goes there, and comes back.
  Object.assign(tabs[1], { url: VIEW_PAGE });
  listeners.tabUpdated(9, { status: 'loading', url: VIEW_PAGE }, structuredClone(tabs[1]));
  const letGo = await until(() => !held.has(9), 'the tab at the view origin let go', 1_000).then(() => true, () => false);
  Object.assign(tabs[1], OTHER);
  listeners.tabUpdated(9, { status: 'loading', url: OTHER.url }, structuredClone(tabs[1]));
  const back = await until(() => held.has(9), 'the tab attached again', 1_000).then(() => true, () => false);

  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', url: VIEW_PAGE } });
  const letGoOnCommit = await until(() => !held.has(7), 'the tab let go on its commit', 1_000).then(() => true, () => false);
  const stopped = await stopAndDrain();
  tabs.splice(tabs.findIndex((t) => t.id === 41), 1);
  tabs.splice(tabs.findIndex((t) => t.id === 43), 1);
  const urls = chunks(capture.captureId).flatMap((c) => c.entries).map((e) => e.request.url);

  check('a handshake that names a view origin is kept with what the server offers, for the next Start', () => assert.equal(remembered?.viewOrigin, VIEW));
  check('a tab showing the view origin is not attached at Start, nor one opened there, and neither is reported as refused', () => {
    assert.ok(!attached.slice(calls).includes(41) && !attached.slice(calls).includes(43), `attached ${attached.slice(calls)}`);
    assert.ok(atStart.includes(7) && atStart.includes(9), `attached ${atStart}`);
    assert.deepEqual(stopped.attachErrors, []);
  });
  check('a frame of the view origin is detached, and nothing is enabled on it', () => {
    const own = childCommands.filter((c) => c.target.sessionId === 'S-view' || c.params?.sessionId === 'S-view');
    assert.deepEqual(own.map((c) => [c.target.sessionId ?? null, c.method, c.params?.sessionId]), [[null, 'Target.detachFromTarget', 'S-view']]);
  });
  check('a recorded tab that goes there is let go, recorded again once it leaves, and one that commits a page there is let go before any tab event', () => assert.ok(letGo && back && letGoOnCommit));
  check('a request to the view origin is not uploaded, one to another site is', () => assert.deepEqual(urls, ['https://example.com/api/cart']));

  // Named by the handshake a capture's Start makes, for the first time: a tab
  // that shows it, attached before the answer came, is let go when it comes.
  const VIEW2 = 'https://view2.example.test';
  server.viewOrigin = VIEW2;
  Object.assign(tabs[1], { url: `${VIEW2}/view/token/s/abc` });
  const held2 = server.delay;
  server.delay = 40;
  const late = await send({ type: 'start', label: 'view-origin-late', project: 'acme-shop' });
  const lateHeld = held.has(9);
  const lateGone = await until(() => !held.has(9), 'the tab at the new view origin let go', 1_000).then(() => true, () => false);
  server.delay = held2;
  await stopAndDrain();
  Object.assign(tabs[1], OTHER);
  check('a view origin the Start did not know is held to the same once a handshake names it, and what shows it let go', () => {
    assert.ok(late.captureId);
    assert.ok(lateGone, `attached at once: ${lateHeld}`);
    assert.equal(storage.serverFeatures.viewOrigin, VIEW2);
  });

  // A server that names none any more is forgotten by the next handshake's record.
  server.viewOrigin = null;
  await send({ type: 'start', label: 'view-origin-gone', project: 'acme-shop' });
  await stopAndDrain();
  check('and a handshake that names none clears what was kept', () => assert.equal(storage.serverFeatures.viewOrigin, null));
}

// A Start the server has not said where it shows snapshots to, by a message,
// with no popup that asked: a tab showing the view origin, with a token in
// its URL, is not attached, as the answer is waited for.
{
  const VIEW = 'https://view.example.test';
  const VIEW_PAGE = `${VIEW}/view/live-token/s/abc`;
  server.viewOrigin = VIEW;
  server.delay = 150;
  for (const [name, features] of [
    ['no word from this server', null],
    ['an old word from it', { serverBase: storage.serverBase, features: [], maxChunkBytes: null, viewOrigin: null, at: Date.now() - 11 * 60_000 }],
    ["only another server's word", { serverBase: 'https://other.example.test', features: [], maxChunkBytes: null, viewOrigin: null, at: Date.now() }],
  ]) {
    if (features) storage.serverFeatures = features;
    else delete storage.serverFeatures;
    tabs.push({ id: 41, url: VIEW_PAGE });
    const calls = attached.length;
    const capture = await send({ type: 'start', label: 'held', project: 'acme-shop' });
    const atStart = attached.slice(calls);
    await stopAndDrain();
    tabs.splice(tabs.findIndex((t) => t.id === 41), 1);
    const sent = JSON.stringify(chunks(capture.captureId));
    check(`with ${name}, a new capture waits for the server's answer, and a tab on the view origin is never attached`, () => {
      assert.ok(!atStart.includes(41), JSON.stringify(atStart));
      assert.ok(atStart.includes(7), JSON.stringify(atStart));
      assert.ok(!sent.includes('live-token'));
    });
  }
  server.delay = 0;
  // Bounded: a server that does not answer holds nothing up for long.
  delete storage.serverFeatures;
  const calls = attached.length;
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  const askedAt = Date.now();
  const silent = send({ type: 'start', label: 'silent', project: 'acme-shop' });
  await until(() => attached.slice(calls).includes(7), 'the tab attached in spite of the silence', 15_000);
  const waited = Date.now() - askedAt;
  server.stalls = false;
  answer();
  await silent;
  await stopAndDrain();
  check('a server that does not answer holds a Start for seconds, not for as long as it stays silent', () => assert.ok(waited >= 2_500, `${waited} ms`));
  // With a word from it that is current, nothing waits.
  storage.serverFeatures = { serverBase: storage.serverBase, features: [], maxChunkBytes: null, viewOrigin: null, at: Date.now() };
  const callsCurrent = attached.length;
  server.viewOrigin = null;
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  const current = send({ type: 'start', label: 'current', project: 'acme-shop' });
  await until(() => attached.slice(callsCurrent).includes(7), 'the tab attached without waiting', 1_500);
  server.stalls = false;
  answer();
  await current;
  await stopAndDrain();
  check('and with a current word from it, Start attaches as it always did, without waiting', () => assert.ok(attached.slice(callsCurrent).includes(7)));
}

// A view origin that only comes with a handshake after the tab was attached,
// as when an operator added it within the minutes a word from the server
// holds: what was recorded there goes, a request under way among it, and with
// it the token its URL holds.
{
  const VIEW = 'https://view.example.test';
  const VIEW_PAGE = `${VIEW}/view/live-token/s/abc`;
  storage.serverFeatures = { serverBase: storage.serverBase, features: ['policy', 'events'], maxChunkBytes: null, viewOrigin: null, at: Date.now() };
  server.features = ['policy', 'events'];
  server.viewOrigin = VIEW;
  server.delay = 0;
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  tabs.push({ id: 41, url: VIEW_PAGE, title: 'A snapshot' });
  const started = send({ type: 'start', label: 'late-origin', project: 'acme-shop' });
  await until(() => held.has(41), 'the tab attached before the answer');
  bodies.lateDone = '{"view":1}';
  bodies.lateKept = '{"ok":true}';
  const request = (id, tabId, url) => {
    listeners.debuggerEvent({ tabId }, 'Network.requestWillBeSent', { requestId: id, loaderId: 'L1', wallTime: 1_756_000_000, timestamp: 1000, type: 'Fetch', request: { url, method: 'GET', headers: {} } });
    listeners.debuggerEvent({ tabId }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
  };
  request('lateDone', 41, `${VIEW}/view/live-token/b/done`);
  listeners.debuggerEvent({ tabId: 41 }, 'Network.loadingFinished', { requestId: 'lateDone', timestamp: 1000.1 });
  const lateCapture = (await send({ type: 'status' })).captureId;
  const queuedBefore = Date.now() + 5_000;
  while (!(await store.counts(lateCapture)).entries && Date.now() < queuedBefore) await new Promise((resolve) => setTimeout(resolve, 1));
  const queuedThere = await store.counts(lateCapture);
  // Under way as the answer comes, and let go with the tab, a frame of it in a recorded page.
  request('lateFrame', 7, `${VIEW}/view/live-token/b/under-way`);
  server.stalls = false;
  answer();
  const capture = await started;
  await until(() => !held.has(41), 'the tab let go once the origin was learnt');
  bodies.lateFrame = '{"view":2}';
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'lateFrame', timestamp: 1000.2 });
  request('lateKept', 7, 'https://example.com/api/kept');
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'lateKept', timestamp: 1000.3 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const stopped = await stopAndDrain();
  tabs.splice(tabs.findIndex((t) => t.id === 41), 1);
  server.viewOrigin = null;
  server.features = null;
  const sent = chunks(capture.captureId);
  const urls = sent.flatMap((c) => c.entries).map((e) => e.request.url);
  const finish = server.posts.find((p) => p.op === 'finish' && p.captureId === capture.captureId);
  check('what was recorded on a view origin learnt late is taken back before anything is uploaded, entries, pages and all, its token with it', () => {
    assert.ok(urls.includes('https://example.com/api/kept'), JSON.stringify(urls));
    assert.ok(!urls.some((url) => url.startsWith(VIEW)), JSON.stringify(urls));
    assert.ok(!JSON.stringify(sent).includes('live-token') && !JSON.stringify(sent).includes('A snapshot'), JSON.stringify(sent).slice(0, 400));
    assert.equal(finish.entries, urls.length);
  });
  check('it had been queued, and the capture went on as it was, its tab let go', () => {
    assert.ok(queuedThere.entries > 0 && queuedThere.pages > 0, JSON.stringify(queuedThere));
    assert.deepEqual(stopped.attachErrors, []);
  });
}

// The same when the first answer comes with an upload's handshake, after the
// Start's found no server, and a write is under way, so that what is taken
// back waits behind it: the upload goes after it.
{
  const VIEW = 'https://view.example.test';
  storage.serverFeatures = { serverBase: storage.serverBase, features: ['policy', 'events'], maxChunkBytes: null, viewOrigin: null, at: Date.now() };
  server.features = ['policy', 'events'];
  server.viewOrigin = VIEW;
  server.delay = 0;
  server.stalls = false;
  const answering = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'GET') throw new TypeError('Failed to fetch');
    return answering(url, init);
  };
  tabs.push({ id: 42, url: `${VIEW}/view/held-token/s/abc`, title: 'A held snapshot' });
  const capture = await send({ type: 'start', label: 'late-origin-held', project: 'acme-shop' });
  await until(() => held.has(42), 'the tab attached with no answer yet');
  bodies.heldThere = '{"view":1}';
  bodies.heldWrite = '{"ok":true}';
  const finished = (id, tabId, url) => {
    listeners.debuggerEvent({ tabId }, 'Network.requestWillBeSent', { requestId: id, loaderId: 'L1', wallTime: 1_756_000_000, timestamp: 1000, type: 'Fetch', request: { url, method: 'GET', headers: {} } });
    listeners.debuggerEvent({ tabId }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
    listeners.debuggerEvent({ tabId }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1 });
  };
  finished('heldThere', 42, `${VIEW}/view/held-token/b/done`);
  const queuedBefore = Date.now() + 5_000;
  while (!(await store.counts(capture.captureId)).entries && Date.now() < queuedBefore) await new Promise((resolve) => setTimeout(resolve, 1));
  const writing = idb.hold((name, method) => name === 'entries' && method === 'add');
  finished('heldWrite', 7, 'https://example.com/api/held');
  await writing.reached;
  globalThis.fetch = answering;
  const pushed = alarmFires();
  await new Promise((resolve) => setTimeout(resolve, 20));
  writing.release();
  await pushed;
  await until(() => !held.has(42), 'the tab let go once the origin was learnt');
  await stopAndDrain();
  tabs.splice(tabs.findIndex((t) => t.id === 42), 1);
  server.viewOrigin = null;
  server.features = null;
  const sent = chunks(capture.captureId);
  const urls = sent.flatMap((c) => c.entries).map((e) => e.request.url);
  check('an upload whose handshake learns the view origin goes after what that takes back, and a write under way, its token not with it', () => {
    assert.ok(urls.includes('https://example.com/api/held'), JSON.stringify(urls));
    assert.ok(!urls.some((url) => url.startsWith(VIEW)), JSON.stringify(urls));
    assert.ok(!JSON.stringify(sent).includes('held-token') && !JSON.stringify(sent).includes('A held snapshot'), JSON.stringify(sent).slice(0, 400));
  });
}

// --- one tab attached by two tab events at once -----------------------------
{
  // A tab opened from a link: Chrome reports it created, then loading, before
  // the first attach has answered.
  await send({ type: 'start', label: 'new-tab', project: 'acme-shop' });
  const tab = { id: 11, url: 'https://example.com/new' };
  listeners.tabCreated({ id: 11, pendingUrl: tab.url });
  listeners.tabUpdated(11, { status: 'loading' }, tab);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopped = await stopAndDrain();

  check('a tab attached twice at once is not reported as refused', () =>
    assert.deepEqual(stopped.attachErrors, []));
  check('and Stop detaches it', () => assert.equal(held.size, 0));
}

{
  await send({ type: 'start', label: 'refused', project: 'acme-shop' });
  forbidden.add(13);
  listeners.tabCreated({ id: 13, url: 'https://example.com/locked' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  forbidden.delete(13);
  const stopped = await stopAndDrain();

  check('a tab Chrome refuses is reported with Chrome\'s reason', () =>
    assert.deepEqual(stopped.attachErrors, [
      { tabId: 13, url: 'https://example.com/locked', message: 'Cannot attach to this target.' },
    ]));
}

{
  // The attach goes through, then enabling the Network domain fails.
  failEnable.add(9);
  await send({ type: 'start', label: 'navigating', project: 'acme-shop' });
  const stopped = await stopAndDrain();

  check('a tab whose domains could not be enabled is reported', () =>
    assert.deepEqual(stopped.attachErrors.map((e) => [e.tabId, e.message]), [[9, 'Inspected target navigated or closed']]));
  check('and still detached at Stop, since the attach went through', () => assert.equal(held.size, 0));
}

// --- a capture resumed after the worker restarts ----------------------------
{
  const capture = await send({ type: 'start', label: 'numbered', project: 'acme-shop' });
  await record(entry('numbered-1'));
  await send({ type: 'flush' });
  // The worker stopped after chunk 1's entries were deleted, and its seq with
  // them, but before the state recorded it.
  await store.setMeta('state', { ...(await store.getMeta('state')), seq: 0 });
  const handshakes = server.handshakes;
  await import('../background.js?renumbered');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await record(entry('numbered-2'));
  await send({ type: 'flush' });
  await stopAndDrain();

  check('a restarted worker numbers the next chunk after the last one sent, not after its state', () =>
    assert.deepEqual(chunks(capture.captureId).map((c) => c.seq), [1, 2]));
}

{
  Object.assign(storage, { redactSecrets: true, scope: 'active-tab' });
  const capture = await send({ type: 'start', label: 'resumed', project: 'acme-shop' });
  // Settings saved mid-recording, and another tab brought to the front.
  Object.assign(storage, { redactSecrets: false, scope: 'all-tabs', project: 'blog' });
  tabs[0].active = false;
  tabs[1].active = true;
  attached.length = 0;

  // A new worker: background.js runs again from the top and resumes the
  // capture from what it finds in IndexedDB. It sends a handshake once it has
  // a capture to record into.
  const handshakes = server.handshakes;
  await import('../background.js?restarted');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'r1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    request: { url: 'https://example.com/account', method: 'GET', headers: { Cookie: 'session=abc123' } },
  });
  const stopped = await stopAndDrain();
  const sent = chunks(capture.captureId);

  check('a resumed capture keeps the settings it started with', () => {
    assert.equal(sent.length, 1);
    assert.equal(sent[0].project, 'acme-shop');
    const cookie = sent[0].entries[0].request.headers.find((h) => h.name === 'Cookie');
    assert.equal(cookie.value, '[redacted]');
  });
  check('and records only the tab that was active when it started', () => assert.deepEqual(attached, [7]));
  // Chrome kept the old worker's session on tab 7, so the new worker's attach
  // was refused as already attached.
  check('it takes over the tabs the old worker attached without reporting them', () =>
    assert.deepEqual(stopped.attachErrors, []));
  check('and Stop detaches them', () => assert.equal(held.size, 0));
}

{
  // The worker restarts while a recorded page has an out-of-process frame.
  // Chrome keeps the frame's session, which the old worker enabled the
  // network on and which goes on reporting requests, and does not report it
  // attached again to the new worker.
  const capture = await send({ type: 'start', label: 'child-restart', project: 'acme-shop' });
  sessions.set('7:S-card', { targetId: 'T-card', type: 'iframe', url: 'https://pay.example.com/card', attached: true });
  listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', {
    sessionId: 'S-card',
    targetInfo: structuredClone(sessions.get('7:S-card')),
    waitingForDebugger: false,
  });
  const handshakes = server.handshakes;
  const sentBefore = commands.length;
  await import('../background.js?child-restart');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  // A flush waits for the rest of it (see serially()).
  await send({ type: 'flush' });
  const CARD = { tabId: 7, sessionId: 'S-card' };
  bodies.card1 = '{"token":1}';
  listeners.debuggerEvent(CARD, 'Network.requestWillBeSent', {
    requestId: 'card1',
    wallTime: 1_756_000_000,
    timestamp: 1000,
    type: 'Fetch',
    request: { url: 'https://pay.example.com/api/token', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent(CARD, 'Network.responseReceived', {
    requestId: 'card1',
    type: 'Fetch',
    response: { status: 200, mimeType: 'application/json', headers: {} },
  });
  listeners.debuggerEvent(CARD, 'Network.loadingFinished', { requestId: 'card1', timestamp: 1000.1 });
  await stopAndDrain();
  sessions.delete('7:S-card');
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);
  const lookups = commands.slice(sentBefore).filter((c) => c.method === 'Target.getTargetInfo');

  check('after a worker restart, a frame attached before it still names itself on its requests', () =>
    assert.deepEqual(
      sent.map((e) => [e.request.url, e._target]),
      [['https://pay.example.com/api/token', { type: 'iframe', url: 'https://pay.example.com/card' }]],
    ));
  check('the new worker asks the frame\'s own session what it is, once', () =>
    assert.deepEqual(lookups.map((c) => [c.target.tabId, c.target.sessionId, c.params]), [[7, 'S-card', {}]]));
}

{
  await send({ type: 'start', label: 'refused-before-restart', project: 'acme-shop' });
  // A tab Chrome refuses, as for another extension's frame.
  const calls = attached.length;
  forbidden.add(13);
  tabs.push({ id: 13, url: 'https://example.com/locked' });
  listeners.tabCreated({ id: 13, pendingUrl: 'https://example.com/locked' });
  await until(() => attached.slice(calls).includes(13), 'the refused attach');
  // Long enough for the state to be written through, 400 ms after a change.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const before = await send({ type: 'status' });
  // The worker restarts, and the tab has lost what Chrome refused it for, so
  // the resumed capture records it.
  forbidden.delete(13);
  const resumed = await restartInto(before.captureId, 'refused-before-restart');
  // Another tab is refused after the restart.
  forbidden.add(15);
  tabs.push({ id: 15, url: 'https://example.com/framed' });
  listeners.tabCreated({ id: 15, pendingUrl: 'https://example.com/framed' });
  await until(() => attached.includes(15), 'the refused attach after the restart');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopped = await stopAndDrain();
  forbidden.delete(15);
  tabs.splice(-2);

  check('a tab refused before a worker restart is listed', () =>
    assert.deepEqual(before.attachErrors.map((e) => e.tabId), [13]));
  check('and drops off the list once the resumed capture records it', () =>
    assert.deepEqual(resumed.attachErrors, []));
  check('a tab refused after the restart is listed', () =>
    assert.deepEqual(stopped.attachErrors.map((e) => e.tabId), [15]));
}

// --- Stop reaching a worker that is still resuming the capture -------------
{
  await send({ type: 'start', label: 'interrupted', project: 'acme-shop' });
  // The worker is stopped mid-capture. Chrome keeps its debugger sessions,
  // and the offscreen document starts a new worker, which resumes the
  // capture. Stop reaches it at once, before the resume has got anywhere.
  await import('../background.js?stop-at-once');
  const stopped = await stopAndDrain();
  await new Promise((resolve) => setTimeout(resolve, 20));

  check('Stop reaching a worker that is resuming the capture is honoured', () => {
    assert.equal(stopped.recording, false);
    assert.equal(storage.recorderState.recording, false);
  });
  check('and leaves no tab attached and no flush alarm', () => {
    assert.equal(held.size, 0);
    assert.equal(scheduled.has('har-flush'), false);
  });
}

{
  await send({ type: 'start', label: 'interrupted-later', project: 'acme-shop' });
  // As above, but Stop arrives while the resume is taking over the tabs.
  const calls = attached.length;
  await import('../background.js?stop-while-attaching');
  await until(() => attached.length > calls, 'the resume attaching the first tab');
  const stopped = await stopAndDrain();
  await new Promise((resolve) => setTimeout(resolve, 20));

  check('Stop arriving while the resume attaches the tabs is honoured', () => assert.equal(stopped.recording, false));
  check('and the resume does not set the flush alarm again after Stop cleared it', () =>
    assert.equal(scheduled.has('har-flush'), false));
  check('and no tab stays attached', () => assert.equal(held.size, 0));
}

// --- a server that accepts requests and does not answer them ---------------

{
  // Shortened from seconds, so that giving up takes a moment here.
  Object.assign(upload.TIMEOUTS ?? {}, { get: 50, post: 100 });
  // Everything but the handshake, without which nothing is sent.
  server.stalls = (init, url) => (init.method || 'GET') !== 'GET' || !url.endsWith('/api/ingest');
  const starting = send({ type: 'start', label: 'unanswered', project: 'acme-shop' });
  const started = await within(starting, 2_000);
  const listing = send({ type: 'projects' });
  const listed = await within(listing, 2_000);
  for (const n of [1, 2, 3]) await record(entry(`unanswered-${n}`));
  const pushing = send({ type: 'flush' });
  const pushed = await within(pushing, 2_000);
  const queued = (await queuedFor());
  // Answers at last, so that whatever still waits for it goes on.
  server.stalls = false;
  answer();
  const { captureId } = await starting;
  await Promise.all([listing, pushing]);
  const again = await send({ type: 'flush' });
  await stopAndDrain();
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);

  check('Start goes ahead when the server does not answer its start', () => {
    assert.ok(started.settled, 'Start had not returned');
    assert.equal(started.value.recording, true);
    assert.equal(started.value.lastError, 'start: no answer within 1 s: the server is not answering, or the connection is slow');
  });
  check('the project list does not wait for it either', () => assert.ok(listed.settled, 'no project list'));
  check('an upload the server does not answer is given up, deleting nothing', () => {
    assert.ok(pushed.settled, 'Push now had not returned');
    assert.match(pushed.value.lastError || '', /^no answer within \d+ s: the server is not answering, or the connection is slow$/);
    assert.equal(pushed.value.pending, 3);
    assert.equal(queued, 3);
  });
  check('and the next Push now uploads the same entries under the same seq', () => {
    assert.deepEqual(chunks(captureId).map((c) => [c.seq, c.entries.length]), [[1, 3]]);
    assert.equal(again.pending, 0);
    assert.equal(again.lastError, null);
  });
}

{
  // Every request is answered 600 ms late. A start's body is a few hundred
  // bytes, and a chunk's here about 1.1 MB compressed, which at the speed
  // reckoned with takes over a second to send.
  Object.assign(upload.TIMEOUTS ?? {}, { post: 200, bytesPerSecond: 1_000_000 });
  const uploader = new upload.Uploader({ serverBase: 'https://netcapture.example.test', ingestSecret: 'test-secret', uploadEnabled: true });
  const large = { ...entry('large'), _webSocketMessages: [{ type: 'receive', time: 0, opcode: 1, data: randomBytes(1_100_000).toString('base64') }] };
  server.delay = 600;
  const small = await uploader.start({ captureId: '20261015-000000-slow' }).catch((err) => err);
  const chunk = await uploader.chunk('20261015-000000-slow', 1, [large], []).catch((err) => err);
  server.delay = 0;
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);

  check('a request is given up after its time', () =>
    assert.equal(small?.message, 'no answer within 1 s: the server is not answering, or the connection is slow'));
  check('which for a chunk includes the time its body takes on a slow link', () =>
    assert.deepEqual(chunk, { ok: true }));
}

{
  // A link slower than the speed reckoned with: a chunk of about 30 kB,
  // compressed, is given 355 ms and takes 500 ms to send. A server of its
  // own, since what is learnt about a link is kept for each server.
  Object.assign(upload.TIMEOUTS ?? {}, { post: 50, bytesPerSecond: 100_000 });
  storage.serverBase = 'https://slow-link.example.test';
  const capture = await send({ type: 'start', label: 'slow-link', project: 'acme-shop' });
  await record({
    ...entry('photo'),
    response: {
      status: 200,
      headers: [],
      content: { size: 30_000, mimeType: 'image/jpeg', text: randomBytes(30_000).toString('base64'), encoding: 'base64' },
    },
  });
  server.uplink = 60_000;
  const first = await send({ type: 'flush' });
  const second = await send({ type: 'flush' });
  server.uplink = 0;
  await stopAndDrain();
  storage.serverBase = 'https://netcapture.example.test';
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);

  check('a chunk a slow link cannot send in the time it is given is not lost', () => {
    assert.match(first.lastError || '', /^no answer within 1 s: /);
    assert.equal(first.pending, 1);
  });
  check('and is given longer, and uploaded, on the next attempt', () => {
    assert.equal(second.lastError, null);
    assert.equal(second.pending, 0);
    assert.deepEqual(chunks(capture.captureId).flatMap((c) => c.entries).map((e) => e.request.url), ['https://example.com/photo']);
  });
}

{
  // The flush alarm goes off eight times while the server takes requests and
  // does not answer them, as over minutes of an outage.
  Object.assign(upload.TIMEOUTS ?? {}, { get: 50, post: 100 });
  server.stalls = true;
  // The timeouts' timers do not keep Node running, and nothing else here does.
  const awake = setInterval(() => {}, 1_000);
  await send({ type: 'start', label: 'alarm-ticks', project: 'acme-shop' });
  for (const n of [1, 2, 3]) await record(entry(`alarm-ticks-${n}`));
  const before = server.requests;
  for (let tick = 0; tick < 8; tick += 1) listeners.alarm({ name: 'har-flush' });
  const stopped = await stopAndDrain();
  const made = server.requests - before;
  server.stalls = false;
  answer();
  const pushed = await send({ type: 'flush' });
  clearInterval(awake);
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);

  // One upload the alarm asked for (a handshake, since none has answered,
  // the start, then the chunk), then Stop's own (the same, and the finish).
  // Each upload queued besides would add three more requests, each given up
  // in full.
  check('uploads the alarm asks for while one is waiting are not queued behind it', () =>
    assert.ok(made <= 7, `Stop made ${made} requests`));
  check('and what they could not send goes with the next Push now', () => {
    assert.equal(stopped.pending, 3);
    assert.equal(pushed.pending, 0);
  });
}

// --- a chunk whose answer was lost ------------------------------------------
{
  // The server stores chunk 1 and its answer is lost. More is recorded before
  // the next attempt.
  Object.assign(upload.TIMEOUTS ?? {}, { get: 50, post: 100 });
  const awake = setInterval(() => {}, 1_000);
  const capture = await send({ type: 'start', label: 'lost-answer', project: 'acme-shop' });
  for (const n of [1, 2, 3]) await record(entry(`lost-${n}`));
  server.loseAnswer = (body) => body.op === 'chunk' && body.captureId === capture.captureId && body.seq === 1;
  const first = await send({ type: 'flush' });
  server.loseAnswer = null;
  for (const n of [4, 5]) await record(entry(`lost-${n}`));
  const second = await send({ type: 'flush' });
  await stopAndDrain();
  clearInterval(awake);
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);
  const sent = chunks(capture.captureId).map((c) => [c.seq, c.entries.map((e) => e.request.url.split('/').pop())]);

  check('a chunk whose answer was lost is sent again with the same entries, under the same seq', () => {
    assert.match(first.lastError || '', /^no answer within/);
    assert.deepEqual(sent, [
      [1, ['lost-1', 'lost-2', 'lost-3']],
      [1, ['lost-1', 'lost-2', 'lost-3']],
      [2, ['lost-4', 'lost-5']],
    ]);
  });
  check('and what was recorded meanwhile goes in the next chunk', () => {
    assert.equal(second.pending, 0);
    assert.equal(second.uploaded, 5);
  });
}

{
  // The same, with the worker restarted before the next attempt.
  Object.assign(upload.TIMEOUTS ?? {}, { get: 50, post: 100 });
  const awake = setInterval(() => {}, 1_000);
  const capture = await send({ type: 'start', label: 'lost-restart', project: 'acme-shop' });
  for (const n of [1, 2]) await record(entry(`lost-restart-${n}`));
  server.loseAnswer = (body) => body.op === 'chunk' && body.captureId === capture.captureId && body.seq === 1;
  await send({ type: 'flush' });
  server.loseAnswer = null;
  for (const n of [3, 4, 5]) await record(entry(`lost-restart-${n}`));
  const handshakes = server.handshakes;
  await import('../background.js?lost-restart');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await send({ type: 'flush' });
  await stopAndDrain();
  clearInterval(awake);
  Object.assign(upload.TIMEOUTS ?? {}, defaultTimeouts);
  const sent = chunks(capture.captureId).map((c) => [c.seq, c.entries.map((e) => e.request.url.split('/').pop())]);

  check('a restarted worker sends that chunk again with the same entries too', () =>
    assert.deepEqual(sent, [
      [1, ['lost-restart-1', 'lost-restart-2']],
      [1, ['lost-restart-1', 'lost-restart-2']],
      [2, ['lost-restart-3', 'lost-restart-4', 'lost-restart-5']],
    ]));
}

// --- Stop while a Start or resume waits on the server -----------------------
{
  server.stalls = true;
  const starting = send({ type: 'start', label: 'stalled-start', project: 'acme-shop' });
  await until(() => server.unanswered.size > 0, 'the handshake');
  const attachedThen = held.size;
  const stopping = send({ type: 'stop' });
  await until(() => held.size === 0, 'the detach', 1_000).catch(() => {});
  const stillAttached = held.size;
  server.stalls = false;
  answer();
  const [started, stopped] = await Promise.all([starting, stopping]);
  await drained(started.captureId);

  check('Stop asked for while Start waits on the server detaches the tabs without waiting for it', () => {
    assert.ok(attachedThen > 0, 'no tab was attached');
    assert.equal(stillAttached, 0, `${stillAttached} tabs still attached a second after Stop`);
  });
  check('and stops the capture', () => {
    assert.equal(started.recording, true);
    assert.equal(stopped.recording, false);
    assert.deepEqual(server.posts.filter((p) => p.captureId === started.captureId).map((p) => p.op), ['start', 'finish']);
  });
}

{
  await send({ type: 'start', label: 'stalled-resume', project: 'acme-shop' });
  // The worker restarts mid-capture, and the server has stopped answering.
  server.stalls = true;
  await import('../background.js?stalled-resume');
  await until(() => server.unanswered.size > 0, "the resume's handshake");
  const attachedThen = held.size;
  const stopping = send({ type: 'stop' });
  await until(() => held.size === 0, 'the detach', 1_000).catch(() => {});
  const stillAttached = held.size;
  server.stalls = false;
  answer();
  const stopped = await stopping;
  await drained(stopped.captureId);

  check('so does Stop asked for while a resume waits on the server', () => {
    assert.ok(attachedThen > 0, 'no tab was attached');
    assert.equal(stillAttached, 0, `${stillAttached} tabs still attached a second after Stop`);
    assert.equal(stopped.recording, false);
  });
}

// --- a tab that does not answer when recording starts -----------------------
/** Tab `tabId`'s page answers at last, as when its dialog is closed. */
const unblock = (tabId) => {
  for (const call of waiting) {
    if (call.tabId !== tabId) continue;
    waiting.delete(call);
    reply(call.done, {});
  }
};

{
  // Tab 7 shows a dialog, such as alert(), when Start is clicked. Chrome
  // answers no command on it until the dialog is closed.
  slowEnable.add(7);
  const calls = attached.length;
  const starting = send({ type: 'start', label: 'dialog', project: 'acme-shop' });
  await until(() => [...waiting].some((call) => call.tabId === 7), 'Network.enable on the tab with the dialog');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const others = attached.slice(calls);
  const stopped = await within(send({ type: 'stop' }), 1_000);
  const stillHeld = held.size;
  unblock(7);
  await starting;

  check('a tab that does not answer at Start does not keep the tabs after it from being attached', () =>
    assert.deepEqual(others, [7, 9]));
  check('Stop asked for meanwhile does not wait for it, and detaches every tab', () => {
    assert.ok(stopped.settled, 'Stop had not returned a second after it was asked for');
    assert.equal(stopped.value.recording, false);
    assert.equal(stillHeld, 0);
    assert.deepEqual(stopped.value.attachErrors, []);
  });
}

{
  // The same with nothing asked for meanwhile: Start goes on without the tab
  // after a while, and Push now, which waits for Start, with it.
  slowEnable.add(7);
  const starting = send({ type: 'start', label: 'dialog-left-open', project: 'acme-shop' });
  await until(() => [...waiting].some((call) => call.tabId === 7), 'Network.enable on the tab with the dialog');
  const pushing = send({ type: 'flush' });
  const started = await within(starting, 7_000);
  const pushed = await within(pushing, 1_000);
  // The dialog is closed.
  unblock(7);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stopped = await stopAndDrain();

  check('Start does not wait for good for a tab that does not answer', () => {
    assert.ok(started.settled, 'Start had not returned');
    assert.equal(started.value.recording, true);
  });
  check('nor does Push now', () => assert.ok(pushed.settled, 'Push now had not returned'));
  check('the tab is set up once it answers, not reported, and detached at Stop', () => {
    assert.deepEqual(stopped.attachErrors, []);
    assert.equal(held.size, 0);
  });
}

{
  await send({ type: 'start', label: 'dialog-resume', project: 'acme-shop' });
  // The worker restarts mid-capture while tab 7 shows a dialog. Chrome kept
  // the old worker's session, and answers no command on it.
  slowEnable.add(7);
  await import('../background.js?dialog-resume');
  await until(() => [...waiting].some((call) => call.tabId === 7), "the resume's Network.enable on the tab with the dialog");
  const stopped = await within(send({ type: 'stop' }), 1_000);
  const stillHeld = held.size;
  unblock(7);

  check('nor does Stop asked for while a resume waits for such a tab', () => {
    assert.ok(stopped.settled, 'Stop had not returned a second after it was asked for');
    assert.equal(stopped.value.recording, false);
    assert.equal(stillHeld, 0);
  });
}

// --- Start takes the active tab of the popup's window ------------------------
{
  // Another window took the focus after the popup was opened, as automation
  // does: its active tab is not the one the popup was opened over.
  const popupWindowTab = tabs.find((t) => t.active && (t.windowId ?? 1) === 1).id;
  tabs.push({ id: 51, active: true, windowId: 2, url: 'https://example.com/other-window' });
  focusedWindow = 2;
  storage.scope = 'active-tab';
  const fromPopup = await send({ type: 'start', label: 'popup-window', project: 'acme-shop', windowId: 1 });
  await send({ type: 'stop' });
  const unnamed = await send({ type: 'start', label: 'no-window', project: 'acme-shop' });
  await send({ type: 'stop' });
  storage.scope = 'all-tabs';
  focusedWindow = 1;
  tabs.splice(tabs.findIndex((t) => t.id === 51), 1);

  check("Start takes the active tab of the window the popup names", () => assert.equal(fromPopup.activeTabId, popupWindowTab));
  check('and of the last focused window when the request names none', () => assert.equal(unnamed.activeTabId, 51));
}

// --- credential masking ------------------------------------------------------
{
  // A tab Chrome refuses to let the extension debug, on a page whose URL
  // carries a password, as a login form sent with GET leaves it. The state
  // that lists it is stored.
  const login = { id: 61, active: false, url: 'https://example.com/welcome?user=ada&password=hunter2' };
  tabs.push(login);
  forbidden.add(61);
  // A finished capture's record is gone once it is uploaded, so each is read while recording.
  const on = await send({ type: 'start', label: 'masked-urls', project: 'acme-shop' });
  const onRecord = await store.getCapture(on.captureId);
  const masked = await stopAndDrain();
  storage.maskCredentials = false;
  const off = await send({ type: 'start', label: 'unmasked-urls', project: 'acme-shop' });
  const offRecord = await store.getCapture(off.captureId);
  const unmasked = await stopAndDrain();
  delete storage.maskCredentials;
  forbidden.delete(61);
  tabs.splice(tabs.indexOf(login), 1);

  check('a refused tab is listed with its URL masked, as the capture masks URLs', () =>
    assert.deepEqual(
      masked.attachErrors.map((e) => [e.tabId, e.url]),
      [[61, 'https://example.com/welcome?user=ada&password=%5Bmasked%3Apassword%5D']],
    ));
  check('and as it is with Mask credentials off', () => assert.deepEqual(unmasked.attachErrors.map((e) => e.url), [login.url]));
  check('the setting is pinned with each capture: on when it is missing, off when it says so', () => {
    assert.equal(onRecord.settings.maskCredentials, true);
    assert.equal(offRecord.settings.maskCredentials, false);
  });
  check("and its policy says so, with the masking rules' version when on", () => {
    assert.deepEqual([on.policy?.maskCredentials, on.policy?.maskRules], [true, 1]);
    assert.deepEqual(onRecord.policy, on.policy);
    assert.equal(off.policy?.maskCredentials, false);
    assert.equal('maskRules' in off.policy, false);
  });
}

// --- page activity -----------------------------------------------------------
// From here on the tabs show pages of a site.
tabs[0].url = 'https://example.com/';
tabs[1].url = 'https://example.com/other';
/** Network only with Actions switched on, as the popup's Streams save it. */
const ACTIONS = {
  preset: 'custom',
  bodies: 'text',
  maxBodyBytes: 2_000_000,
  actions: true,
  outlines: false,
  snapshots: false,
  screenshots: false,
  console: 'off',
  storage: 'off',
  reloadAtStart: false,
};
/** The events a capture still holds in this browser. */
const queuedEvents = async (captureId) => (await store.readAll(captureId)).events;
/** The events a capture's chunks carried, in seq order. */
const sentEvents = (captureId) => chunks(captureId).flatMap((c) => c.events ?? []);
const finishOf = (captureId) => server.posts.find((p) => p.op === 'finish' && p.captureId === captureId);
/** Wait until a capture has an event `match` accepts, queued or uploaded; resolves to it. */
const eventSeen = async (captureId, match, what) => {
  let found = null;
  const deadline = Date.now() + 5_000;
  while (!found) {
    found = [...sentEvents(captureId), ...(await queuedEvents(captureId))].find(match) ?? null;
    if (found) break;
    if (Date.now() > deadline) throw new Error(`${what} was not recorded within 5 s`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  return found;
};

{
  // Network only, against a server that keeps events: nothing of the page.
  server.features = ['policy', 'events'];
  const capture = await send({ type: 'start', label: 'no-actions', project: 'blog' });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'NA', url: 'https://example.com/next' }, type: 'Navigation' });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.domContentEventFired', { timestamp: 1 });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hi', url: 'https://example.com/next' });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.javascriptDialogClosed', { result: true });
  const marked = await send({ type: 'mark', text: 'nothing', windowId: 1 });
  await record(entry('no-actions'));
  await send({ type: 'flush' });
  const held = await queuedEvents(capture.captureId);
  const stopped = await stopAndDrain();

  check('with Actions off nothing of the page is recorded, and no chunk or finish carries events', () => {
    assert.deepEqual(held, []);
    assert.ok(chunks(capture.captureId).length > 0);
    for (const chunk of chunks(capture.captureId)) assert.equal('events' in chunk, false);
    assert.equal('events' in finishOf(capture.captureId), false);
    assert.equal(stopped.events, 0);
  });
  check('and Mark is refused', () => assert.match(marked.error ?? '', /page activity/));
  server.features = null;
}

{
  // Actions on, against a server that keeps events.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  tabs[0].title = 'Example Domain';
  // Tab 7 is the active tab of the popup's window, which Mark goes to.
  const wasActive = tabs.map((t) => t.active);
  tabs.forEach((t) => (t.active = t.id === 7));
  const T = { tabId: 7 };
  const capture = await send({ type: 'start', label: 'actions', project: 'blog' });
  const { captureId } = capture;
  const session = await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const existing = await eventSeen(captureId, (e) => e.kind === 'navigate' && e.how === 'existing' && e.tab === 7, 'tab 7 open at Start');

  // A link to another page of the site.
  listeners.debuggerEvent(T, 'Page.frameRequestedNavigation', { frameId: 'F7', reason: 'anchorClick', url: 'https://example.com/next' });
  listeners.debuggerEvent(T, 'Network.requestWillBeSent', {
    requestId: 'NAV1', loaderId: 'NAV1', frameId: 'F7', wallTime: 1_789_000_000.25, timestamp: 50, type: 'Document',
    request: { url: 'https://example.com/next', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent(T, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'NAV1', url: 'https://example.com/next' }, type: 'Navigation' });
  Object.assign(tabs[0], { url: 'https://example.com/next', title: 'Next page' });
  listeners.debuggerEvent(T, 'Page.domContentEventFired', { timestamp: 51 });
  const navigate = await eventSeen(captureId, (e) => e.kind === 'navigate' && e.how === 'load', 'the navigation');
  // A confirm() the person accepts.
  listeners.debuggerEvent(T, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete this post?', url: 'https://example.com/next' });
  listeners.debuggerEvent(T, 'Page.javascriptDialogClosed', { result: true, userInput: '' });
  // A tab the page opens, brought to the front and closed.
  const popup = { id: 31, active: false, url: '', pendingUrl: 'https://example.com/popup', openerTabId: 7 };
  tabs.push(popup);
  listeners.tabCreated(structuredClone(popup));
  listeners.tabActivated({ tabId: 31, windowId: 1 });
  await eventSeen(captureId, (e) => e.kind === 'tab' && e.what === 'activated', 'the activation');
  tabs.splice(tabs.indexOf(popup), 1);
  listeners.tabRemoved(31, { windowId: 1, isWindowClosing: false });
  const marked = await send({ type: 'mark', text: 'before checkout', windowId: 1 });
  await eventSeen(captureId, (e) => e.kind === 'tab' && e.what === 'closed', 'the closing');
  const during = await send({ type: 'status' });
  const pushed = await send({ type: 'flush' });
  const stopped = await stopAndDrain();
  const sent = sentEvents(captureId);
  const kinds = sent.map((e) => (e.kind === 'navigate' ? `navigate ${e.how}` : e.kind === 'tab' ? `tab ${e.what}` : e.kind));

  check("the policy pins Actions on, on the active tab's site, and the session event carries it", () => {
    assert.equal(capture.policy?.actions, true);
    assert.deepEqual(capture.policy.pages, ['example.com']);
    assert.equal('off' in capture.policy, false);
    assert.deepEqual(session.detail, { policy: capture.policy });
    assert.equal(session.extension, '0.0.0-test');
    assert.equal(session.resumed, undefined);
    assert.ok(Math.abs(session.t - capture.startedAt) < 1000, `session at ${session.t}, Start at ${capture.startedAt}`);
  });
  check('each tab open at Start is navigate how existing, with its title', () => {
    assert.deepEqual([existing.url, existing.title], ['https://example.com/', 'Example Domain']);
  });
  check("and names the page its tab got at Start, the tab's baseline page", () => {
    const baseline = chunks(captureId).flatMap((c) => c.pages || []).find((p) => p._tabId === 7 && p._baseline);
    assert.ok(baseline, 'no baseline page for tab 7');
    assert.equal(existing.page, baseline.id);
  });
  check('a navigation names its cause, its document request and its title', () => {
    assert.deepEqual([navigate.cause, navigate.req, navigate.title, navigate.t], ['anchorClick', 'NAV1', 'Next page', 1_789_000_000_250]);
  });
  check('dialogs, tabs and Mark are recorded, in order', () => {
    assert.deepEqual(kinds.filter((k) => !k.startsWith('navigate existing')), [
      'session',
      'navigate load',
      'dialog',
      'tab opened',
      'tab activated',
      'tab closed',
      'mark',
    ]);
    assert.equal(marked.error, undefined);
    const mark = sent.find((e) => e.kind === 'mark');
    assert.deepEqual([mark.tab, mark.text, mark.url], [7, 'before checkout', 'https://example.com/next']);
    const opened = sent.find((e) => e.kind === 'tab' && e.what === 'opened');
    assert.deepEqual([opened.tab, opened.opener, opened.recorded, opened.url], [31, 7, true, 'https://example.com/popup']);
  });
  const left = await queuedEvents(captureId);
  check('every event goes to the server once, and none is left in this browser', () => {
    assert.equal(new Set(sent.map((e) => e.id)).size, sent.length);
    assert.equal(new Set(sent.map((e) => e.id.split('.')[0])).size, 1);
    assert.deepEqual(left, []);
    assert.equal(pushed.pending, 0);
  });
  check('the finish says how many events were sent, and the state how many were recorded', () => {
    assert.equal(finishOf(captureId)?.events, sent.length);
    assert.equal(stopped.events, sent.length);
    assert.ok(during.events >= kinds.length - 1, `${during.events} while recording`);
    assert.equal(during.eventsHeld, null);
  });
  storage.record = null;
  delete tabs[0].title;
  tabs[0].url = 'https://example.com/';
  tabs.forEach((t, i) => (t.active = wasActive[i]));
  server.features = null;
}

{
  // The sites page activity is recorded on, as Start is asked for them: those
  // the popup sends, made valid, or all; and the active tab's own when the
  // popup sends none, which is none for a new tab page.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const T = { tabId: 7 };
  const chosen = await send({ type: 'start', label: 'sites-chosen', project: 'blog', pages: ['Blog.Example.test', 'https://example.com/x', 'no site here'] });
  await eventSeen(chosen.captureId, (e) => e.kind === 'session', 'the session');
  // A page of another site, then one of the sites.
  listeners.debuggerEvent(T, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'OFF', url: 'https://shop.example.org/cart' }, type: 'Navigation' });
  listeners.debuggerEvent(T, 'Page.domContentEventFired', { timestamp: 1 });
  listeners.debuggerEvent(T, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'ON', url: 'https://example.com/back' }, type: 'Navigation' });
  listeners.debuggerEvent(T, 'Page.domContentEventFired', { timestamp: 2 });
  await eventSeen(chosen.captureId, (e) => e.kind === 'navigate' && e.url === 'https://example.com/back', 'the navigation back to the sites');
  const chosenStatus = await send({ type: 'status' });
  await stopAndDrain();
  const chosenEvents = sentEvents(chosen.captureId);
  const all = await send({ type: 'start', label: 'sites-all', project: 'blog', pages: 'all' });
  await stopAndDrain();
  const wasActive = tabs.map((t) => t.active);
  const newTab = { id: 51, active: true, url: 'chrome://newtab/' };
  tabs.forEach((t) => (t.active = false));
  tabs.push(newTab);
  const none = await send({ type: 'start', label: 'sites-none', project: 'blog' });
  await stopAndDrain();
  tabs.splice(tabs.indexOf(newTab), 1);
  tabs.forEach((t, i) => (t.active = wasActive[i]));

  check('Start pins the page sites it is sent, made valid, in the policy and the settings a resume keeps', () => {
    assert.deepEqual(chosen.policy.pages, ['blog.example.test', 'example.com']);
    assert.deepEqual(chosenStatus.settings.pages, ['blog.example.test', 'example.com']);
  });
  check('and records nothing of a page on another site', () => {
    assert.ok(!JSON.stringify(chosenEvents).includes('shop.example.org'), JSON.stringify(chosenEvents.map((e) => e.url)));
    assert.ok(chosenEvents.some((e) => e.kind === 'navigate' && e.url === 'https://example.com/back'));
  });
  check('all sites are pinned as all', () => assert.equal(all.policy.pages, 'all'));
  check('with no sites sent, a new tab page as the active tab gives no site', () => assert.deepEqual(none.policy.pages, []));
  storage.record = null;
  server.features = null;
}

{
  // Stop while a dialog is open, and while a navigation still waits for its
  // document's title: both are recorded at Stop, the dialog as open, and
  // nothing the debugger or the tabs report after Stop is.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'stop-with-dialog', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const T = { tabId: 7 };
  // No DOMContentLoaded: the navigation waits up to 3 s for its title.
  listeners.debuggerEvent(T, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'SLOW', url: 'https://example.com/slow' }, type: 'Navigation' });
  Object.assign(tabs[0], { url: 'https://example.com/slow', title: 'Slow page' });
  listeners.debuggerEvent(T, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave without saving?', url: 'https://example.com/slow' });
  const stopped = await send({ type: 'stop' });
  // Answered, and the tab brought to the front, after Stop.
  listeners.debuggerEvent(T, 'Page.javascriptDialogClosed', { result: true, userInput: '' });
  listeners.tabActivated({ tabId: 7, windowId: 1 });
  await drained(captureId);
  // Time for anything still waiting, such as the title's 3 s, to have been recorded.
  await new Promise((resolve) => setTimeout(resolve, 3_200));
  const sent = sentEvents(captureId);
  const left = await queuedEvents(captureId);
  const dialogs = sent.filter((e) => e.kind === 'dialog');
  const slow = sent.filter((e) => e.kind === 'navigate' && e.url === 'https://example.com/slow');

  check('Stop records a dialog still open as open', () => {
    assert.equal(stopped.recording, false);
    assert.deepEqual(
      dialogs.map((d) => [d.dialog, d.message, d.open, d.result]),
      [['confirm', 'Leave without saving?', true, undefined]],
    );
  });
  check('and a navigation still waiting for its title, with it, at once', () =>
    assert.deepEqual(slow.map((e) => [e.how, e.title]), [['load', 'Slow page']]));
  check('nothing reported after Stop is recorded, and nothing reaches the stopped capture later', () => {
    assert.ok(!sent.some((e) => e.kind === 'tab'), JSON.stringify(sent.map((e) => e.kind)));
    assert.deepEqual(left, []);
    assert.equal(finishOf(captureId)?.events, sent.length);
  });
  tabs[0].url = 'https://example.com/';
  delete tabs[0].title;
  storage.record = null;
  server.features = null;
}

{
  // The person turns down the debugging banner of tab 9: the capture stops
  // recording it, its tab events and a Mark over it included.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'refused-tab', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'navigate' && e.how === 'existing' && e.tab === 9, 'tab 9 open at Start');
  held.delete(9);
  listeners.debuggerDetach({ tabId: 9 }, 'canceled_by_user');
  const wasActive = tabs.map((t) => t.active);
  tabs.forEach((t) => (t.active = t.id === 9));
  listeners.tabActivated({ tabId: 9, windowId: 1 });
  const marked = await send({ type: 'mark', text: 'over the refused tab', windowId: 1 });
  tabs.forEach((t, i) => (t.active = wasActive[i]));
  listeners.tabActivated({ tabId: 7, windowId: 1 });
  await eventSeen(captureId, (e) => e.kind === 'tab' && e.what === 'activated' && e.tab === 7, 'tab 7 activated');
  await stopAndDrain();
  const sent = sentEvents(captureId);
  const after = sent.slice(sent.findIndex((e) => e.how === 'existing' && e.tab === 9) + 1);

  check('a tab whose banner the person turned down is recorded no more: no tab events', () =>
    assert.deepEqual(after.filter((e) => e.tab === 9), []));
  check('and a Mark over it names neither the tab nor its URL', () => {
    assert.equal(marked.error, undefined);
    const mark = sent.find((e) => e.kind === 'mark');
    assert.deepEqual([mark?.text, mark?.tab, mark?.url, mark?.page], ['over the refused tab', undefined, undefined, undefined]);
  });
  storage.record = null;
  server.features = null;
}

{
  // Whether a tab a recorded tab opens is recorded: with Tabs set to the
  // active tab it is reported and not recorded, and with Tabs set to every
  // tab it is recorded, unless it opens on the netcapture server or a page
  // Chrome will not let the extension debug.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const scopeBefore = storage.scope;
  storage.scope = 'active-tab';
  const wasActive = tabs.map((t) => t.active);
  tabs.forEach((t) => (t.active = t.id === 7));
  // On every site, so that a tab opened for another site says where it went.
  const one = await send({ type: 'start', label: 'opened-active-tab', project: 'blog', pages: 'all' });
  listeners.tabCreated({ id: 41, active: false, url: '', pendingUrl: 'https://pay.example.test/checkout', openerTabId: 7 });
  const fromActive = await eventSeen(one.captureId, (e) => e.kind === 'tab' && e.what === 'opened' && e.tab === 41, 'the tab opened by the active tab');
  const attachedOne = held.has(41);
  await stopAndDrain();
  storage.scope = 'all-tabs';
  const every = await send({ type: 'start', label: 'opened-all-tabs', project: 'blog', pages: 'all' });
  listeners.tabCreated({ id: 42, active: false, url: '', pendingUrl: 'https://pay.example.test/checkout', openerTabId: 7 });
  listeners.tabCreated({ id: 43, active: false, url: '', pendingUrl: 'https://netcapture.example.test/captures', openerTabId: 7 });
  listeners.tabCreated({ id: 44, active: false, url: 'chrome://newtab/', openerTabId: 7 });
  const opened = {};
  for (const id of [42, 43, 44]) opened[id] = await eventSeen(every.captureId, (e) => e.kind === 'tab' && e.what === 'opened' && e.tab === id, `tab ${id} opened`);
  await stopAndDrain();
  tabs.forEach((t, i) => (t.active = wasActive[i]));
  storage.scope = scopeBefore;

  check('with Tabs set to the active tab, a tab it opens is reported, not recorded', () => {
    assert.deepEqual([fromActive.opener, fromActive.url, 'recorded' in fromActive], [7, 'https://pay.example.test/checkout', false]);
    assert.equal(attachedOne, false);
  });
  check('with Tabs set to every tab, it is recorded, unless it opens on the netcapture server or a page Chrome refuses', () => {
    assert.equal(opened[42].recorded, true);
    assert.deepEqual([opened[43].recorded, opened[43].url], [undefined, undefined]);
    assert.equal(opened[44].recorded, undefined);
  });
  storage.record = null;
  server.features = null;
}

{
  // Recorded tabs that go to the netcapture server are let go: tab 9 as its
  // tab event says it loads there, tab 7 as it commits a page there. Nothing
  // more is recorded of either, its tab events included, and a Mark over it
  // names no tab.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const SERVER_PAGE = 'https://netcapture.example.test/captures';
  const capture = await send({ type: 'start', label: 'let-go', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'navigate' && e.how === 'existing' && e.tab === 9, 'tab 9 open at Start');
  await eventSeen(captureId, (e) => e.kind === 'navigate' && e.how === 'existing' && e.tab === 7, 'tab 7 open at Start');
  const wasActive = tabs.map((t) => t.active);
  const urls = tabs.map((t) => t.url);
  tabs[1].url = SERVER_PAGE;
  listeners.tabUpdated(9, { status: 'loading', url: SERVER_PAGE }, structuredClone(tabs[1]));
  await until(() => !held.has(9), 'tab 9 let go');
  tabs[0].url = SERVER_PAGE;
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'SRV', url: SERVER_PAGE }, type: 'Navigation' });
  await until(() => !held.has(7), 'tab 7 let go');
  const marks = [];
  for (const tabId of [9, 7]) {
    tabs.forEach((t) => (t.active = t.id === tabId));
    listeners.tabActivated({ tabId, windowId: 1 });
    marks.push(await send({ type: 'mark', text: `over the server in tab ${tabId}`, windowId: 1 }));
  }
  listeners.tabRemoved(9, { windowId: 1, isWindowClosing: false });
  // The window gives the activations, marks and closing time to be recorded, as they would have been.
  await new Promise((resolve) => setTimeout(resolve, 100));
  tabs.forEach((t, i) => Object.assign(t, { active: wasActive[i], url: urls[i] }));
  await stopAndDrain();
  const sent = sentEvents(captureId);
  // Nothing happened in either tab before it was let go but its page at Start.
  const afterLetGo = sent.filter((e) => (e.tab === 9 || e.tab === 7) && e.how !== 'existing');

  check('a recorded tab that goes to the netcapture server is recorded no more, its tab events included', () => {
    assert.deepEqual(afterLetGo, [], JSON.stringify(afterLetGo));
    assert.ok(!JSON.stringify(sent).includes('netcapture.example.test'), JSON.stringify(sent));
  });
  check('and a Mark over it names no tab, URL or page', () => {
    assert.deepEqual(marks.map((m) => m.error), [undefined, undefined]);
    assert.deepEqual(
      sent.filter((e) => e.kind === 'mark').map((e) => [e.text, e.tab, e.url, e.page]),
      [9, 7].map((tabId) => [`over the server in tab ${tabId}`, undefined, undefined, undefined]),
    );
  });
  storage.record = null;
  server.features = null;
}

{
  // A server without the events feature, as one of release 1.0: the events
  // stay in this browser, for Save .har, while the entries are uploaded.
  server.features = ['policy'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'held', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await send({ type: 'mark', text: 'kept here', windowId: 1 });
  await record(entry('held-1'));
  await send({ type: 'flush' });
  const during = await send({ type: 'status' });
  const stopped = await stopAndDrain();
  const kept = await store.getCapture(captureId);
  const waiting = stopped.waiting.find((w) => w.captureId === captureId);
  const har = await saveHar(captureId);
  // The drain does not try such a capture again.
  const requests = server.requests;
  const chunksBefore = chunks(captureId).length;
  await send({ type: 'flush' });
  const triedAgain = chunks(captureId).length > chunksBefore;
  // The next Start leaves no more of it, as for a capture recorded with uploads off.
  const next = await send({ type: 'start', label: 'after-held', project: 'blog' });
  const afterNext = await store.getCapture(captureId);
  await stopAndDrain();

  check('a server without the feature is sent no events, and its capture is finished', () => {
    for (const chunk of chunks(captureId)) assert.equal('events' in chunk, false);
    assert.deepEqual(chunks(captureId).flatMap((c) => c.entries).map((e) => e.request.url.split('/').pop()), ['held-1']);
    assert.ok(finishOf(captureId));
    assert.equal('events' in finishOf(captureId), false);
  });
  check('the popup is told that page activity stays in this browser', () => {
    assert.equal(capture.policy.server.events, false);
    assert.equal(during.eventsHeld, 'server');
  });
  check('after Stop the events stay, listed with Save .har and Discard, and nothing is tried again', () => {
    assert.equal(kept?.finished, true);
    assert.ok(waiting, JSON.stringify(stopped.waiting));
    assert.deepEqual([waiting.entries, waiting.uploadable, waiting.finished, waiting.events > 0, waiting.eventsHeld], [0, false, true, true, 'server']);
    assert.equal(stopped.draining, false);
    assert.equal(triedAgain, false, `${server.requests - requests} requests`);
  });
  check('Save .har carries them as log._events, with the policy', () => {
    assert.deepEqual(har.log._events.map((e) => e.kind).filter((k) => k !== 'navigate'), ['session', 'mark']);
    assert.equal(har.log._events.find((e) => e.kind === 'mark').text, 'kept here');
    assert.deepEqual(har.log._capture.policy, capture.policy);
  });
  check('the next Start discards them, as it does a capture recorded with uploads off', () => {
    assert.ok(next.recording);
    assert.equal(afterNext, null);
  });
  storage.record = null;
  server.features = null;
}

{
  // A server whose handshake lists the feature and whose reply does not count
  // the events, as one rolled back since: the events stay here, a gap says
  // so, and no more are sent to it.
  server.features = ['policy', 'events'];
  server.countEvents = false;
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'refused', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await send({ type: 'mark', text: 'first', windowId: 1 });
  await send({ type: 'flush' });
  await send({ type: 'mark', text: 'second', windowId: 1 });
  await record(entry('refused-1'));
  await send({ type: 'flush' });
  const during = await send({ type: 'status' });
  const stopped = await stopAndDrain();
  const kept = await queuedEvents(captureId);
  const record_ = await store.getCapture(captureId);
  const carried = chunks(captureId).map((c) => (c.events ?? []).length);

  check('the first chunk carried the events, and no chunk after its reply did', () => {
    assert.ok(carried[0] > 0, JSON.stringify(carried));
    assert.ok(carried.slice(1).every((n) => n === 0), JSON.stringify(carried));
    assert.ok(chunks(captureId).slice(1).every((c) => !('events' in c)));
  });
  check('every event stays in this browser, and a gap says the server did not keep them', () => {
    assert.ok(kept.some((e) => e.kind === 'mark' && e.text === 'first'));
    assert.ok(kept.some((e) => e.kind === 'mark' && e.text === 'second'));
    const gap = kept.find((e) => e.kind === 'gap');
    assert.equal(gap?.reason, 'server-unsupported');
    // The kinds of the events the server did not keep, from the first of them.
    const refused = chunks(captureId)[0].events;
    assert.deepEqual(gap.kinds, [...new Set(refused.map((e) => e.kind))], JSON.stringify(gap));
    assert.equal(gap.since, Math.min(...refused.map((e) => e.t)));
    assert.equal(record_.eventsRefused, true);
  });
  check('the entries are uploaded all the same, and the popup is told', () => {
    assert.ok(chunks(captureId).flatMap((c) => c.entries).some((e) => e.request.url.endsWith('/refused-1')));
    assert.equal(during.eventsHeld, 'refused');
    assert.equal(stopped.waiting.find((w) => w.captureId === captureId)?.eventsHeld, 'refused');
  });
  check('its finish counts every event recorded, those the server did not keep included', () =>
    assert.equal(finishOf(captureId)?.events, kept.length));
  await send({ type: 'discard', captureId });
  server.countEvents = true;
  storage.record = null;
  server.features = null;
}

for (const [label, count] of [
  ['0', () => 0],
  ['one fewer than it was sent', (n) => n - 1],
]) {
  // A server that lists the feature and counts the wrong number of events
  // in its reply, as a third-party one might, or one echoing a stale count:
  // the events stay here, a gap says so, and none is sent to it again.
  server.features = ['policy', 'events'];
  server.countEvents = count;
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: `miscounted-${label.split(' ')[0]}`, project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await send({ type: 'mark', text: 'miscounted', windowId: 1 });
  await send({ type: 'flush' });
  await send({ type: 'mark', text: 'after the miscount', windowId: 1 });
  await record(entry(`miscounted-${label.split(' ')[0]}`));
  await send({ type: 'flush' });
  const during = await send({ type: 'status' });
  const kept = await queuedEvents(captureId);
  const record_ = await store.getCapture(captureId);
  const carried = chunks(captureId).filter((c) => (c.events ?? []).length > 0);
  server.countEvents = true;
  await stopAndDrain();
  await send({ type: 'discard', captureId });

  check(`a reply that counts ${label} of the events a chunk carried keeps them here, with a gap, and sends no more`, () => {
    assert.ok(kept.some((e) => e.kind === 'mark' && e.text === 'miscounted'), JSON.stringify(kept.map((e) => e.kind)));
    assert.ok(kept.some((e) => e.kind === 'mark' && e.text === 'after the miscount'));
    assert.ok(kept.some((e) => e.kind === 'gap' && e.reason === 'server-unsupported'));
    assert.equal(record_.eventsRefused, true);
    assert.equal(carried.length, 1, JSON.stringify(carried.map((c) => c.seq)));
    assert.equal(during.eventsHeld, 'refused');
  });
  storage.record = null;
  server.features = null;
}

{
  // A Start whose handshake does not answer pins the server's offer as
  // unknown. The server then answers without the events feature, as a
  // server of 1.0 that was slow does: the events stay here, and the popup
  // says so also once the capture is finished, its upload context gone.
  Object.assign(upload.TIMEOUTS, { get: 50 });
  server.features = ['policy'];
  storage.record = ACTIONS;
  server.stalls = (init) => (init.method || 'GET') === 'GET';
  const starting = send({ type: 'start', label: 'unknown-then-none', project: 'blog' });
  // within() holds a timer: the request's own time limit does not keep Node running.
  await within(starting, 2_000);
  const capture = await starting;
  const { captureId } = capture;
  server.stalls = false;
  answer();
  Object.assign(upload.TIMEOUTS, defaultTimeouts);
  await send({ type: 'mark', text: 'after an unknown start', windowId: 1 });
  await record(entry('unknown-then-none'));
  const during = await send({ type: 'flush' });
  const stopped = await stopAndDrain();
  const kept = await store.getCapture(captureId);
  const waiting = stopped.waiting.find((w) => w.captureId === captureId);

  check('a server unknown at Start that answers without the feature holds the events, and the popup says so', () => {
    assert.equal(capture.policy?.server, 'unknown');
    assert.equal(during.eventsHeld, 'server');
    for (const chunk of chunks(captureId)) assert.equal('events' in chunk, false);
  });
  check('also once the capture is finished, as the record says', () => {
    assert.equal(kept?.finished, true);
    assert.equal(kept.serverEvents, false);
    assert.equal(stopped.eventsHeld, 'server');
    assert.equal(waiting?.eventsHeld, 'server');
  });
  await send({ type: 'discard', captureId });
  storage.record = null;
  server.features = null;
}

{
  // A capture whose server kept its events, and whose operator then turns
  // the feature off: the worker restarts, and its handshake no longer lists
  // it. What is recorded from then on stays here, a gap says so, and so does
  // the popup, while recording and once the capture is finished.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'withdrawn', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await send({ type: 'mark', text: 'kept by the server', windowId: 1 });
  await send({ type: 'flush' });
  server.features = ['policy'];
  const handshakes = server.handshakes;
  await import('../background.js?withdrawn');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await send({ type: 'mark', text: 'after the feature went', windowId: 1 });
  await record(entry('withdrawn-1'));
  const during = await send({ type: 'flush' });
  const stopped = await stopAndDrain();
  const kept = await queuedEvents(captureId);
  const sent = sentEvents(captureId);
  const waiting = stopped.waiting.find((w) => w.captureId === captureId);
  const gap = kept.find((e) => e.kind === 'gap' && e.reason === 'server-unsupported');

  check('a server that no longer lists the feature is sent no more events: they stay here, and a gap says so', () => {
    assert.ok(sent.some((e) => e.kind === 'mark' && e.text === 'kept by the server'));
    assert.ok(!sent.some((e) => e.kind === 'mark' && e.text === 'after the feature went'));
    assert.ok(kept.some((e) => e.kind === 'mark' && e.text === 'after the feature went'));
    assert.ok(gap, JSON.stringify(kept.map((e) => [e.kind, e.reason])));
    assert.ok(gap.kinds?.includes('session'), JSON.stringify(gap));
    assert.equal(kept.filter((e) => e.kind === 'gap' && e.reason === 'server-unsupported').length, 1);
  });
  check('the popup says so while recording, and once the capture is finished', () => {
    assert.equal(during.eventsHeld, 'server');
    assert.equal(stopped.eventsHeld, 'server');
    assert.equal(waiting?.eventsHeld, 'server');
  });
  await send({ type: 'discard', captureId });
  storage.record = null;
  server.features = null;
}

{
  // The reverse: a server that did not keep events at Start, and lists the
  // feature by the time a restarted worker asks. The events go to it, and
  // the popup does not say they stay here.
  server.features = ['policy'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'offered-later', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await send({ type: 'mark', text: 'before the feature', windowId: 1 });
  const before = await send({ type: 'flush' });
  server.features = ['policy', 'events'];
  const handshakes = server.handshakes;
  await import('../background.js?offered-later');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await send({ type: 'mark', text: 'after the feature', windowId: 1 });
  const during = await send({ type: 'flush' });
  const stopped = await stopAndDrain();
  const sent = sentEvents(captureId);

  check('a server that lists the feature by the next handshake is sent the events, and the popup says nothing', () => {
    assert.equal(capture.policy?.server?.events, false);
    assert.equal(before.eventsHeld, 'server');
    assert.equal(during.eventsHeld, null);
    assert.equal(stopped.eventsHeld, null);
    assert.ok(sent.some((e) => e.kind === 'mark' && e.text === 'before the feature'));
    assert.ok(sent.some((e) => e.kind === 'mark' && e.text === 'after the feature'));
    assert.deepEqual(stopped.waiting.filter((w) => w.captureId === captureId), []);
  });
  storage.record = null;
  server.features = null;
}

{
  // The server stores a chunk with events and answers 200, and the
  // connection drops while its reply is read: nothing says whether it kept
  // the events, so the chunk is sent again, and no gap is recorded.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'reply-cut-off', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await send({ type: 'mark', text: 'before the drop', windowId: 1 });
  await record(entry('reply-cut-off'));
  server.breakReply = (body) => body.op === 'chunk' && body.captureId === captureId;
  const dropped = await send({ type: 'flush' });
  server.breakReply = null;
  const afterDrop = await store.getCapture(captureId);
  const sentTwice = chunks(captureId).at(-1);
  const pushed = await send({ type: 'flush' });
  const again = chunks(captureId).at(-1);
  const left = await queuedEvents(captureId);
  await stopAndDrain();

  check('a chunk with events whose reply cannot be read is an upload that failed, and the server keeps events still', () => {
    assert.match(dropped.lastError ?? '', /reply could not be read/);
    assert.equal(afterDrop.eventsRefused, false);
    assert.equal(dropped.eventsHeld, null);
  });
  check('it is sent again as it was, under the same seq, and its events are not kept here', () => {
    assert.equal(again.seq, sentTwice.seq);
    assert.deepEqual(again.events.map((e) => e.id), sentTwice.events.map((e) => e.id));
    assert.ok(again.events.some((e) => e.kind === 'mark' && e.text === 'before the drop'));
    assert.equal(pushed.lastError, null);
    assert.deepEqual(left, []);
    assert.ok(!sentEvents(captureId).some((e) => e.kind === 'gap'), JSON.stringify(sentEvents(captureId).map((e) => e.kind)));
  });
  storage.record = null;
  server.features = null;
}

// --- the page agent ------------------------------------------------------------
/** What a content script in frame `frameId` of tab `tabId` is, as Chrome names it. */
const contentScript = ({ tabId = 7, frameId = 0, url = 'https://example.com/', tabUrl = url, origin = new URL(url).origin } = {}) => ({
  id: EXTENSION_ID,
  tab: { id: tabId, url: tabUrl },
  frameId,
  url,
  origin,
  documentLifecycle: 'active',
});
/** An agent's hello by runtime.sendMessage; resolves to the worker's answer, or 'no answer' when it gives none. */
const helloFrom = (sender, extra = {}) =>
  new Promise((resolve) => {
    const answered = listeners.message({ t: 'hello', url: sender.url, top: sender.frameId === 0, path: [], prerendering: false, ...extra }, sender, resolve);
    if (answered !== true) resolve('no answer');
  });
/** An armed agent's port, opened and said hello on; resolves once the worker answered it. */
const agentPortFrom = async (sender) => {
  const port = fakePort('netcapture-page', sender);
  listeners.connect(port);
  port.post({ t: 'hello', url: sender.url, top: sender.frameId === 0, path: [], prerendering: false });
  await until(() => port.sent.length > 0 || port.disconnected, 'the answer to the port hello');
  return port;
};
const AGENT_FILES = ['mask.js', 'page/describe.js', 'page/outline.js', 'page/snapshot.js', 'page/storage.js', 'page/agent.js'];
const SAVE_BUTTON = { role: 'button', name: 'Save', tag: 'button', rect: [10, 20, 60, 24] };

{
  // Network only: no agent at all.
  server.features = ['policy', 'events'];
  const before = injections.length;
  await send({ type: 'start', label: 'no-agent', project: 'blog' });
  const hello = await helloFrom(contentScript());
  await stopAndDrain();
  check('without Actions no agent is registered or injected, and none arms', () => {
    assert.equal(registered.size, 0);
    assert.equal(injections.length, before);
    assert.deepEqual(hello, { arm: false });
  });
  server.features = null;
}

{
  // The view origin, known as Start comes or learnt as it waits, is left out
  // of the agent's registration with the server's own origin.
  const VIEW = 'https://view.example.test:8443';
  server.features = ['policy', 'events'];
  server.viewOrigin = VIEW;
  storage.record = ACTIONS;
  const excludedAfter = async (features) => {
    if (features) storage.serverFeatures = features;
    else delete storage.serverFeatures;
    await send({ type: 'start', label: 'agent-view-origin', project: 'blog' });
    const excluded = registered.get('netcapture-page')?.excludeMatches;
    await stopAndDrain();
    return excluded;
  };
  const known = await excludedAfter({ serverBase: storage.serverBase, features: server.features, maxChunkBytes: null, viewOrigin: VIEW, at: Date.now() });
  const learnt = await excludedAfter(null);
  server.viewOrigin = null;
  delete storage.record;
  delete storage.serverFeatures;
  const both = ['https://netcapture.example.test/*', `${VIEW}/*`];
  check("the agent is registered off the view origin as well as the server's, whether Start knew it or waited to learn it", () => {
    assert.deepEqual(known, both);
    assert.deepEqual(learnt, both);
  });
}

{
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  storage.pageIgnore = ['.account', '#billing'];
  tabs[0].title = 'Example Domain';
  const wasActive = tabs.map((t) => t.active);
  tabs.forEach((t) => (t.active = t.id === 7));
  const injected = injections.length;
  const messaged = tabMessages.length;
  const capture = await send({ type: 'start', label: 'agent', project: 'blog' });
  const { captureId } = capture;
  const script = registered.get('netcapture-page');
  await until(() => injections.length >= injected + 2, 'the agent injected into the attached tabs');
  const atStart = injections.slice(injected);
  const rechecks = tabMessages.slice(messaged).filter((m) => m.msg.t === 'recheck');

  check('Start registers the agent for every frame of every page, in an isolated world, but the server', () =>
    assert.deepEqual(script, {
      id: 'netcapture-page',
      js: AGENT_FILES,
      matches: ['<all_urls>'],
      excludeMatches: ['https://netcapture.example.test/*'],
      allFrames: true,
      matchOriginAsFallback: true,
      runAt: 'document_start',
      world: 'ISOLATED',
      persistAcrossSessions: false,
    }));
  check('and injects it into every frame of the tabs attached, and asks the agents there to say hello', () => {
    assert.deepEqual(
      atStart.map((i) => [i.target.tabId, i.target.allFrames, i.files, i.injectImmediately]).sort(),
      [
        [7, true, AGENT_FILES, true],
        [9, true, AGENT_FILES, true],
      ],
    );
    assert.deepEqual([...new Set(rechecks.map((m) => m.tabId))].sort(), [7, 9]);
  });

  const top = await helloFrom(contentScript());
  const frame = await helloFrom(contentScript({ frameId: 3, url: 'https://pay.example.test/card', tabUrl: 'https://example.com/' }));
  const blank = await helloFrom(contentScript({ frameId: 4, url: 'about:blank', origin: 'https://example.com', tabUrl: 'https://example.com/' }));
  const serverFrame = await helloFrom(contentScript({ frameId: 5, url: 'https://netcapture.example.test/captures', tabUrl: 'https://example.com/' }));
  const serverBlank = await helloFrom(contentScript({ frameId: 6, url: 'about:blank', origin: 'https://netcapture.example.test', tabUrl: 'https://example.com/' }));
  const serverData = await helloFrom(contentScript({ frameId: 12, url: 'data:text/html,x', origin: 'null', tabUrl: 'https://example.com/' }), { parent: 'https://netcapture.example.test' });
  const unattached = await helloFrom(contentScript({ tabId: 77, url: 'https://example.com/' }));
  const offSite = await helloFrom(contentScript({ tabId: 9, url: 'https://shop.example.org/', tabUrl: 'https://shop.example.org/' }));
  const prerendering = await helloFrom(contentScript(), { prerendering: true });
  check('an agent arms in a tab the capture records, on the sites, in its top frame and in frames of other sites, with what never to describe', () => {
    assert.deepEqual(top, { arm: true, boot: top.boot, policy: { actions: true, outlines: false, snapshots: false, maskCredentials: true }, ignore: ['.account', '#billing'] });
    assert.match(top.boot, /^[0-9a-z]{6}$/);
    assert.equal(frame.arm, true);
    assert.equal(blank.arm, true);
  });
  check("never in a frame of the netcapture server, by its URL, its origin or, opaque, its parent's, a tab not recorded, another site, or a prerender", () =>
    assert.deepEqual([serverFrame, serverBlank, serverData, unattached, offSite, prerendering], Array(6).fill({ arm: false })));

  // Frames inside an element never described: the top frame's frame 1 is,
  // and frame 2 of its frame 0, which is of another origin.
  frameAnswers.reports = () => [
    { frameId: 0, result: { path: [], ignored: [1] } },
    { frameId: 3, result: { path: [0], ignored: [2] } },
    { frameId: 8, result: { path: [1], ignored: [] } },
  ];
  const queried = frameQueries.length;
  const subframe = (frameId, path) => helloFrom(contentScript({ frameId, url: 'https://chat.example.test/', tabUrl: 'https://example.com/' }), { path });
  const [inIgnored, beside, deeper, below, unknown, topAgain] = [
    await subframe(8, [1]),
    await subframe(3, [0]),
    await subframe(9, [0, 2]),
    await subframe(10, [1, 0]),
    await subframe(11, [4, 0]),
    await helloFrom(contentScript()),
  ];
  const queries = frameQueries.slice(queried);
  check("a frame inside an element never described, in its parent's page or one above, is armed to describe nothing", () => {
    assert.deepEqual([inIgnored, deeper, below].map((a) => [a.arm, a.frameIgnored]), Array(3).fill([true, true]));
    assert.equal(beside.arm, true);
    assert.equal('frameIgnored' in beside, false);
  });
  check('so is one below a frame that does not answer, and the top frame is not asked about', () => {
    assert.deepEqual([unknown.arm, unknown.frameIgnored], [true, true]);
    assert.equal('frameIgnored' in topAgain, false);
    assert.deepEqual(queries, Array(5).fill({ tabId: 7, allFrames: true, args: [['.account', '#billing']] }));
  });
  frameAnswers.reports = () => [];
  const unanswered = await subframe(3, [0]);
  check('and every frame is, when no frame of the tab answers', () => assert.equal(unanswered.frameIgnored, true));
  frameAnswers.reports = () => [{ frameId: 0, result: { path: [], ignored: [] } }];

  // A content script may say hello, and nothing else.
  const stopped = await new Promise((resolve) => {
    const answered = listeners.message({ type: 'stop' }, contentScript(), resolve);
    if (answered !== true) resolve('no answer');
  });
  const still = await send({ type: 'status' });
  check("a content script's other messages are not answered, nor acted on", () => {
    assert.equal(stopped, 'no answer');
    assert.equal(still.recording, true);
  });
  // The popup in a tab of its own is the extension's page, not a content script.
  const popupInTab = await new Promise((resolve) => listeners.message({ type: 'status' }, { id: EXTENSION_ID, tab: { id: 60 }, url: chrome.runtime.getURL('popup.html') }, resolve));
  check('an extension page in a tab is answered as the popup', () => assert.equal(popupInTab.captureId, captureId));

  // An armed agent's port.
  const port = await agentPortFrom(contentScript());
  const t = Date.now() - 40;
  port.post({ t: 'acts', items: [{ kind: 'click', at: t, button: 0, count: 1, x: 12, y: 30, target: SAVE_BUTTON }] });
  const click = await eventSeen(captureId, (e) => e.kind === 'click', 'the click');
  const refusedPort = await agentPortFrom(contentScript({ tabId: 77 }));
  check('a port says hello again and is armed; what it sends is recorded as events', () => {
    assert.deepEqual(port.sent[0], { t: 'arm', arm: true, boot: top.boot, policy: { actions: true, outlines: false, snapshots: false, maskCredentials: true }, ignore: ['.account', '#billing'] });
    assert.deepEqual(
      [click.tab, click.top, click.url, click.t, click.button, click.count, click.role, click.name, click.detail?.target],
      [7, true, 'https://example.com/', t, 0, 1, 'button', 'Save', SAVE_BUTTON],
    );
  });
  check('a port from a tab not recorded is told to disarm, and let go', () => {
    assert.deepEqual(refusedPort.sent, [{ t: 'disarm' }]);
    assert.equal(refusedPort.disconnected, true);
  });

  // What the agent reports of a field being edited: a one-time code, which
  // the page then sends under a name that says nothing of it.
  const CODE = '834291';
  port.post({ t: 'live', items: [{ f: 'q1w2e3:4', v: CODE, r: 'one-time-code', c: true, at: Date.now() }] });
  refusedPort.post({ t: 'live', items: [{ f: 'q1w2e3:5', v: 'from-a-tab-not-recorded', r: 'password', at: Date.now() }] });
  port.post({ t: 'acts', items: [{ kind: 'input', at: Date.now(), state: 'commit', f: 'q1w2e3:4', value: { masked: 'one-time-code' }, target: { role: 'textbox', name: 'Code', tag: 'input' } }] });
  const codeCommit = await eventSeen(captureId, (e) => e.kind === 'input', 'the commit');
  bodies.verify1 = '{"ok":true}';
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'verify1',
    // Sent after the code was committed, as a request that carries it is.
    wallTime: Date.now() / 1000 + 0.05,
    timestamp: 1000,
    type: 'Fetch',
    request: { url: `https://example.com/api/verify?c=${CODE}`, method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: `{"code":"${CODE}","other":"from-a-tab-not-recorded"}`, hasPostData: true },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'verify1', type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'verify1', timestamp: 1000.1, encodedDataLength: 11 });
  let verify = null;
  for (const deadline = Date.now() + 5000; !verify; await new Promise((resolve) => setTimeout(resolve, 2))) {
    if (Date.now() > deadline) throw new Error('the verify request was not stored within 5 s');
    const isVerify = (e) => e.request.url.startsWith('https://example.com/api/verify');
    verify = (await store.readAll(captureId)).entries.find(isVerify) ?? chunks(captureId).flatMap((c) => c.entries ?? []).find(isVerify) ?? null;
  }
  check("a value an armed agent reports for a credential field is masked wherever the page sends it, before the entry is stored; a refused port's are not taken", () => {
    assert.equal(verify.request.url, 'https://example.com/api/verify?c=%5Bmasked%3Aone-time-code%5D');
    assert.equal(verify.request.postData.text, '{"code":"[masked:one-time-code]","other":"from-a-tab-not-recorded"}');
  });
  await eventSeen(captureId, (e) => e.kind === 'link' && e.at === 'body:$.code', 'the link of the code to the body that sent it');
  const allEvents = [...sentEvents(captureId), ...(await queuedEvents(captureId))];
  check('a live value is never an event, and is in none', () => {
    assert.equal(allEvents.some((e) => !['session', 'navigate', 'click', 'input', 'tab', 'link'].includes(e.kind)), false, JSON.stringify(allEvents.map((e) => e.kind)));
    assert.equal(JSON.stringify(allEvents).includes(CODE), false);
  });
  check('the commit is linked to where the request sent the code, in its query and its body, as masked, by its request id', () => {
    const made = allEvents.filter((e) => e.kind === 'link').map((e) => [e.e, e.req, e.at, e.match, e.masked, e.tab]);
    assert.deepEqual(made, [
      [codeCommit.id, 'verify1', 'query:c', 'exact', 'one-time-code', 7],
      [codeCommit.id, 'verify1', 'body:$.code', 'exact', 'one-time-code', 7],
    ]);
  });

  // A page that sends a one-time code the moment its last digit is typed:
  // its agent sent the value first, but the debugger's reports of the frame
  // and of the request that carry it reach the worker before the port
  // delivers it. Both wait for the agent's answer to a sync, which the port
  // delivers after the value; meanwhile nothing of them is stored.
  const LATE = '831758';
  const stored = async () => [...(await store.readAll(captureId)).entries, ...chunks(captureId).flatMap((c) => c.entries ?? [])];
  const isLate = (e) => e.request.url === 'wss://example.com/live' || e.request.url === 'https://example.com/api/sink?late';
  port.holdSyncs = true;
  listeners.debuggerEvent({ tabId: 7 }, 'Network.webSocketCreated', { requestId: 'late.ws', url: 'wss://example.com/live' });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.webSocketWillSendHandshakeRequest', { requestId: 'late.ws', timestamp: 1500, wallTime: 1_756_000_500, request: { headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.webSocketFrameSent', { requestId: 'late.ws', timestamp: 1500.1, response: { opcode: 1, payloadData: `{"code":"${LATE}"}` } });
  bodies.late1 = 'ok';
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'late1',
    wallTime: 1_756_000_500,
    timestamp: 1500,
    type: 'Fetch',
    request: { url: 'https://example.com/api/sink?late', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: `{"code":"${LATE}"}`, hasPostData: true },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'late1', type: 'Fetch', response: { status: 200, mimeType: 'text/plain', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'late1', timestamp: 1500.2, encodedDataLength: 2 });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.webSocketClosed', { requestId: 'late.ws', timestamp: 1500.3 });
  // Time for both to be stored, were they not waiting: the body takes 20 ms.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const storedWhileWaiting = (await stored()).filter(isLate);
  const syncsAsked = port.heldSyncs.length;
  port.post({ t: 'live', items: [{ f: 'q1w2e3:6', v: LATE, r: 'one-time-code', at: Date.now() }] });
  port.answerSyncs();
  let late = [];
  // The socket's handshake entry and its segment, and the request.
  for (const deadline = Date.now() + 5000; late.length < 3; await new Promise((resolve) => setTimeout(resolve, 2))) {
    if (Date.now() > deadline) throw new Error('the frame and the request were not stored within 5 s');
    late = (await stored()).filter(isLate);
  }
  const lateSocket = late.find((e) => e._resourceType === 'WebSocket' && e._segment === 1);
  const lateRequest = late.find((e) => e._resourceType !== 'WebSocket');
  check('a frame and a request that reach the worker before the value they carry wait for the agent to sync, and nothing of them is stored meanwhile', () => {
    assert.deepEqual(storedWhileWaiting, []);
    assert.ok(syncsAsked >= 1, String(syncsAsked));
  });
  check('then both are masked by that value, and it is nowhere in what was stored', () => {
    assert.deepEqual(lateSocket._webSocketMessages.map((m) => m.data), ['{"code":"[masked:one-time-code]"}']);
    assert.equal(lateRequest.request.postData.text, '{"code":"[masked:one-time-code]"}');
    assert.equal(JSON.stringify(late).includes(LATE), false);
  });

  // Chrome detaches tab 9, as when it gains another extension's frame, and
  // attaches it again a moment later. Its agent's port stays bound: what it
  // sends meanwhile is not recorded, and what it sends after is.
  const port9 = await agentPortFrom(contentScript({ tabId: 9, url: 'https://example.com/other' }));
  const beforeDetach = injections.length;
  held.delete(9);
  listeners.debuggerDetach({ tabId: 9 }, 'target_closed');
  port9.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), target: { role: 'button', name: 'While detached' } }] });
  await until(() => injections.slice(beforeDetach).some((i) => i.target.tabId === 9), 'tab 9 attached again');
  port9.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), target: { role: 'button', name: 'Attached again' } }] });
  await eventSeen(captureId, (e) => e.kind === 'click' && e.name === 'Attached again', 'the click once tab 9 was attached again');
  check('a port stays bound while Chrome attaches its tab again, and what its agent sends is recorded once it is', () => assert.equal(port9.disconnected, false));

  // The person turns down tab 9's debugging banner, as a click its agent
  // sent before the port was let go is still to be handled.
  const beforeRefusal = tabMessages.length;
  held.delete(9);
  listeners.debuggerDetach({ tabId: 9 }, 'canceled_by_user');
  port9.deliver({ t: 'acts', items: [{ kind: 'click', at: Date.now(), target: { role: 'button', name: 'After refusal' } }] });
  const again9 = await helloFrom(contentScript({ tabId: 9, url: 'https://example.com/other' }));
  check("a tab whose banner was turned down has its agents disarmed, over their ports and by message, and they arm no more", () => {
    assert.deepEqual(port9.sent.at(-1), { t: 'disarm' });
    assert.equal(port9.disconnected, true);
    assert.ok(tabMessages.slice(beforeRefusal).some((m) => m.tabId === 9 && m.msg.t === 'disarm'));
    assert.deepEqual(again9, { arm: false });
  });

  // Tab 7's page leaves the sites.
  const beforeLeave = tabMessages.length;
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'AWAY', url: 'https://shop.example.org/' }, type: 'Navigation' });
  await until(() => tabMessages.slice(beforeLeave).some((m) => m.tabId === 7 && m.msg.t === 'disarm'), "tab 7's agents disarmed");
  check("a tab whose page leaves the sites has its agents disarmed", () => {
    assert.deepEqual(port.sent.at(-1), { t: 'disarm' });
  });
  // A click its agent sent from the page before, before the port was let
  // go, handled while the tab shows the other site.
  port.deliver({ t: 'acts', items: [{ kind: 'click', at: Date.now(), url: 'https://example.com/', target: { role: 'button', name: 'Off the sites' } }] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'BACK', url: 'https://example.com/back' }, type: 'Navigation' });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.domContentEventFired', { timestamp: 3 });
  await eventSeen(captureId, (e) => e.kind === 'navigate' && e.url === 'https://example.com/back', 'the way back');

  // Stop: the armed agents hand over what they hold, are disarmed, and the script is unregistered.
  const last = await agentPortFrom(contentScript({ url: 'https://example.com/back' }));
  last.postMessage = ((original) => (msg) => {
    original(msg);
    if (msg.t === 'final') {
      last.post({ t: 'acts', items: [{ kind: 'scroll', at: Date.now(), x: 0, y: 900, maxY: 3000, target: { role: 'document' } }] });
      last.post({ t: 'flushed' });
      last.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), target: { role: 'button', name: 'After flushed' } }] });
    }
  })(last.postMessage);
  const beforeStop = tabMessages.length;
  await stopAndDrain();
  const afterStop = await helloFrom(contentScript({ url: 'https://example.com/back' }));
  const sent = sentEvents(captureId);
  check('Stop asks the armed agents for what they hold, records it, and then nothing more', () => {
    assert.ok(last.sent.some((m) => m.t === 'final'));
    assert.ok(sent.some((e) => e.kind === 'scroll' && e.y === 900), JSON.stringify(sent.map((e) => e.kind)));
    assert.ok(!sent.some((e) => e.name === 'After flushed'));
  });
  check('then disarms them, unregisters the script, and arms none after', () => {
    assert.deepEqual(last.sent.at(-1), { t: 'disarm' });
    assert.equal(last.disconnected, true);
    assert.ok(tabMessages.slice(beforeStop).some((m) => m.tabId === 7 && m.msg.t === 'disarm'));
    assert.equal(registered.size, 0);
    assert.deepEqual(afterStop, { arm: false });
  });
  check('nothing an agent sends is recorded while Chrome attaches its tab again, nor once its banner was turned down or its page left the sites', () =>
    assert.deepEqual(sent.filter((e) => e.kind === 'click').map((e) => [e.tab, e.name]), [
      [7, 'Save'],
      [9, 'Attached again'],
    ]));
  check('the policy counts the selectors never described', () => assert.equal(capture.policy.pageIgnore, 2));
  delete storage.pageIgnore;
  tabs.forEach((t, i) => (t.active = wasActive[i]));
  delete tabs[0].title;
  tabs[0].url = 'https://example.com/';
  storage.record = null;
  server.features = null;
}

{
  // A worker restart while the agent records: the new worker registers the
  // script again and injects it into the tabs it takes over, and an agent
  // whose port dropped reconnects, and is armed once the resume is done.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'agent-restart', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const oldPort = await agentPortFrom(contentScript());
  const injected = injections.length;
  // The script as an extension reload leaves it: gone.
  registered.clear();
  const handshakes = server.handshakes;
  await import('../background.js?agent-restart');
  oldPort.drop();
  // The agent reconnects at once, while the new worker is still resuming.
  const reconnected = fakePort('netcapture-page', contentScript());
  listeners.connect(reconnected);
  reconnected.post({ t: 'hello', url: 'https://example.com/', top: true, path: [], prerendering: false });
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await until(() => reconnected.sent.length > 0, 'the answer to the reconnected port');
  await until(() => injections.length >= injected + 2, 'the agent injected again');
  reconnected.post({ t: 'acts', items: [{ kind: 'key', at: Date.now(), key: 'Enter', mods: [], target: { role: 'textbox', name: 'Search' } }] });
  const key = await eventSeen(captureId, (e) => e.kind === 'key', 'the key after the restart');
  const queried = frameQueries.length;
  const frameArmed = await helloFrom(contentScript({ frameId: 3, url: 'https://chat.example.test/', tabUrl: 'https://example.com/' }), { path: [0] });
  check('with nothing never described, no frame is asked about the frames below it', () => {
    assert.equal(frameQueries.length, queried);
    assert.deepEqual([frameArmed.arm, 'frameIgnored' in frameArmed], [true, false]);
  });
  const script = registered.get('netcapture-page');
  // The person closes tab 9, which the restarted worker took over without
  // the debugger reporting its page.
  const nine = tabs.splice(tabs.findIndex((t) => t.id === 9), 1)[0];
  held.delete(9);
  listeners.tabRemoved(9);
  const closed = await eventSeen(captureId, (e) => e.kind === 'tab' && e.what === 'closed', 'tab 9 closed after the restart');
  await stopAndDrain();
  tabs.push(nine);
  const session = sentEvents(captureId).find((e) => e.kind === 'session' && e.resumed);
  check('a restarted worker registers the agent again and injects it into the tabs it takes over', () => {
    assert.deepEqual(script?.js, AGENT_FILES);
    assert.deepEqual(injections.slice(injected).map((i) => i.target.tabId).sort(), [7, 9]);
  });
  check('a tab it took over on the sites is recorded as closed, with the URL it showed', () => assert.deepEqual([closed.tab, closed.url], [9, 'https://example.com/other']));
  check('an agent that reconnects meanwhile is armed once the capture has resumed, with the new boot, and recorded', () => {
    assert.equal(reconnected.sent[0].t, 'arm');
    assert.equal(reconnected.sent[0].boot, session.boot);
    assert.equal(key.id.split('.')[0], session.boot);
  });
  storage.record = null;
  server.features = null;
}

{
  // A worker restart while an agent holds actions, with tab 7 slow to answer
  // when the new worker attaches it again: the agent reconnects as soon as
  // the new worker records, before the tab is attached, and waits for that,
  // rather than being told to disarm, which would drop what it held. So
  // does a frame's first hello.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'agent-adopt', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const oldPort = await agentPortFrom(contentScript());
  slowEnable.add(7);
  await import('../background.js?agent-adopt');
  oldPort.drop();
  await until(() => [...waiting].some((call) => call.tabId === 7), "the new worker's Network.enable on tab 7");
  const reconnected = fakePort('netcapture-page', contentScript());
  listeners.connect(reconnected);
  reconnected.post({ t: 'hello', url: 'https://example.com/', top: true, path: [], prerendering: false });
  const frameHello = helloFrom(contentScript({ frameId: 3, url: 'https://chat.example.test/', tabUrl: 'https://example.com/' }), { path: [0] });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const meanwhile = structuredClone(reconnected.sent);
  unblock(7);
  await until(() => reconnected.sent.length > 0, 'the answer once tab 7 is attached');
  const frameAnswer = await frameHello;
  reconnected.post({ t: 'acts', items: [{ kind: 'click', at: Date.now() - 2000, target: SAVE_BUTTON }] });
  const click = await eventSeen(captureId, (e) => e.kind === 'click' && e.name === 'Save', 'the held click');
  const letGo = reconnected.disconnected;
  await stopAndDrain();
  check('an agent reconnecting while its tab is attached again waits for it, and is armed, not told to disarm', () => {
    assert.deepEqual(meanwhile, []);
    assert.equal(reconnected.sent[0].t, 'arm');
    assert.equal(letGo, false);
    assert.equal(click.tab, 7);
  });
  check("and so does a frame's first hello", () => assert.equal(frameAnswer.arm, true));
  storage.record = null;
  server.features = null;
}

{
  // What a page sends is masked once the agents have synced: every agent of
  // the capture, whose values mask every tab, and those on their way to
  // being armed, which hold what they record until they are.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  storage.pageIgnore = ['.private'];
  const capture = await send({ type: 'start', label: 'agent-sync', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const stored = async () => [...(await store.readAll(captureId)).entries, ...chunks(captureId).flatMap((c) => c.entries ?? [])];
  const storedAt = async (url) => {
    for (const deadline = Date.now() + 5000; ; await new Promise((resolve) => setTimeout(resolve, 2))) {
      const found = (await stored()).find((e) => e.request.url === url);
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`${url} was not stored within 5 s`);
    }
  };
  /** What is stored of `url` in time for it to be, were it not waiting: its body takes 20 ms. */
  const storedSoon = async (url) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return (await stored()).filter((e) => e.request.url === url);
  };
  /** A POST of `body` by tab 7's page, as the debugger reports it, start to end. */
  const posted = (id, url, body) => {
    bodies[id] = 'ok';
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_756_001_000,
      timestamp: 2000,
      type: 'Fetch',
      request: { url, method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: body, hasPostData: true },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'text/plain', headers: {} } });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 2000.1, encodedDataLength: 2 });
  };
  /** An agent's port that sends `items` as live values once it is armed, as an agent sends what it held. */
  const holding = (sender, items) => {
    const port = fakePort('netcapture-page', sender);
    const postMessage = port.postMessage;
    port.postMessage = (msg) => {
      postMessage(msg);
      if (msg?.t === 'arm') port.post({ t: 'live', items });
    };
    return port;
  };
  const MASKED = '{"code":"[masked:one-time-code]"}';

  // A verification popup, tab 9: the code typed there, which the page of
  // tab 7, its opener, sends.
  const opener = await agentPortFrom(contentScript());
  const popup = await agentPortFrom(contentScript({ tabId: 9, url: 'https://example.com/other' }));
  const POPUP_CODE = '582913';
  const CROSS = 'https://example.com/api/sink?cross';
  popup.holdSyncs = true;
  posted('cross1', CROSS, `{"code":"${POPUP_CODE}"}`);
  const crossMeanwhile = await storedSoon(CROSS);
  const popupAsked = popup.heldSyncs.length;
  popup.post({ t: 'live', items: [{ f: 'q1w2e3:7', v: POPUP_CODE, r: 'one-time-code', at: Date.now() }] });
  popup.answerSyncs();
  const cross = await storedAt(CROSS);
  check("what one tab's page sends waits for the agents of every tab, and is masked by a value typed in another", () => {
    assert.deepEqual(crossMeanwhile, []);
    assert.ok(popupAsked >= 1 && opener.sent.some((m) => m.t === 'sync'), String(popupAsked));
    assert.equal(cross.request.postData.text, MASKED);
  });

  // A frame's first hello, answered once the tab's frames have said which
  // of theirs are never described: a code pasted into it meanwhile, which
  // the agent holds until its port is armed, and which the page sends.
  let framesAnswer;
  frameAnswers.reports = () =>
    new Promise((resolve) => {
      framesAnswer = () => resolve([{ frameId: 0, result: { path: [], ignored: [] } }]);
    });
  const card = contentScript({ frameId: 3, url: 'https://pay.example.test/card', tabUrl: 'https://example.com/' });
  const helloAnswered = helloFrom(card, { path: [0] });
  const FRAME_CODE = '604127';
  const PENDING = 'https://example.com/api/sink?pending';
  posted('pending1', PENDING, `{"code":"${FRAME_CODE}"}`);
  const pendingMeanwhile = await storedSoon(PENDING);
  frameAnswers.reports = () => [{ frameId: 0, result: { path: [], ignored: [] } }];
  framesAnswer();
  const armed = await helloAnswered;
  // Armed, it connects its port at once, says hello again, and sends what it held once that is armed too.
  const cardPort = holding(card, [{ f: 'z9y8x7:2', v: FRAME_CODE, r: 'one-time-code', at: Date.now() }]);
  listeners.connect(cardPort);
  cardPort.post({ t: 'hello', url: card.url, top: false, path: [0], prerendering: false });
  const pending = await storedAt(PENDING);
  check('a request waits for an agent on its way to being armed, as a frame whose first hello is being answered, and is masked by what it held', () => {
    assert.deepEqual(pendingMeanwhile, []);
    assert.deepEqual([armed.arm, cardPort.sent[0]?.t], [true, 'arm']);
    assert.ok(cardPort.sent.some((m) => m.t === 'sync'));
    assert.equal(pending.request.postData.text, MASKED);
  });

  // The worker restarts, and tab 7 is slow to be attached again, as with a
  // dialog open. The armed agents' ports went with the old worker; the new
  // one asks them back at once. What tab 7's page sends meanwhile, which
  // the debugger reports, since its session outlives the worker, waits for
  // the agent to be armed again and hand over what it held.
  const RESUME_CODE = '739204';
  const RESUMED = 'https://example.com/api/sink?resumed';
  const messaged = tabMessages.length;
  const injected = injections.length;
  slowEnable.add(7);
  await import('../background.js?agent-sync');
  for (const port of [opener, popup, cardPort]) port.drop();
  await until(() => [...waiting].some((call) => call.tabId === 7), "the new worker's Network.enable on tab 7");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const recalled = tabMessages.slice(messaged).filter((m) => m.msg.t === 'recheck' && m.tabId === 7).length;
  const injectedMeanwhile = injections.slice(injected).filter((i) => i.target.tabId === 7).length;
  const back = holding(contentScript(), [{ f: 'q1w2e3:9', v: RESUME_CODE, r: 'one-time-code', at: Date.now() }]);
  listeners.connect(back);
  back.post({ t: 'hello', url: 'https://example.com/', top: true, path: [], prerendering: false });
  posted('resume1', RESUMED, `{"code":"${RESUME_CODE}"}`);
  const resumedMeanwhile = await storedSoon(RESUMED);
  unblock(7);
  const resumed = await storedAt(RESUMED);
  await stopAndDrain();
  check('after a worker restart, the agents of the tabs the capture takes over are asked to reconnect before those are attached again', () =>
    assert.deepEqual([recalled > 0, injectedMeanwhile], [true, 0]));
  check('and what a page sends before its agent is armed again waits for it, and is masked by what it held', () => {
    assert.deepEqual(resumedMeanwhile, []);
    assert.equal(back.sent[0]?.t, 'arm');
    assert.equal(resumed.request.postData.text, MASKED);
  });
  frameAnswers.reports = () => [{ frameId: 0, result: { path: [], ignored: [] } }];
  delete storage.pageIgnore;
  storage.record = null;
  server.features = null;
}

{
  // A password typed into a field cut inside an emoji: half of it, a lone
  // surrogate, which the agent reports as it is and the page sends as
  // U+FFFD. While it was a live value, masking threw: the page's actions
  // and requests were lost, and a Stop with a request still in flight
  // failed, leaving the capture stopping.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const { captureId } = await send({ type: 'start', label: 'lone-surrogate', project: 'blog' });
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const TYPED = 'hunter\ud83d2-pw';
  const SENT = encodeURIComponent(TYPED.toWellFormed());
  const port = await agentPortFrom(contentScript());
  port.post({ t: 'live', items: [{ f: 'q1w2e3:21', v: TYPED, r: 'password', c: true, at: Date.now() }] });
  port.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), button: 0, count: 1, target: SAVE_BUTTON }] });
  const click = await eventSeen(captureId, (e) => e.kind === 'click', 'the click').catch(() => null);
  const stored = async () => [...(await store.readAll(captureId)).entries, ...chunks(captureId).flatMap((c) => c.entries ?? [])];
  bodies.lone1 = 'ok';
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'lone1',
    wallTime: Date.now() / 1000 + 0.05,
    timestamp: 3000,
    type: 'Fetch',
    request: { url: 'https://example.com/api/session', method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, postData: `user=ada&k=${SENT}`, hasPostData: true },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'lone1', type: 'Fetch', response: { status: 200, mimeType: 'text/plain', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'lone1', timestamp: 3000.1, encodedDataLength: 2 });
  let finished = null;
  for (const deadline = Date.now() + 2000; !finished && Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 2))) {
    finished = (await stored()).find((e) => e._requestId === 'lone1') ?? null;
  }
  // Still in flight when Stop is clicked.
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'lone2',
    wallTime: Date.now() / 1000,
    timestamp: 3001,
    type: 'Fetch',
    request: { url: `https://example.com/api/slow?k=${SENT}`, method: 'GET', headers: {} },
  });
  const stopped = await send({ type: 'stop' });
  // Stopped again when that failed, so that the checks after this one start from no capture.
  if (stopped.error) await send({ type: 'stop' });
  await drained(captureId);
  const uploaded = chunks(captureId).flatMap((c) => c.entries ?? []);
  check("a typed value with a lone surrogate: the page's actions and requests are recorded", () => {
    assert.equal(click?.name, 'Save');
    assert.ok(finished, 'the request was not stored');
  });
  check('and Stop stops, with a request still in flight', () => assert.deepEqual([stopped.error, stopped.recording, stopped.stopping], [undefined, false, false]));
  check('and it is masked where the page sends it as U+FFFD, in a request and in one still in flight at Stop', () => {
    const byId = (id) => uploaded.find((e) => e._requestId === id);
    assert.equal(byId('lone1')?.request.postData.text, 'user=ada&k=%5Bmasked%3Apassword%5D');
    assert.equal(byId('lone2')?.request.url, 'https://example.com/api/slow?k=%5Bmasked%3Apassword%5D');
    assert.equal(JSON.stringify(uploaded).includes(SENT), false);
  });
  storage.record = null;
  server.features = null;
}

{
  // A single-page app that loads at a sign-in view the exclude filter leaves
  // out, and moves on to its dashboard within the same document: its top
  // frame's agent, turned away at the load, is asked to say hello again,
  // and is armed at the dashboard.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  storage.excludeUrls = ['/sign-in'];
  const capture = await send({ type: 'start', label: 'agent-enter', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const SIGN_IN = 'https://example.com/sign-in';
  const DASHBOARD = 'https://example.com/dashboard';
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'SIGN', url: SIGN_IN }, type: 'Navigation' });
  const atSignIn = await helloFrom(contentScript({ url: SIGN_IN }));
  const before = tabMessages.length;
  listeners.debuggerEvent({ tabId: 7 }, 'Page.navigatedWithinDocument', { frameId: 'F7', url: DASHBOARD, navigationType: 'historyApi' });
  await until(() => tabMessages.slice(before).some((m) => m.tabId === 7 && m.msg.t === 'recheck'), 'the agents of tab 7 asked to say hello again');
  // Chrome names the sender by the URL its document was created at, the
  // sign-in view: the agent says where it is now.
  const movedOn = contentScript({ url: SIGN_IN, tabUrl: DASHBOARD });
  const atDashboard = await helloFrom(movedOn, { url: DASHBOARD });
  const elsewhere = await helloFrom(movedOn, { url: 'https://shop.example.org/dashboard' });
  const port = fakePort('netcapture-page', movedOn);
  listeners.connect(port);
  port.post({ t: 'hello', url: DASHBOARD, top: true, path: [], prerendering: false });
  await until(() => port.sent.length > 0, 'the answer to the port hello');
  port.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), url: DASHBOARD, target: SAVE_BUTTON }] });
  const click = await eventSeen(captureId, (e) => e.kind === 'click', 'the click at the dashboard');
  listeners.debuggerEvent({ tabId: 7 }, 'Page.navigatedWithinDocument', { frameId: 'F7', url: `${DASHBOARD}/posts`, navigationType: 'historyApi' });
  await eventSeen(captureId, (e) => e.kind === 'navigate' && e.url === `${DASHBOARD}/posts`, 'the route on from the dashboard');
  const rechecks = tabMessages.slice(before).filter((m) => m.msg.t === 'recheck');
  await stopAndDrain();
  check('an agent turned away at a view left out is asked to say hello again once its page moves on to one recorded, and is armed there', () => {
    assert.deepEqual([atSignIn.arm, atDashboard.arm, port.sent[0].t], [false, true, 'arm']);
    assert.deepEqual(rechecks.map((m) => m.tabId), [7]);
    assert.deepEqual([click.url, click.name], [DASHBOARD, 'Save']);
  });
  check('by the URL it says it is at, only when that is of the origin of the one Chrome names it by', () => assert.equal(elsewhere.arm, false));
  delete storage.excludeUrls;
  storage.record = null;
  server.features = null;
}

{
  // Standard: Actions and Outlines. Agents are armed to take outlines, which
  // their ports send, and a route has the top frame's agent told; Snapshot
  // now marks the moment and asks the tab's agents; Stop waits longer for
  // their last outlines.
  server.features = ['policy', 'events'];
  storage.record = { ...ACTIONS, preset: 'standard', outlines: true };
  const wasActive = tabs.map((tab) => tab.active);
  tabs.forEach((tab) => (tab.active = tab.id === 7));
  const capture = await send({ type: 'start', label: 'outlines', project: 'blog' });
  const { captureId } = capture;
  const top = await helloFrom(contentScript());
  const port = await agentPortFrom(contentScript());
  const t = Date.now() - 30;
  port.post({ t: 'acts', items: [{ kind: 'click', at: t - 10, button: 0, count: 1, a: 'ab12cd:1', target: SAVE_BUTTON }] });
  port.post({ t: 'outline', item: { at: t, url: 'https://example.com/', reason: 'action', of: 'ab12cd:1', title: 'Example', viewport: { w: 800, h: 600, dpr: 1, x: 0, y: 0 }, total: 12, nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'button', name: 'Save' }] } });
  const outline = await eventSeen(captureId, (e) => e.kind === 'outline', 'the outline');
  const click = (await queuedEvents(captureId)).concat(sentEvents(captureId)).find((e) => e.kind === 'click');
  const before = tabMessages.length;
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'OUT', url: 'https://example.com/' }, type: 'Navigation' });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.navigatedWithinDocument', { frameId: 'F7', url: 'https://example.com/#/cart', navigationType: 'fragment' });
  await until(() => tabMessages.slice(before).some((m) => m.msg.t === 'route'), 'the route told to the top frame');
  const route = tabMessages.slice(before).find((m) => m.msg.t === 'route');
  const asked = tabMessages.length;
  const snapped = await send({ type: 'snapshot', text: 'cart' });
  const snapshotAsk = tabMessages.slice(asked).find((m) => m.msg.t === 'outline');
  const mark = await eventSeen(captureId, (e) => e.kind === 'mark' && e.text === 'cart', 'the mark of Snapshot now');
  // Snapshot now over a tab the capture does not record: nothing to outline.
  tabs.forEach((tab) => (tab.active = false));
  tabs.push({ id: 41, active: true, url: 'https://example.com/elsewhere' });
  const unasked = tabMessages.length;
  const notRecorded = await send({ type: 'snapshot', text: 'elsewhere' });
  tabs.pop();
  tabs.forEach((tab) => (tab.active = tab.id === 7));
  const askedElsewhere = tabMessages.slice(unasked).filter((m) => m.msg.t === 'outline');
  // Stop: the agent answers final with its last outline after a second, which Stop waits for.
  let finalAt = null;
  const answer = port.postMessage;
  port.postMessage = (msg) => {
    answer(msg);
    if (msg?.t !== 'final') return;
    finalAt = Date.now();
    setTimeout(() => {
      port.post({ t: 'outline', item: { at: Date.now(), url: 'https://example.com/#/cart', reason: 'stop', title: 'Example', viewport: { w: 800, h: 600, dpr: 1, x: 0, y: 0 }, total: 12, nodes: [{ d: 0, role: 'main' }] } });
      port.post({ t: 'flushed' });
    }, 1000);
  };
  await stopAndDrain();
  const events = sentEvents(captureId);
  check('with Outlines on, agents are armed to take them, as the policy pins them', () => {
    assert.deepEqual(top.policy, { actions: true, outlines: true, snapshots: false, maskCredentials: true });
    assert.deepEqual([capture.policy.preset, capture.policy.outlines, 'off' in capture.policy], ['standard', true, false]);
  });
  check("an outline a port sends is recorded, naming the action it followed", () => {
    assert.deepEqual([outline.reason, outline.of, outline.nodes, outline.detail.nodes.length], ['action', click.id, 2, 2]);
  });
  check("a route of a tab's page is told to its top frame's agent only", () => assert.deepEqual([route.tabId, route.options], [7, { frameId: 0 }]));
  check("Snapshot now marks the moment, with its note, and asks every frame of the tab's agents for their outlines", () => {
    assert.equal(snapped.error, undefined);
    assert.deepEqual([snapshotAsk.tabId, snapshotAsk.options], [7, undefined]);
    assert.equal(mark.tab, 7);
  });
  check('Snapshot now over a tab the capture does not record says so, and records no mark that no outline names', () => {
    assert.match(String(notRecorded.error), /not recorded/);
    assert.deepEqual(askedElsewhere, []);
    assert.ok(!events.some((e) => e.kind === 'mark' && e.text === 'elsewhere'), JSON.stringify(events.filter((e) => e.kind === 'mark')));
  });
  check("Stop waits for the agents' last outlines, which are recorded", () => {
    assert.ok(finalAt !== null);
    assert.ok(events.some((e) => e.kind === 'outline' && e.reason === 'stop'), JSON.stringify(events.map((e) => [e.kind, e.reason])));
  });
  tabs.forEach((tab, i) => (tab.active = wasActive[i]));
  storage.record = null;
  server.features = null;
}

{
  // Outlines without Actions: the agent is registered and armed to take
  // outlines only, and nothing of the Actions stream is recorded.
  server.features = ['policy', 'events'];
  storage.record = { ...ACTIONS, actions: false, outlines: true };
  const injected = injections.length;
  const capture = await send({ type: 'start', label: 'outlines-alone', project: 'blog' });
  const { captureId } = capture;
  await until(() => injections.length > injected, 'the agent injected');
  const top = await helloFrom(contentScript());
  const port = await agentPortFrom(contentScript());
  port.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), button: 0, count: 1, a: 'ab12cd:1', target: SAVE_BUTTON }] });
  port.post({ t: 'outline', item: { at: Date.now(), url: 'https://example.com/', reason: 'load', title: 'Example', viewport: { w: 800, h: 600, dpr: 1, x: 0, y: 0 }, total: 3, nodes: [{ d: 0, role: 'main' }] } });
  await eventSeen(captureId, (e) => e.kind === 'outline', 'the outline');
  const refused = await send({ type: 'mark', text: 'x' });
  // While recording, as Stop unregisters it.
  const script = registered.get('netcapture-page');
  await stopAndDrain();
  const kinds = sentEvents(captureId).map((e) => e.kind);
  check('Outlines alone arm agents that record no action, and register them for every frame', () => {
    assert.deepEqual([script?.js, script?.allFrames, script?.matchOriginAsFallback], [AGENT_FILES, true, true]);
    assert.ok(registered.size === 0 && injections.length > injected);
    assert.deepEqual(top.policy, { actions: false, outlines: true, snapshots: false, maskCredentials: true });
    assert.equal(capture.policy.actions, false);
  });
  check('a capture of Outlines alone records the session and its outlines, no navigation, action or mark, and counts them at its finish', () => {
    assert.ok(kinds.includes('session') && kinds.includes('outline'), kinds.join(','));
    assert.ok(!kinds.some((k) => ['navigate', 'tab', 'click', 'mark'].includes(k)), kinds.join(','));
    assert.equal(refused.error, undefined);
    assert.equal(finishOf(captureId)?.events, kinds.length);
  });
  storage.record = null;
  server.features = null;
}

for (const [what, limits] of [
  ['a server whose limit, said at the handshake, is below one outline', { maxChunkBytes: 200_000 }],
  ['a proxy in front of it that refuses one, saying nothing of its limit', { proxyMaxBytes: 150_000 }],
]) {
  // An outline, up to 262,144 bytes, larger than a chunk may be: cut down
  // to fit, its last nodes left out, rather than sent again forever.
  server.features = ['policy', 'events'];
  storage.record = { ...ACTIONS, actions: false, outlines: true };
  Object.assign(server, limits);
  const capture = await send({ type: 'start', label: 'outline-too-large', project: 'blog' });
  const { captureId } = capture;
  const port = await agentPortFrom(contentScript());
  // Text that does not compress, so that the proxy counts it as large too.
  const nodes = Array.from({ length: 2000 }, (_, i) => ({ d: 1, role: 'listitem', text: randomBytes(90).toString('base64') }));
  port.post({ t: 'outline', item: { at: Date.now(), url: 'https://example.com/', reason: 'manual', title: 'Example', viewport: { w: 800, h: 600, dpr: 1, x: 0, y: 0 }, total: 9000, nodes } });
  await eventSeen(captureId, (e) => e.kind === 'outline', 'the outline');
  await send({ type: 'stop' });
  let ended = true;
  try {
    await drained(captureId, 8000);
  } catch {
    ended = false;
    // Not to leave it sending for the checks after this one.
    await send({ type: 'discard', captureId });
  }
  server.maxChunkBytes = 20_000_000;
  server.proxyMaxBytes = Infinity;
  const outline = sentEvents(captureId).find((e) => e.kind === 'outline');
  check(`against ${what}, an outline larger than a chunk may be is cut down to fit, and the capture finishes`, () => {
    assert.ok(ended, 'the drain never ended');
    assert.ok(finishOf(captureId), 'no finish');
    assert.ok(outline?.nodes > 0 && outline.nodes < 2000 && outline.nodes === outline.detail.nodes.length, String(outline?.nodes));
    assert.equal(outline.truncated, 'bytes');
  });
  storage.record = null;
  server.features = null;
}

{
  // The cap of outlines a capture records holds across a worker restart:
  // the resumed worker counts on from the outlines recorded before it.
  server.features = ['policy', 'events'];
  storage.record = { ...ACTIONS, actions: false, outlines: true };
  const capture = await send({ type: 'start', label: 'outline-cap-restart', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const oldPort = await agentPortFrom(contentScript());
  const item = (n) => ({ at: Date.now(), url: 'https://example.com/', reason: 'manual', title: 'Example', viewport: { w: 800, h: 600, dpr: 1, x: 0, y: 0 }, total: n, nodes: [{ d: 0, role: 'main' }] });
  const outlines = async () => [...sentEvents(captureId), ...(await queuedEvents(captureId))].filter((e) => e.kind === 'outline');
  for (let n = 0; n < OUTLINE_LIMITS.perCapture - 1; n++) oldPort.post({ t: 'outline', item: item(n) });
  const recordedBefore = OUTLINE_LIMITS.perCapture - 1;
  await until(() => (storage.recorderState?.events ?? 0) >= recordedBefore + 1, 'the outlines before the restart counted in the state', 20_000);
  registered.clear();
  const handshakes = server.handshakes;
  await import('../background.js?outline-cap-restart');
  oldPort.drop();
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  const port = await agentPortFrom(contentScript());
  for (let n = 0; n < 4; n++) port.post({ t: 'outline', item: item(5000 + n) });
  // Until one is said to be skipped, or 2 s, and time for the last of them to be recorded, or not.
  for (const deadline = Date.now() + 2000; Date.now() < deadline && !(await outlines()).some((e) => e.skipped); ) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await stopAndDrain();
  // Once each: a chunk the restart left pinned is sent again.
  const all = [...new Map(sentEvents(captureId).filter((e) => e.kind === 'outline').map((e) => [e.id, e])).values()];
  check('a capture resumed after a worker restart records outlines up to its cap counted from before, not afresh', () => {
    assert.equal(all.filter((e) => !e.skipped).length, OUTLINE_LIMITS.perCapture);
    assert.equal(all.filter((e) => !e.skipped && e.total >= 5000).length, 1);
  });
  check('and past it, the outlines of a frame are said to be skipped once a minute, not each', () => assert.equal(all.filter((e) => e.skipped === 'cap').length, 1));
  storage.record = null;
  server.features = null;
}

{
  // More selectors never described than are applied, as only a profile
  // written to by other means than Settings holds: the agents are armed with
  // the first 100, and the policy counts those.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  storage.pageIgnore = Array.from({ length: 120 }, (_, i) => `.private-${i}`);
  const capture = await send({ type: 'start', label: 'agent-ignore-cap', project: 'blog' });
  const top = await helloFrom(contentScript());
  await stopAndDrain();
  check('agents are armed with the first 100 selectors never described, and the policy counts those', () => {
    assert.deepEqual(top.ignore, storage.pageIgnore.slice(0, 100));
    assert.equal(capture.policy.pageIgnore, 100);
  });
  delete storage.pageIgnore;
  storage.record = null;
  server.features = null;
}

{
  // Page sites too many for the policy's 4 KB, which clips the list, the
  // site of tab 7 among what it leaves out: recorded on all the same, before
  // a worker restart and after it.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  storage.excludeUrls = Array.from({ length: 60 }, (_, i) => `/never-recorded-${i}/`);
  const pages = [...Array.from({ length: 49 }, (_, i) => `team-${i}.preview.internal-tools.example-company.com`), 'example.com'];
  const capture = await send({ type: 'start', label: 'pages-clipped', project: 'blog', pages });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const before = await helloFrom(contentScript());
  const shownBefore = (await send({ type: 'status' })).settings?.pages;
  const handshakes = server.handshakes;
  await import('../background.js?pages-clipped');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await eventSeen(captureId, (e) => e.kind === 'session' && e.resumed, 'the resumed session');
  const after = await helloFrom(contentScript());
  listeners.debuggerEvent({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'CLIP', url: 'https://example.com/after' }, type: 'Navigation' });
  listeners.debuggerEvent({ tabId: 7 }, 'Page.domContentEventFired', { timestamp: 4 });
  const navigate = await eventSeen(captureId, (e) => e.kind === 'navigate' && e.url === 'https://example.com/after', 'the navigate after the restart');
  await stopAndDrain();
  check("a policy clips a long list of page sites, and says how many it left out", () => {
    assert.ok(capture.policy.clipped?.pages > 0, JSON.stringify(capture.policy.clipped));
    assert.equal(capture.policy.pages.includes('example.com'), false);
    assert.deepEqual(shownBefore, pages);
  });
  check('every site chosen is recorded on all the same, before a worker restart and after it', () => {
    assert.deepEqual([before.arm, after.arm], [true, true]);
    assert.equal(navigate.tab, 7);
  });
  delete storage.excludeUrls;
  storage.record = null;
  server.features = null;
}

{
  // Every worker closes the extension's local storage to content scripts,
  // where the agent runs; a Chrome that cannot do that runs no agent.
  check('a worker closes chrome.storage.local to content scripts when it starts', () =>
    assert.deepEqual(accessLevels.at(-1), { accessLevel: 'TRUSTED_CONTEXTS' }));
  accessLevels.refuse = true;
  await import('../background.js?storage-open');
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const injected = injections.length;
  const capture = await send({ type: 'start', label: 'storage-open', project: 'blog' });
  const hello = await helloFrom(contentScript());
  const gap = await eventSeen(capture.captureId, (e) => e.kind === 'gap', 'the gap');
  await stopAndDrain();
  check("where it cannot, no agent is registered, injected or armed, and a gap says what is not recorded", () => {
    assert.equal(registered.size, 0);
    assert.equal(injections.length, injected);
    assert.deepEqual(hello, { arm: false });
    assert.deepEqual([gap.reason, gap.kinds], ['agent-unavailable', ['click', 'submit', 'key', 'scroll', 'input', 'file', 'drag']]);
  });
  delete accessLevels.refuse;
  storage.record = null;
  server.features = null;
  await import('../background.js?storage-closed');
}

{
  // The keepalive port is the offscreen document's: one a content script opens under its name is let go.
  const port = fakePort('har-keepalive', contentScript());
  listeners.connect(port);
  port.post({ ping: true });
  check("a content script's port named as the keepalive's is let go, and not answered", () => {
    assert.equal(port.disconnected, true);
    assert.deepEqual(port.sent, []);
  });
  const offscreen = fakePort('har-keepalive', { id: EXTENSION_ID, url: chrome.runtime.getURL('offscreen.html') });
  listeners.connect(offscreen);
  offscreen.post({ ping: true });
  check("the offscreen document's is answered", () => assert.deepEqual(offscreen.sent, [{ ok: true }]));
}

{
  // A worker that starts with no capture recording lets go of a registration left behind.
  registered.set('netcapture-page', { id: 'netcapture-page', js: AGENT_FILES });
  await import('../background.js?agent-leftover');
  await send({ type: 'status' });
  await until(() => registered.size === 0, 'the leftover registration removed');
  check('a worker with nothing recording unregisters an agent left registered', () => assert.equal(registered.size, 0));
}

// --- an entry that fits the server only on its own, beside waiting events ----
/** Queue `n` events of about `size` bytes each for a capture, as the page recorder queues them. */
const queueEvents = async (captureId, n, text) => {
  for (let i = 0; i < n; i++) await store.appendEvent(captureId, { id: `beside.${i}`, kind: 'mark', t: Date.now(), text: text(i) });
};
const bodyEntry = (path, text) => ({ ...entry(path), response: { status: 200, headers: [], content: { size: text.length, mimeType: 'text/plain', text } } });
const sentEntry = (captureId, path) => chunks(captureId).flatMap((c) => c.entries).find((e) => e.request.url.endsWith(`/${path}`));
const carries = (captureId, path) => chunks(captureId).find((c) => c.entries.some((e) => e.request.url.endsWith(`/${path}`)));

{
  // A server on Vercel takes 4,000,000 bytes a chunk, as its handshake says.
  // A 3.9 MB response fits on its own; with 300 events beside it, about
  // 125 KB, the chunk would not, and the response would lose its body.
  server.features = ['policy', 'events'];
  server.maxChunkBytes = 4_000_000;
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'alone-before-send', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await record(bodyEntry('big.json', 'j'.repeat(3_900_000)));
  await queueEvents(captureId, 300, () => 'm'.repeat(360));
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  const big = sentEntry(captureId, 'big.json');
  await stopAndDrain();

  check('a body that fits the server on its own goes whole, alone, and the events beside it go next', () => {
    assert.equal(server.tooLarge, refusals);
    assert.equal(big?.response.content.text.length, 3_900_000);
    assert.equal(big.response.content._bodySkipped, undefined);
    assert.equal('events' in carries(captureId, 'big.json'), false);
    assert.equal(sentEvents(captureId).filter((e) => e.id.startsWith('beside.')).length, 300);
    assert.equal(pushed.pending, 0);
  });
  server.maxChunkBytes = 20_000_000;
  storage.record = null;
  server.features = null;
}

{
  // The server's limit went down to 1,000,000 bytes after the handshake: a
  // 950 KB response and the events beside it are refused together, and the
  // 413 says the limit, which the response fits on its own.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'alone-after-413', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  server.maxChunkBytes = 1_000_000;
  await record(bodyEntry('report.json', 'r'.repeat(950_000)));
  await queueEvents(captureId, 300, () => 'm'.repeat(360));
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  const report = sentEntry(captureId, 'report.json');
  await stopAndDrain();
  server.maxChunkBytes = 20_000_000;

  check("a 413 that names a limit the entry fits on its own does not cut it: what was beside it waits", () => {
    assert.equal(server.tooLarge - refusals, 1);
    assert.equal(report?.response.content.text.length, 950_000);
    assert.equal(report.response.content._bodySkipped, undefined);
    assert.equal(sentEvents(captureId).filter((e) => e.id.startsWith('beside.')).length, 300);
    assert.equal(pushed.pending, 0);
  });
  storage.record = null;
  server.features = null;
}

{
  // A proxy in front takes 1,000,000 compressed bytes and says no limit. A
  // response of random text, about 900 KB compressed, fits on its own, and
  // not with the 300 events beside it, about 215 KB more.
  server.features = ['policy', 'events'];
  server.proxyMaxBytes = 1_000_000;
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'alone-after-proxy', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const text = randomBytes(900_000).toString('base64');
  await record(bodyEntry('upload.bin', text));
  await queueEvents(captureId, 300, () => randomBytes(675).toString('base64'));
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  const upload = sentEntry(captureId, 'upload.bin');
  await stopAndDrain();
  server.proxyMaxBytes = Infinity;

  check("a proxy's 413 for an entry with events beside it sends the entry alone, whole, rather than cutting it", () => {
    assert.equal(server.tooLarge - refusals, 1);
    assert.equal(upload?.response.content.text, text);
    assert.equal(upload.response.content._bodySkipped, undefined);
    assert.equal(sentEvents(captureId).filter((e) => e.id.startsWith('beside.')).length, 300);
    assert.equal(pushed.pending, 0);
  });
  storage.record = null;
  server.features = null;
}

{
  // A batch pinned before the server's limit came down: a 950 KB response
  // and 300 events, whose chunk the server stored and whose answer was lost.
  // The next worker's handshake says 1,000,000 bytes, which the response fits
  // on its own and not with the events pinned beside it.
  Object.assign(upload.TIMEOUTS, { get: 50, post: 100 });
  const awake = setInterval(() => {}, 1_000);
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'pinned-before-limit', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await record(bodyEntry('pinned.json', 'p'.repeat(950_000)));
  await queueEvents(captureId, 300, () => 'm'.repeat(360));
  server.loseAnswer = (body) => body.op === 'chunk' && body.captureId === captureId && body.entries.some((e) => e.request.url.endsWith('/pinned.json'));
  await send({ type: 'flush' });
  server.loseAnswer = null;
  const lost = carries(captureId, 'pinned.json');
  server.maxChunkBytes = 1_000_000;
  const handshakes = server.handshakes;
  await import('../background.js?pinned-before-limit');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  const refusals = server.tooLarge;
  const pushed = await send({ type: 'flush' });
  await stopAndDrain();
  clearInterval(awake);
  Object.assign(upload.TIMEOUTS, defaultTimeouts);
  server.maxChunkBytes = 20_000_000;
  // What the server holds: the last chunk sent under each seq.
  const stored = new Map(chunks(captureId).map((c) => [c.seq, c]));
  const pinned = [...stored.values()].flatMap((c) => c.entries).find((e) => e.request.url.endsWith('/pinned.json'));
  const beside = [...stored.values()].flatMap((c) => c.events ?? []).filter((e) => e.id.startsWith('beside.'));

  check('a pinned batch over a limit that came down since is pinned again, its entry whole, not cut for the events beside it', () => {
    assert.equal(lost?.events?.length > 0, true);
    assert.equal(server.tooLarge, refusals);
    assert.equal(stored.get(lost.seq).entries[0].request.url.endsWith('/pinned.json'), true);
    assert.equal(pinned?.response.content.text.length, 950_000);
    assert.equal(pinned.response.content._bodySkipped, undefined);
    assert.equal(new Set(beside.map((e) => e.id)).size, 300);
    assert.equal(beside.length, 300);
    assert.equal(pushed.pending, 0);
  });
  storage.record = null;
  server.features = null;
}

{
  // Page activity comes in bursts: 200 events waiting call for an upload,
  // without the alarm.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'burst', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  for (let i = 0; i < 210; i++) {
    listeners.debuggerEvent({ tabId: 7 }, 'Page.javascriptDialogOpening', { type: 'alert', message: `alert ${i}`, url: 'https://example.com/' });
    listeners.debuggerEvent({ tabId: 7 }, 'Page.javascriptDialogClosed', { result: true });
  }
  await until(() => sentEvents(captureId).length >= 200, 'an upload of the burst');
  check('200 events waiting are uploaded at once', () => assert.ok(sentEvents(captureId).length >= 200));
  await stopAndDrain();
  storage.record = null;
  server.features = null;
}

{
  // A few events, and nothing else: they are uploaded once the first of
  // them has waited EVENTS_FLUSH.ms, without Push now, the alarm, or 200 of
  // them. A worker of its own, whose delay is shortened.
  const current = await import('../background.js?events-flush');
  current.EVENTS_FLUSH.ms = 100;
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'events-timer', project: 'blog' });
  const { captureId } = capture;
  await until(() => sentEvents(captureId).some((e) => e.kind === 'session'), 'the session uploaded');
  // Once nothing is waiting, and no delay set for what waited is still running.
  for (let deadline = Date.now() + 5_000; (await queuedEvents(captureId)).length && Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
  const posted = chunks(captureId).length;
  const at = Date.now();
  await send({ type: 'mark', text: 'waits at most the delay', windowId: 1 });
  const marked = (e) => e.kind === 'mark' && e.text === 'waits at most the delay';
  await until(() => sentEvents(captureId).some(marked), 'the mark uploaded after the delay', 3_000);
  const took = Date.now() - at;
  const carried = chunks(captureId).slice(posted).filter((c) => (c.events ?? []).some(marked));
  await stopAndDrain();
  current.EVENTS_FLUSH.ms = 10_000;

  check('a few events are uploaded once the first has waited the delay, with no Push now, alarm, or 200 of them', () => {
    assert.equal(carried.length, 1);
    assert.ok(took >= 90, `uploaded ${took} ms after the mark`);
  });
  storage.record = null;
  server.features = null;
}

{
  // Events that stay in this browser call for no upload: against a server
  // without the feature, and once a server has taken a chunk without
  // counting its events. Every upload would carry only the few entries
  // queued by then. A worker of its own, whose delay and count are
  // shortened.
  const current = await import('../background.js?events-held-timer');
  Object.assign(current.EVENTS_FLUSH, { ms: 50, count: 3 });
  storage.record = ACTIONS;
  /** Chunks a capture's server received while `act` ran, and for a while after, when the delay had long run out. */
  const chunksDuring = async (captureId, act) => {
    for (let deadline = Date.now() + 5_000; (await store.getCapture(captureId))?.unsentStart && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    const before = chunks(captureId).length;
    await act();
    // The window gives the delay, 50 ms, six times over to call for an upload.
    await new Promise((resolve) => setTimeout(resolve, 300));
    return chunks(captureId).length - before;
  };
  // A request or two, then the marks: what an upload they called for would send.
  const marks = async (n) => {
    for (const path of ['held-a', 'held-b']) await record(entry(path));
    for (let i = 0; i < n; i++) await send({ type: 'mark', text: `held ${i}`, windowId: 1 });
  };

  server.features = ['policy'];
  const held = await send({ type: 'start', label: 'held-no-timer', project: 'blog' });
  const withoutFeature = await chunksDuring(held.captureId, () => marks(5));
  await stopAndDrain();
  await send({ type: 'discard', captureId: held.captureId });

  server.features = ['policy', 'events'];
  server.countEvents = false;
  const refused = await send({ type: 'start', label: 'refused-no-timer', project: 'blog' });
  await send({ type: 'mark', text: 'refused', windowId: 1 });
  await send({ type: 'flush' });
  const afterRefusal = await chunksDuring(refused.captureId, () => marks(5));
  const refusedRecord = await store.getCapture(refused.captureId);
  server.countEvents = true;
  await stopAndDrain();
  await send({ type: 'discard', captureId: refused.captureId });

  const kept = await send({ type: 'start', label: 'kept-timer', project: 'blog' });
  const withFeature = await chunksDuring(kept.captureId, () => marks(1));
  await stopAndDrain();
  Object.assign(current.EVENTS_FLUSH, { ms: 10_000, count: 200 });

  check('events kept in this browser call for no upload, by their number or their wait', () => {
    assert.equal(withoutFeature, 0);
    assert.equal(refusedRecord.eventsRefused, true);
    assert.equal(afterRefusal, 0);
  });
  check('while those that go to the server do', () => assert.equal(withFeature, 1));
  storage.record = null;
  server.features = null;
}

{
  // The worker restarts mid-capture, and then the extension is reloaded,
  // which also clears chrome.storage.session.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'events-resume', project: 'blog' });
  const { captureId } = capture;
  const first = await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  await new Promise((resolve) => setTimeout(resolve, 450)); // the state's trailing write, with aliveAt
  const aliveAt = (await store.getMeta('state')).aliveAt;
  let handshakes = server.handshakes;
  await import('../background.js?events-resume');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  const restartGap = await eventSeen(captureId, (e) => e.kind === 'gap', 'the gap of the restart');
  const resumed = await eventSeen(captureId, (e) => e.kind === 'session' && e.resumed, 'the resumed session');
  for (const key of Object.keys(sessionStorage)) delete sessionStorage[key];
  handshakes = server.handshakes;
  await import('../background.js?events-reloaded');
  await until(() => server.handshakes > handshakes, 'the reloaded worker\'s resume');
  const reloadGap = await eventSeen(captureId, (e) => e.kind === 'gap' && e.reason === 'extension-reloaded', 'the gap of the reload');
  // Stop waits for each resume, which attaches the tabs again, to be done.
  await stopAndDrain();
  const existing = sentEvents(captureId).filter((e) => e.kind === 'navigate' && e.how === 'existing');

  check('a resumed capture records a session, resumed, with the policy it pinned', () => {
    assert.deepEqual(resumed.detail, { policy: capture.policy });
    assert.notEqual(resumed.boot, first.boot);
    assert.ok(resumed.id.startsWith(`${resumed.boot}.`));
  });
  check('and a gap since the old worker was last known alive', () => {
    assert.equal(restartGap.reason, 'worker-restart');
    assert.equal(restartGap.since, aliveAt);
    assert.ok(aliveAt >= capture.startedAt, `${aliveAt} >= ${capture.startedAt}`);
  });
  check('a reloaded extension, whose session storage Chrome cleared, says so', () => assert.equal(reloadGap.since !== undefined, true));
  check('the tabs open at Start are navigate how existing once, not again at each resume', () =>
    assert.deepEqual(existing.map((e) => e.tab).sort(), [7, 9], JSON.stringify(existing)));
  storage.record = null;
  server.features = null;
}

{
  // A capture that has made as many value links as a capture keeps, then
  // resumed after a worker restart: the links it made before count, and a
  // value sent now is a cap gap, not a link.
  const { LINKS } = await import('../links.js');
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const capture = await send({ type: 'start', label: 'links-resume', project: 'blog' });
  const { captureId } = capture;
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  // The state as this capture's worker wrote it, which a worker of an
  // earlier block, still holding its own, may overwrite meanwhile; then as
  // it is once the capture has made as many links as a capture keeps.
  let saved = null;
  for (const deadline = Date.now() + 5000; saved?.captureId !== captureId; await new Promise((resolve) => setTimeout(resolve, 5))) {
    if (Date.now() > deadline) throw new Error('the state of the capture was not written within 5 s');
    saved = await store.getMeta('state');
  }
  await store.setMeta('state', { ...saved, links: LINKS.perCapture });
  const handshakes = server.handshakes;
  await import('../background.js?links-resume');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await eventSeen(captureId, (e) => e.kind === 'session' && e.resumed, 'the resumed session');
  const port = await agentPortFrom(contentScript());
  port.post({ t: 'live', items: [{ f: 'q1w2e3:9', v: 'Spring update', c: true, at: Date.now() }] });
  port.post({ t: 'acts', items: [{ kind: 'input', at: Date.now(), state: 'commit', f: 'q1w2e3:9', value: 'Spring update', target: { role: 'textbox', name: 'Title', tag: 'input' } }] });
  await eventSeen(captureId, (e) => e.kind === 'input' && e.value === 'Spring update', 'the commit after the restart');
  bodies.capped1 = '{"ok":true}';
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'capped1',
    wallTime: Date.now() / 1000 + 0.05,
    timestamp: 2000,
    type: 'Fetch',
    request: { url: 'https://example.com/api/posts/42', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: '{"title":"Spring update"}', hasPostData: true },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'capped1', type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'capped1', timestamp: 2000.1, encodedDataLength: 11 });
  // A cap gap is reported within a second of the link dropped.
  await eventSeen(captureId, (e) => (e.kind === 'gap' && e.reason === 'cap') || e.kind === 'link', 'the link of the title, or its cap gap');
  await stopAndDrain();
  const after = [...sentEvents(captureId), ...(await queuedEvents(captureId))].filter((e) => e.kind === 'link' || (e.kind === 'gap' && e.reason === 'cap'));
  check('a resumed capture counts the links it made before: at the cap, a value sent is a cap gap, not a link', () =>
    assert.deepEqual(after.map((e) => [e.kind, e.kinds, e.dropped, e.tab]), [['gap', ['link'], 1, 7]]));
  storage.record = null;
  server.features = null;
}

{
  // A worker restart before the Start's handshake answered, with Actions on:
  // no policy was pinned, and the start waits without one. The resumed
  // capture pins it from the settings it started with, whatever Settings
  // say by now, and records page activity as that policy says.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  server.up = false;
  const capture = await send({ type: 'start', label: 'unpinned-actions', project: 'blog' });
  const { captureId } = capture;
  // What the first worker leaves when it is stopped before the handshake
  // answers: no policy.
  await store.updateCapture(captureId, (r) => {
    const { policy: _policy, ...rest } = r;
    const { policy: _sent, ...start } = r.unsentStart;
    return { ...rest, unsentStart: start };
  });
  const { policy: _shown, ...state } = await store.getMeta('state');
  await store.setMeta('state', state);
  storage.record = null;
  const handshakes = server.handshakes;
  await import('../background.js?unpinned-actions');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  const resumed = await eventSeen(captureId, (e) => e.kind === 'session' && e.resumed, 'the resumed session');
  const marked = await send({ type: 'mark', text: 'after the restart', windowId: 1 });
  server.up = true;
  await send({ type: 'flush' });
  const start = server.posts.find((p) => p.op === 'start' && p.captureId === captureId);
  await stopAndDrain();
  const sent = sentEvents(captureId);

  check('a capture resumed before its policy was pinned pins it from its settings, with Actions on', () => {
    assert.equal(start?.policy?.actions, true);
    assert.equal(start.policy.server?.events, true);
    assert.deepEqual(resumed.detail, { policy: start.policy });
  });
  check('and records page activity after the restart, as that policy says', () => {
    assert.equal(marked.error, undefined);
    assert.ok(sent.some((e) => e.kind === 'mark' && e.text === 'after the restart'), JSON.stringify(sent.map((e) => e.kind)));
    assert.equal(finishOf(captureId)?.events, sent.length);
  });
  server.features = null;
}

// --- blobs ---------------------------------------------------------------------
{
  const FULL = { preset: 'custom', bodies: 'all', maxBodyBytes: null, actions: false, outlines: false, snapshots: false, screenshots: false, console: 'off', storage: 'off', reloadAtStart: false };
  let served = 0;
  /** A response with this body, as Chrome reports one; resolves once its entry is queued, or with `queued: false` at once. */
  const respond = async (captureId, { url, body, mime = 'application/json', base64 = false, queued = true }) => {
    const id = `blob-${++served}`;
    const size = base64 ? Buffer.from(body, 'base64').length : Buffer.byteLength(body);
    const before = await queuedFor(captureId);
    bodies[id] = base64 ? { body, base64Encoded: true } : body;
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_761_000_000 + served,
      timestamp: 1000 + served,
      type: 'Fetch',
      request: { url, method: 'GET', headers: {} },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: mime, headers: {} } });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.dataReceived', { requestId: id, dataLength: size, encodedDataLength: size });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.5 + served, encodedDataLength: size });
    if (!queued) return;
    for (const deadline = Date.now() + 5000; (await queuedFor(captureId)) === before; ) {
      if (Date.now() > deadline) throw new Error(`${url} was not queued`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const BIG = JSON.stringify({ rows: 'r'.repeat(100_000) });
  const RAW = randomBytes(80_000);
  const BOM = `﻿${'b'.repeat(70_000)}`;
  const SMALL = '{"ok":true}';
  const ops = (captureId, from = 0) => server.posts.slice(from).filter((p) => p.captureId === captureId).map((p) => p.op);
  const contentOf = (e) => e.response.content;
  const queuedEntries = async (captureId) => (await store.readAll(captureId, ['entries'])).entries;
  storage.record = FULL;
  server.features = ['policy', 'events', 'blobs'];

  {
    // A server that takes blobs: the large bodies go once each, before the
    // chunk that refers to them.
    const capture = await send({ type: 'start', label: 'blobs', project: 'blog' });
    const { captureId } = capture;
    for (const [path, body, mime, base64] of [
      ['api/big', BIG],
      ['api/big?again', BIG],
      ['font.woff2', RAW.toString('base64'), 'font/woff2', true],
      ['bom.txt', BOM, 'text/plain'],
      ['api/small', SMALL],
    ]) {
      await respond(captureId, { url: `https://blog.example.com/${path}`, body, mime, base64 });
    }
    const local = await queuedEntries(captureId);
    const digests = [sha256(Buffer.from(BIG)), sha256(RAW), sha256(Buffer.from(BOM))];
    const rowsBefore = await store.blobRows(captureId, digests);
    const status = await send({ type: 'status' });
    const from = server.posts.length;
    await send({ type: 'flush' });
    const sentOps = ops(captureId, from);
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    const rowsAfter = await store.blobRows(captureId, digests);
    const payloadsAfter = await Promise.all(digests.map((digest) => store.blobPayload(captureId, digest)));
    const kept = server.blobs.get('blog');
    const stored = await store.localBlobBytes();
    const after = await send({ type: 'status' });
    await stopAndDrain();

    check('a capture against a server that offers blobs pins them, and files its large bodies as references to blobs', () => {
      assert.equal(capture.policy.server.blobs, true);
      assert.deepEqual(contentOf(local[0]), { size: Buffer.byteLength(BIG), mimeType: 'application/json', _blob: { digest: digests[0], bytes: Buffer.byteLength(BIG) } });
      assert.deepEqual(contentOf(local[1])._blob, contentOf(local[0])._blob);
      assert.deepEqual(contentOf(local[2]), { size: RAW.length, mimeType: 'font/woff2', encoding: 'base64', _blob: { digest: digests[1], bytes: RAW.length } });
      assert.equal(contentOf(local[3])._blob.digest, digests[2]);
      assert.equal(contentOf(local[4]).text, SMALL);
    });
    check('each blob is stored in this browser once, waiting, and the popup counts it', () => {
      assert.deepEqual(rowsBefore.map((r) => [r.uses, r.state, r.encoding]), [[2, 'pending', 'text'], [1, 'pending', 'base64'], [1, 'pending', 'text']]);
      assert.deepEqual(status.blobs, { blobs: 3, bytes: Buffer.byteLength(BIG) + RAW.length + Buffer.byteLength(BOM) });
    });
    check('have asks which the project lacks, each lacking blob is uploaded once, and only then the chunk goes', () => {
      assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob' || op === 'chunk'), ['have', 'blob', 'blob', 'blob', 'chunk']);
      const have = server.posts.find((p) => p.op === 'have' && p.captureId === captureId);
      assert.deepEqual(have.digests.sort(), [...digests].sort());
    });
    check('the server checks every blob against its digest: base64 is sent as data, and a byte order mark is kept', () => {
      assert.deepEqual([...kept.keys()].sort(), [...digests].sort());
      assert.deepEqual(kept.get(digests[1]), RAW);
      assert.equal(kept.get(digests[2]).toString('utf8'), BOM);
      const upload = server.posts.find((p) => p.op === 'blob' && p.digest === digests[1]);
      assert.equal(upload.data, RAW.toString('base64'));
      assert.equal('text' in upload, false);
    });
    check('the chunk refers to the blobs, as stored, and its bodies under 64 KiB go inline', () => {
      assert.deepEqual(chunk.entries.map((e) => contentOf(e)._blob?.digest ?? contentOf(e).text), [digests[0], digests[0], digests[1], digests[2], SMALL]);
    });
    check('once the chunk is acknowledged, this browser keeps no payload of them, only that the server has them', () => {
      assert.deepEqual(rowsAfter.map((r, i) => [r.state, r.size, payloadsAfter[i], r.uses]), [['present', 0, null, 0], ['present', 0, null, 0], ['present', 0, null, 0]]);
      assert.equal(stored, 0);
      assert.deepEqual(after.blobs, { blobs: 0, bytes: 0 });
    });
  }

  {
    // Twenty bodies of 100 KB, 2 MB in all: filed as blobs, they do not
    // call for an upload by their size, as 1.5 MB of bodies inline does.
    const { captureId } = await send({ type: 'start', label: 'blobs-pending', project: 'blog' });
    const sentBefore = chunks(captureId).filter((c) => c.entries.length).length;
    for (let i = 0; i < 20; i++) await respond(captureId, { url: `https://blog.example.com/api/page-${i}`, body: JSON.stringify({ page: i, rows: `${i}`.repeat(100_000) }) });
    // Time for an upload the bytes might have called for to go out.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const sentWhileRecording = chunks(captureId).filter((c) => c.entries.length).length - sentBefore;
    const queued = await queuedFor(captureId);
    await stopAndDrain();
    check('bodies filed as blobs call for no upload by their size: their chunk carries references', () => {
      assert.equal(sentWhileRecording, 0);
      assert.equal(queued, 20);
    });
  }

  {
    // Another capture of the project: what the project has is not uploaded again.
    const { captureId } = await send({ type: 'start', label: 'blobs-again', project: 'blog' });
    await respond(captureId, { url: 'https://blog.example.com/api/big', body: BIG });
    const from = server.posts.length;
    await send({ type: 'flush' });
    const sentOps = ops(captureId, from);
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    await stopAndDrain();
    check('a body the project has from another capture is asked about and not uploaded again', () => {
      assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob'), ['have']);
      assert.equal(contentOf(chunk.entries[0])._blob.digest, sha256(Buffer.from(BIG)));
    });
  }

  {
    // Another project of the same server: blobs are per project.
    const { captureId } = await send({ type: 'start', label: 'blobs-other', project: 'acme-shop' });
    await respond(captureId, { url: 'https://shop.example.com/api/big', body: BIG });
    await send({ type: 'flush' });
    const sentOps = ops(captureId);
    await stopAndDrain();
    check("a body another project has is uploaded to this one: have answers for the request's project alone", () =>
      assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob'), ['have', 'blob']));
  }

  {
    // The server refuses one blob (400), and another as too large (413).
    const OTHER = JSON.stringify({ other: 'o'.repeat(90_000) });
    const capture = await send({ type: 'start', label: 'blobs-refused', project: 'blog' });
    const { captureId } = capture;
    const refusedText = JSON.stringify({ refused: 'x'.repeat(90_000) });
    await respond(captureId, { url: 'https://blog.example.com/refused', body: refusedText });
    await respond(captureId, { url: 'https://blog.example.com/large', body: OTHER });
    server.refuseBlob = (b) => (b.digest === sha256(Buffer.from(refusedText)) ? 400 : b.digest === sha256(Buffer.from(OTHER)) ? 413 : false);
    await send({ type: 'flush' });
    server.refuseBlob = null;
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    const local = await store.blobRows(captureId, [sha256(Buffer.from(refusedText)), sha256(Buffer.from(OTHER))]);
    const localPayloads = await Promise.all(local.map((r) => r && store.blobPayload(captureId, r.digest)));
    await stopAndDrain();
    check("a body whose blob the server refuses is left out of its entry, blob-rejected, or too large for the server after a 413, and the chunk goes", () => {
      assert.deepEqual(chunk.entries.map((e) => contentOf(e)), [
        { size: Buffer.byteLength(refusedText), mimeType: 'application/json', _bodySkipped: 'blob-rejected' },
        { size: Buffer.byteLength(OTHER), mimeType: 'application/json', _bodySkipped: 'too-large-for-server' },
      ]);
      // Nothing refers to them any more: their payloads are let go, and
      // what the server said of them is kept, for the capture's later
      // entries that refer to them again.
      assert.deepEqual(local.map((r, i) => [r?.state, r?.reason, r?.size, localPayloads[i], r?.uses]), [
        ['rejected', 'blob-rejected', 0, null, 0],
        ['rejected', 'too-large-for-server', 0, null, 0],
      ]);
    });
  }

  {
    // The storage is too busy for a blob (503): nothing changes, and the
    // upload goes once it is not.
    const { captureId } = await send({ type: 'start', label: 'blobs-busy', project: 'blog' });
    const BUSY = JSON.stringify({ busy: 'z'.repeat(90_000) });
    await respond(captureId, { url: 'https://blog.example.com/busy', body: BUSY });
    server.refuseBlob = () => 503;
    const busy = await send({ type: 'flush' });
    const chunksWhileBusy = chunks(captureId).filter((c) => c.entries.length).length;
    const pinned = (await store.getCapture(captureId)).pin;
    server.refuseBlob = null;
    await send({ type: 'flush' });
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    await stopAndDrain();
    check('a blob upload the server is too busy for fails the upload, which sends the same chunk once it is not', () => {
      assert.match(busy.lastError, /ingest 503/);
      assert.equal(chunksWhileBusy, 0);
      assert.equal(contentOf(chunk.entries[0])._blob.digest, sha256(Buffer.from(BUSY)));
      // The batch pinned before the blob went is the one sent.
      assert.equal(chunk.seq, pinned?.seq);
    });
  }

  {
    // The server lists blobs in its handshake, and then does not count a
    // chunk's references, as one rolled back to a version without them.
    const { captureId } = await send({ type: 'start', label: 'blobs-norefs', project: 'blog' });
    const NOREFS = JSON.stringify({ norefs: 'n'.repeat(90_000) });
    await respond(captureId, { url: 'https://blog.example.com/norefs', body: NOREFS });
    server.countRefs = false;
    await send({ type: 'flush' });
    const seqs = chunks(captureId)
      .filter((c) => c.entries.length)
      .map((c) => [c.seq, contentOf(c.entries[0])._blob ? 'reference' : contentOf(c.entries[0]).text === NOREFS ? 'inline' : '?']);
    const firstSeq = seqs[0]?.[0];
    const record = await store.getCapture(captureId);
    const from = server.posts.length;
    await respond(captureId, { url: 'https://blog.example.com/norefs-later', body: NOREFS.replace('n', 'm') });
    const later = (await queuedEntries(captureId)).at(-1);
    await send({ type: 'flush' });
    const laterOps = ops(captureId, from);
    server.countRefs = true;
    await stopAndDrain();
    check('a chunk whose reply does not count its references is sent again under its seq with its bodies inline, once', () => {
      assert.deepEqual(seqs, [
        [firstSeq, 'reference'],
        [firstSeq, 'inline'],
      ]);
      assert.equal(record.blobsOff, 'refs');
    });
    check('and the capture files no more blobs, nor asks or uploads any', () => {
      assert.equal(contentOf(later).text, NOREFS.replace('n', 'm'));
      assert.deepEqual(laterOps.filter((op) => op === 'have' || op === 'blob'), []);
    });
  }

  {
    // A seq sent again inline after its reply did not count its references,
    // whose entry is then too large for the server: two bodies, each a blob
    // that fits a request, which together inline do not. The entry is cut
    // down as one too large for the server, as fitBeforeSend() cuts one, and
    // the chunk goes.
    const limit = server.maxChunkBytes;
    server.maxChunkBytes = 300_000;
    const { captureId } = await send({ type: 'start', label: 'blobs-norefs-large', project: 'blog' });
    const POSTED = `${'p'.repeat(150_000)}`;
    const ANSWER = JSON.stringify({ answer: 'a'.repeat(150_000) });
    const id = 'norefs-large';
    bodies[id] = ANSWER;
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_763_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url: 'https://blog.example.com/api/norefs-large', method: 'POST', headers: { 'Content-Type': 'text/plain' }, postData: POSTED, hasPostData: true },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.dataReceived', { requestId: id, dataLength: ANSWER.length, encodedDataLength: ANSWER.length });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.5, encodedDataLength: ANSWER.length });
    for (const deadline = Date.now() + 5000; (await queuedFor(captureId)) === 0; ) {
      if (Date.now() > deadline) throw new Error('the POST was not queued');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const [local] = await queuedEntries(captureId);
    server.countRefs = false;
    await send({ type: 'flush' });
    server.countRefs = true;
    const sent = chunks(captureId).filter((c) => c.entries.length);
    await stopAndDrain();
    server.maxChunkBytes = limit;
    const resent = sent.at(-1)?.entries[0];
    const skipped = [resent?.request.postData?._bodySkipped ?? null, resent?.response.content._bodySkipped ?? null];
    check('an entry sent inline again after a reply that did not count its references is cut down when it is then too large for the server', () => {
      assert.deepEqual([Boolean(local.request.postData._blob), Boolean(local.response.content._blob)], [true, true]);
      assert.equal(sent.length, 2);
      assert.equal(sent[0].seq, sent[1].seq);
      assert.ok(skipped.includes('too-large-for-server'), JSON.stringify(skipped));
      assert.ok(Buffer.byteLength(JSON.stringify(resent)) < 300_000);
      assert.equal(JSON.stringify(resent).includes('"_blob"'), false);
    });
  }

  {
    // The server lists blobs in its handshake, and then no longer knows
    // have, as one whose operator turned them off since.
    const { captureId } = await send({ type: 'start', label: 'blobs-gone', project: 'blog' });
    const GONE = JSON.stringify({ gone: 'g'.repeat(90_000) });
    await respond(captureId, { url: 'https://blog.example.com/gone', body: GONE });
    server.blobOps = false;
    await send({ type: 'flush' });
    server.blobOps = true;
    const sent = chunks(captureId);
    const record = await store.getCapture(captureId);
    await stopAndDrain();
    check('a have the server does not know sends the chunk inline, and blobs no more for the capture', () => {
      assert.deepEqual(sent.filter((c) => c.entries.length).map((c) => contentOf(c.entries[0]).text === GONE), [true]);
      assert.equal(record.blobsOff, 'have');
    });
  }

  {
    // A blob op that would not fit the server's limit: the body is left out
    // when its entry is filed.
    const limit = server.maxChunkBytes;
    server.maxChunkBytes = 150_000;
    const { captureId } = await send({ type: 'start', label: 'blobs-limit', project: 'blog' });
    await respond(captureId, { url: 'https://blog.example.com/api/big', body: BIG });
    await respond(captureId, { url: 'https://blog.example.com/fits', body: BOM, mime: 'text/plain' });
    const local = await queuedEntries(captureId);
    await stopAndDrain();
    server.maxChunkBytes = limit;
    check("a body whose blob would not fit the server's limit is left out when it is filed, too large for the server", () => {
      assert.deepEqual(contentOf(local[0]), { size: Buffer.byteLength(BIG), mimeType: 'application/json', _bodySkipped: 'too-large-for-server' });
      assert.equal(contentOf(local[1])._blob.digest, sha256(Buffer.from(BOM)));
    });
  }

  {
    // Uploads fail after Stop: Save .har puts the bodies back from the blobs
    // this browser holds.
    const { captureId } = await send({ type: 'start', label: 'blobs-saved', project: 'blog' });
    server.up = false;
    await respond(captureId, { url: 'https://blog.example.com/api/big', body: BIG });
    await respond(captureId, { url: 'https://blog.example.com/font.woff2', body: RAW.toString('base64'), mime: 'font/woff2', base64: true });
    await respond(captureId, { url: 'https://blog.example.com/bom.txt', body: BOM, mime: 'text/plain' });
    await send({ type: 'stop' });
    const har = await saveHar(captureId);
    const text = lastSave.text;
    server.up = true;
    await send({ type: 'flush' });
    await drained(captureId);
    check('Save .har puts each body back from its blob, its _blob kept beside it, as a server download does', () => {
      const [big, font, bom] = har.log.entries.map(contentOf);
      assert.deepEqual(big, { size: Buffer.byteLength(BIG), mimeType: 'application/json', _blob: { digest: sha256(Buffer.from(BIG)), bytes: Buffer.byteLength(BIG) }, text: BIG });
      assert.deepEqual([font.text, font.encoding], [RAW.toString('base64'), 'base64']);
      assert.equal(bom.text, BOM);
      assert.equal(har.log._capture.id, captureId);
      // Put together from parts, it is the JSON the whole would serialise to.
      assert.equal(text, JSON.stringify(har));
    });
    check('the file is let go once its download is done', () => assert.equal(objectUrls.size, 0));
  }

  {
    // The same bytes as a body of text and as one in base64, as a JSON file
    // served as application/json and as a download, application/octet-stream:
    // one digest, so one blob, which keeps the text of the body that came
    // first. Each body is put back as its entry keeps it, by Save .har and
    // inline alike, as a server writes back a blob for each body that refers
    // to it, whichever came first.
    const TEXT_FIRST = JSON.stringify({ textFirst: 't'.repeat(90_000), letters: 'é→😀' });
    const BASE64_FIRST = `﻿${JSON.stringify({ base64First: 'b'.repeat(90_000) })}`;
    const bodies = [
      ['api/text-first.json', TEXT_FIRST, 'application/json', false],
      ['download/text-first.json', Buffer.from(TEXT_FIRST).toString('base64'), 'application/octet-stream', true],
      ['download/base64-first.json', Buffer.from(BASE64_FIRST).toString('base64'), 'application/octet-stream', true],
      ['api/base64-first.json', BASE64_FIRST, 'application/json', false],
    ];
    const recordBoth = async (label) => {
      const { captureId } = await send({ type: 'start', label, project: 'blog' });
      for (const [path, body, mime, base64] of bodies) await respond(captureId, { url: `https://blog.example.com/${path}`, body, mime, base64 });
      return captureId;
    };
    const asRecorded = (entries) => entries.map((e) => [contentOf(e).text === undefined ? null : contentOf(e).text.length, contentOf(e).encoding ?? null, contentOf(e)._blobMissing ?? false]);
    const wanted = bodies.map(([, body, , base64]) => [body.length, base64 ? 'base64' : null, false]);
    const same = (entries) => entries.every((e, i) => contentOf(e).text === bodies[i][1]);

    server.up = false;
    const savedId = await recordBoth('blobs-both-saved');
    const rows = await store.blobRows(savedId, [sha256(Buffer.from(TEXT_FIRST)), sha256(Buffer.from(BASE64_FIRST))]);
    await send({ type: 'stop' });
    const har = await saveHar(savedId);
    server.up = true;
    await send({ type: 'flush' });
    await drained(savedId);

    // A server that stops taking blobs: the bodies go inline.
    const inlineId = await recordBoth('blobs-both-inline');
    server.blobOps = false;
    await send({ type: 'flush' });
    server.blobOps = true;
    const sent = chunks(inlineId).flatMap((c) => c.entries);
    await stopAndDrain();

    check('a body of text and one in base64 of the same bytes are one blob, kept as the first of them gave it', () => {
      assert.deepEqual(rows.map((r) => [r.encoding, r.uses]), [['text', 2], ['base64', 2]]);
    });
    check('Save .har puts each back as its entry keeps it, as text or as base64, whichever stored the blob', () => {
      assert.deepEqual(asRecorded(har.log.entries), wanted);
      assert.ok(same(har.log.entries));
    });
    check('and so do bodies sent inline to a server that stops taking blobs', () => {
      assert.deepEqual(asRecorded(sent), wanted);
      assert.ok(same(sent));
    });
  }

  {
    // A blob uploaded, whose last entry is committed, keeps its record
    // without its payload, and a later body of the same bytes gives the
    // payload back: as that body is encoded, which need not be as the first
    // was. A JSON file fetched as application/json and uploaded, then
    // downloaded as application/octet-stream, and the other way round. Save
    // .har, and the bodies sent inline to a server that no longer takes
    // blobs, give the later body back exactly.
    const TEXT_THEN = JSON.stringify({ textThenBase64: 't'.repeat(90_000) });
    const BASE64_THEN = `﻿${JSON.stringify({ base64ThenText: 'b'.repeat(90_000) })}`;
    const asText = (path, body) => ({ url: `https://blog.example.com/${path}`, body });
    const asBase64 = (path, body) => ({ url: `https://blog.example.com/${path}`, body: Buffer.from(body).toString('base64'), mime: 'application/octet-stream', base64: true });
    const orders = [
      ['text-then-base64', TEXT_THEN, asText('api/refill.json', TEXT_THEN), asBase64('download/refill.json', TEXT_THEN)],
      ['base64-then-text', BASE64_THEN, asBase64('download/refill-b.json', BASE64_THEN), asText('api/refill-b.json', BASE64_THEN)],
    ];
    const seen = [];
    for (const [label, bytes, first, later] of orders) {
      const { captureId } = await send({ type: 'start', label: `blobs-refill-${label}`, project: 'blog' });
      await respond(captureId, first);
      await send({ type: 'flush' });
      const [committed] = await store.blobRows(captureId, [sha256(Buffer.from(bytes))]);
      const committedPayload = await store.blobPayload(captureId, sha256(Buffer.from(bytes)));
      server.up = false;
      await respond(captureId, later);
      await send({ type: 'stop' });
      const har = await saveHar(captureId).catch((err) => ({ error: String(err) }));
      // A server rolled back to a release without blobs: the blob is on the
      // server, so nothing is asked of it, and the chunk, its reply not
      // counting its references, goes again with its bodies inline.
      server.up = true;
      server.countRefs = false;
      await send({ type: 'flush' });
      await drained(captureId);
      server.countRefs = true;
      const sent = chunks(captureId)
        .flatMap((c) => c.entries)
        .findLast((e) => e.request.url === later.url);
      const asSaved = har.log?.entries.find((e) => e.request.url === later.url);
      const got = (e) => (e ? [contentOf(e).text === later.body, contentOf(e).text?.length ?? null, contentOf(e).encoding ?? null] : null);
      seen.push({ label, committed: [committed?.state, Boolean(committed?.size || committedPayload)], saved: har.error ?? got(asSaved), inline: got(sent) });
    }
    const wanted = orders.map(([label, , , later]) => ({ label, committed: ['present', false], saved: [true, later.body.length, later.base64 ? 'base64' : null], inline: [true, later.body.length, later.base64 ? 'base64' : null] }));
    check('a body of the other encoding that gives a committed blob its payload back is saved and sent inline as it was recorded', () => {
      assert.deepEqual(seen, wanted);
    });
  }

  {
    // A server on Vercel takes 4,000,000 bytes a request. A JSON file of
    // 3,000,000 bytes fetched as application/json is uploaded as a blob of
    // text, and its entry committed. The same file downloaded later as
    // application/octet-stream would need an op of 4 MB in base64, but the
    // server has its blob: the body refers to it, and goes in its chunk,
    // with nothing asked or uploaded.
    server.maxChunkBytes = 4_000_000;
    const REPORT = JSON.stringify({ report: 'v'.repeat(3_000_000 - 14) });
    const digest = sha256(Buffer.from(REPORT));
    const { captureId } = await send({ type: 'start', label: 'blobs-vercel-download', project: 'blog' });
    await respond(captureId, { url: 'https://blog.example.com/api/report.json', body: REPORT });
    await send({ type: 'flush' });
    const [committed] = await store.blobRows(captureId, [digest]);
    const committedPayload = await store.blobPayload(captureId, digest);
    const from = server.posts.length;
    await respond(captureId, { url: 'https://blog.example.com/download/report.json', body: Buffer.from(REPORT).toString('base64'), mime: 'application/octet-stream', base64: true });
    const [queued] = await queuedEntries(captureId);
    await stopAndDrain();
    server.maxChunkBytes = 20_000_000;
    const sent = server.posts.slice(from).filter((p) => p.captureId === captureId);
    const carried = sent.flatMap((p) => p.entries ?? []).find((e) => e.request.url.endsWith('/download/report.json'));
    check('on a server of 4,000,000 bytes, a download of a file uploaded as text refers to its blob, whose op in base64 would not fit', () => {
      assert.deepEqual([committed?.state, Boolean(committed?.size || committedPayload)], ['present', false]);
      assert.deepEqual(contentOf(queued), { size: Buffer.byteLength(REPORT), mimeType: 'application/octet-stream', encoding: 'base64', _blob: { digest, bytes: Buffer.byteLength(REPORT) } });
      assert.deepEqual(contentOf(carried)?._blob, { digest, bytes: Buffer.byteLength(REPORT) });
      assert.deepEqual(sent.map((p) => p.op), ['chunk', 'finish']);
    });
  }

  {
    // What the worker says of the recording capture's requests whose
    // entries are not stored yet, for finding why one is missing: here one
    // still in flight, its URL masked as its entry's would be, and nothing
    // once the capture has stopped.
    const { captureId } = await send({ type: 'start', label: 'unfiled', project: 'blog' });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: 'unfiled-1',
      wallTime: 1_761_000_500,
      timestamp: 1500,
      type: 'Fetch',
      request: { url: 'https://blog.example.com/api/slow?password=hunter2', method: 'GET', headers: {} },
    });
    const during = await send({ type: 'unfiled' });
    await stopAndDrain();
    const after = await send({ type: 'unfiled' });
    check('the worker says which requests of the recording capture are not filed yet, and what each waits for, their URLs masked', () => {
      assert.ok(captureId);
      assert.deepEqual(
        during.unfiled.map(({ ms, ...rest }) => rest),
        [{ requestId: 'unfiled-1', tabId: 7, url: 'https://blog.example.com/api/slow?password=%5Bmasked%3Apassword%5D', phase: 'in-flight' }],
      );
      assert.ok(Number.isFinite(during.unfiled[0].ms) && during.unfiled[0].ms >= 0);
      assert.deepEqual(after, { unfiled: [] });
    });
  }

  {
    // The blobs waiting in this browser near their limit, as after a long
    // capture whose server is out of reach: here a record of another
    // capture's takes all of it but room for two copies of one body. A
    // body the capture holds the blob of already, as a script every page
    // loads again, takes no more room, and is referred to; one it does not
    // hold is left out, the queue full. The record is written as a store of
    // another worker would have left it, before the store counts again.
    const { LOCAL_BLOBS_MAX } = await import('../blobs.js');
    const REPEATED = JSON.stringify({ repeated: 'r'.repeat(100_000) });
    const NEW = JSON.stringify({ arrivesLate: 'n'.repeat(100_000) });
    const filler = ['blobs-filler', 'sha256:' + 'f'.repeat(64)];
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('netcapture');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const write = (op) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(['blobs'], 'readwrite');
        op(t.objectStore('blobs'));
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      });
    const room = Buffer.byteLength(REPEATED) * 1.5;
    await write((s) => s.put({ captureId: filler[0], digest: filler[1], bytes: 1, encoding: 'text', size: LOCAL_BLOBS_MAX - room, uses: 1, state: 'pending', have: true }, filler));
    const counted = await store.localBlobBytes();
    server.up = false;
    const { captureId } = await send({ type: 'start', label: 'blobs-near-full', project: 'blog' });
    await respond(captureId, { url: 'https://blog.example.com/app.js?page=1', body: REPEATED });
    await respond(captureId, { url: 'https://blog.example.com/app.js?page=2', body: REPEATED });
    await respond(captureId, { url: 'https://blog.example.com/api/late', body: NEW });
    const local = await queuedEntries(captureId);
    const [row] = await store.blobRows(captureId, [sha256(Buffer.from(REPEATED))]);
    await write((s) => s.delete(filler));
    server.up = true;
    await stopAndDrain();
    check('near the limit, a body whose blob the capture holds already is referred to again, taking no more room', () => {
      assert.ok(counted >= LOCAL_BLOBS_MAX - room, `the store counted ${counted} bytes waiting, not the record written behind it`);
      assert.deepEqual(local.map((e) => contentOf(e)._blob?.digest ?? contentOf(e)._bodySkipped), [sha256(Buffer.from(REPEATED)), sha256(Buffer.from(REPEATED)), 'queue-full']);
      assert.deepEqual([row.uses, row.size], [2, Buffer.byteLength(REPEATED)]);
    });
  }

  {
    // Bounded blob work for a chunk. A batch is sized by its entries, and a
    // reference is a few dozen bytes, so one chunk could need gigabytes of
    // blobs uploaded before it goes. Here the bytes of blobs one batch may
    // refer to that the server may lack, which also call for an upload as
    // they wait, are 250,000 (BLOB_BATCH), and five bodies of 100 KB are
    // recorded: they go in batches of two, an upload called for by their
    // bytes while the capture records.
    const live = await import('../background.js?blob-batch');
    const limit = live.BLOB_BATCH.bytes;
    live.BLOB_BATCH.bytes = 250_000;
    const { captureId } = await send({ type: 'start', label: 'blobs-batched', project: 'blog' });
    const sentBefore = server.posts.length;
    for (let i = 0; i < 5; i++) await respond(captureId, { url: `https://blog.example.com/api/batched-${i}`, body: JSON.stringify({ batched: i, rows: `${i}`.repeat(100_000) }) });
    await until(() => chunks(captureId).some((c) => c.entries.length), 'an upload called for by the bytes of blobs waiting', 5_000).catch(() => {});
    const whileRecording = server.posts.slice(sentBefore).filter((p) => p.captureId === captureId && p.op === 'chunk' && p.entries.length).length;
    await stopAndDrain();
    const sent = chunks(captureId).filter((c) => c.entries.length);
    // Uploaded before each chunk: the blobs since the one before.
    const perChunk = [];
    let since = 0;
    for (const p of server.posts.filter((q) => q.captureId === captureId)) {
      if (p.op === 'blob') since += 1;
      if (p.op === 'chunk' && p.entries.length) {
        perChunk.push(since);
        since = 0;
      }
    }
    live.BLOB_BATCH.bytes = limit;
    check('a batch refers to no more blobs the server may lack than BLOB_BATCH allows, one at least', () => {
      assert.deepEqual(sent.map((c) => c.entries.length), [2, 2, 1]);
      assert.deepEqual(perChunk, [2, 2, 1]);
    });
    check('and blobs waiting call for an upload by their bytes while recording', () => assert.ok(whileRecording >= 1, `${whileRecording} chunks`));
  }

  {
    // A blob the server refuses is remembered: an entry recorded later
    // that refers to it again is left out as refused, and the blob is not
    // asked about or uploaded again.
    const { captureId } = await send({ type: 'start', label: 'blobs-refused-again', project: 'blog' });
    const REFUSED = JSON.stringify({ refusedAgain: 'r'.repeat(100_000) });
    const digest = sha256(Buffer.from(REFUSED));
    server.refuseBlob = (b) => (b.digest === digest ? 400 : false);
    await respond(captureId, { url: 'https://blog.example.com/api/refused-1', body: REFUSED });
    await send({ type: 'flush' });
    await respond(captureId, { url: 'https://blog.example.com/api/refused-2', body: REFUSED });
    await send({ type: 'flush' });
    server.refuseBlob = null;
    const attempts = server.posts.filter((p) => p.captureId === captureId && p.op === 'blob' && p.digest === digest).length;
    const asked = server.posts.filter((p) => p.captureId === captureId && p.op === 'have' && p.digests.includes(digest)).length;
    const waiting = (await send({ type: 'status' })).blobs;
    await stopAndDrain();
    const sent = chunks(captureId).flatMap((c) => c.entries).map((e) => contentOf(e)._bodySkipped ?? null);
    check('a blob the server refused is not asked about or uploaded again for the capture, and a later entry that refers to it is left out as refused', () => {
      assert.deepEqual([attempts, asked], [1, 1]);
      assert.deepEqual(sent, ['blob-rejected', 'blob-rejected']);
      assert.deepEqual(waiting, { blobs: 0, bytes: 0 });
    });
  }

  {
    // A run of the drain checks its time between blob uploads, not only
    // between chunks, and keeps each blob uploaded as it goes: the next run
    // uploads only the rest.
    const live = await import('../background.js?blob-deadline');
    const runMs = live.DRAIN.runMs;
    const { captureId } = await send({ type: 'start', label: 'blobs-deadline', project: 'blog' });
    const DEADLINE = [0, 1, 2, 3].map((i) => JSON.stringify({ deadline: i, rows: `${i}`.repeat(100_000) }));
    server.up = false;
    for (const [i, body] of DEADLINE.entries()) await respond(captureId, { url: `https://blog.example.com/api/deadline-${i}`, body });
    live.DRAIN.runMs = 150;
    server.up = true;
    server.delay = 100;
    await send({ type: 'stop' });
    // A run this short can end before its first blob on a slow machine: the alarm starts another.
    const uploading = () => server.posts.some((p) => p.captureId === captureId && p.op === 'blob');
    const firstBlob = Date.now() + 30_000;
    while (!uploading() && Date.now() < firstBlob) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (!uploading()) alarmFires();
    }
    await new Promise((resolve) => setTimeout(resolve, 700));
    const firstRun = server.posts.filter((p) => p.captureId === captureId && p.op === 'blob').length;
    const present = (await store.blobRows(captureId, DEADLINE.map((b) => sha256(Buffer.from(b))))).filter((r) => r?.state === 'present').length;
    live.DRAIN.runMs = runMs;
    server.delay = 0;
    alarmFires();
    await drained(captureId);
    const uploads = server.posts.filter((p) => p.captureId === captureId && p.op === 'blob').map((p) => p.digest);
    check('a run of the drain stops uploading blobs once its time is up, keeping those uploaded, and the next uploads the rest', () => {
      assert.ok(firstRun >= 1 && firstRun < 4, `${firstRun} uploaded in the first run`);
      assert.equal(present, firstRun);
      assert.equal(uploads.length, 4);
      assert.equal(new Set(uploads).size, 4);
    });
  }

  {
    // A capture resumed after a worker restart, whose server does not
    // answer the new worker's handshake: its bodies are filed against the
    // request limit its policy pinned, here a server's of 30,000,000 bytes,
    // not the 20,000,000 an uploader assumes until a handshake answers. A
    // body the server takes is not left out as too large for it.
    const limit = server.maxChunkBytes;
    server.maxChunkBytes = 30_000_000;
    const { captureId, policy } = await send({ type: 'start', label: 'blobs-resumed', project: 'blog' });
    Object.assign(upload.TIMEOUTS, { get: 50 });
    server.stalls = (init) => (init.method || 'GET') === 'GET';
    const asked = server.requests;
    await import('../background.js?blobs-resumed');
    await until(() => server.requests > asked, "the restarted worker's handshake");
    const LARGE = `${'L'.repeat(21_000_000)}`;
    await respond(captureId, { url: 'https://blog.example.com/large.txt', body: LARGE, mime: 'text/plain' });
    const local = await queuedEntries(captureId);
    server.stalls = false;
    answer();
    Object.assign(upload.TIMEOUTS, defaultTimeouts);
    await send({ type: 'flush' });
    const sentOps = ops(captureId);
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    await stopAndDrain();
    server.maxChunkBytes = limit;
    check("a capture resumed before its server answers files its bodies against the request limit its policy pinned, not the uploader's default", () => {
      assert.equal(policy.server.maxChunkBytes, 30_000_000);
      assert.deepEqual(contentOf(local[0]), { size: LARGE.length, mimeType: 'text/plain', _blob: { digest: sha256(Buffer.from(LARGE)), bytes: LARGE.length } });
      assert.equal(sentOps.includes('blob'), true);
      assert.equal(contentOf(chunk.entries[0])._blob?.digest, sha256(Buffer.from(LARGE)));
    });
  }

  {
    // A capture resumed after a worker restart, whose server's handshake no
    // longer lists blobs, as when its operator turned them off meanwhile:
    // the capture files no more blobs, rather than keep hashing its bodies
    // into this browser's queue only to put them back inline at upload.
    const { captureId } = await send({ type: 'start', label: 'blobs-withdrawn', project: 'blog' });
    server.features = ['policy', 'events'];
    const handshakes = server.handshakes;
    await import('../background.js?blobs-withdrawn');
    await until(() => server.handshakes > handshakes, "the restarted worker's resume");
    let record = null;
    for (const deadline = Date.now() + 5_000; !record?.blobsOff && Date.now() < deadline; ) {
      record = await store.getCapture(captureId);
      if (!record?.blobsOff) await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await respond(captureId, { url: 'https://blog.example.com/api/big', body: BIG });
    const local = await queuedEntries(captureId);
    const waiting = await store.localBlobBytes();
    await send({ type: 'flush' });
    const sentOps = ops(captureId);
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    await stopAndDrain();
    server.features = ['policy', 'events', 'blobs'];
    check('a capture resumed against a server that no longer lists blobs files no more of them, and sends its bodies inline', () => {
      assert.equal(record?.blobsOff, 'handshake');
      assert.deepEqual([contentOf(local[0]).text === BIG, '_blob' in contentOf(local[0])], [true, false]);
      assert.equal(waiting, 0);
      assert.equal(contentOf(chunk.entries[0]).text === BIG, true);
      assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob'), []);
    });
  }

  {
    // A Start whose handshake did not answer: the policy is pinned with the
    // server unknown, and the large bodies are filed as blobs all the same,
    // held here until a handshake says whether the server takes them
    // (design 4.10). One that does gets them as blobs; one that does not,
    // inline. A body too large for the request limit an uploader assumes
    // until then stays inline, as the server's own limit is not known.
    const LARGE = `${'U'.repeat(21_000_000)}`;
    const limit = server.maxChunkBytes;
    server.maxChunkBytes = 30_000_000;
    for (const features of [['policy', 'events', 'blobs'], ['policy', 'events']]) {
      server.features = features;
      Object.assign(upload.TIMEOUTS, { get: 50 });
      server.stalls = (init) => (init.method || 'GET') === 'GET';
      const starting = send({ type: 'start', label: `blobs-unknown-${features.length}`, project: 'blog' });
      await within(starting, 2_000);
      const { captureId, policy } = await starting;
      // Of this capture only: the project has BIG already.
      const UNIQUE = JSON.stringify({ unknown: features.length, rows: 'u'.repeat(100_000) });
      await respond(captureId, { url: 'https://blog.example.com/api/big', body: UNIQUE });
      await respond(captureId, { url: 'https://blog.example.com/large.txt', body: LARGE, mime: 'text/plain' });
      const local = await queuedEntries(captureId);
      server.stalls = false;
      answer();
      Object.assign(upload.TIMEOUTS, defaultTimeouts);
      await send({ type: 'flush' });
      const sentOps = ops(captureId);
      const sent = chunks(captureId).flatMap((c) => c.entries);
      const record = await store.getCapture(captureId);
      await stopAndDrain();
      const takes = features.includes('blobs');
      check(`a Start whose handshake did not answer files its large bodies as blobs, held until a handshake answers${takes ? ', which uploads them to a server that takes them' : ', and inline to a server that does not'}`, () => {
        assert.equal(policy.server, 'unknown');
        assert.deepEqual(contentOf(local[0])._blob, { digest: sha256(Buffer.from(UNIQUE)), bytes: Buffer.byteLength(UNIQUE) });
        assert.deepEqual([contentOf(local[1]).text === LARGE, '_blob' in contentOf(local[1])], [true, false]);
        const [big, large] = sent.map(contentOf);
        assert.deepEqual([big._blob?.digest ?? null, big.text === UNIQUE], takes ? [sha256(Buffer.from(UNIQUE)), false] : [null, true]);
        assert.equal(large.text === LARGE, true);
        assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob'), takes ? ['have', 'blob'] : []);
        assert.equal(record.blobsOff, takes ? null : 'handshake');
      });
    }
    server.maxChunkBytes = limit;
    server.features = ['policy', 'events', 'blobs'];
  }

  {
    // Network only, and a capping Custom, against a server that offers
    // blobs: neither keeps every body with no limit, the bodies of Full
    // site, the one preset that uses the feature (design 2.2). Their bodies
    // go inline, as to a server without it, and nothing is asked or
    // uploaded.
    for (const [label, record] of [
      ['network-only', null],
      ['all-capped', { ...FULL, maxBodyBytes: 2_000_000 }],
    ]) {
      storage.record = record;
      const { captureId, policy } = await send({ type: 'start', label: `blobs-${label}`, project: 'blog' });
      await respond(captureId, { url: 'https://blog.example.com/api/big', body: BIG });
      const local = await queuedEntries(captureId);
      const status = await send({ type: 'status' });
      await send({ type: 'flush' });
      const sentOps = ops(captureId);
      const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
      await stopAndDrain();
      check(`${label === 'network-only' ? 'Network only' : 'Bodies All with a cap'} files no blob on a server that offers them: its large body goes inline, and the popup counts no blobs`, () => {
        assert.equal(policy.server.blobs, true);
        assert.deepEqual([contentOf(local[0]).text === BIG, '_blob' in contentOf(local[0])], [true, false]);
        assert.equal(contentOf(chunk.entries[0]).text === BIG, true);
        assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob'), []);
        assert.equal(status.blobs, null);
      });
    }
    storage.record = FULL;
  }

  {
    // A worker restarted while Chrome still reads a Save .har's file, as
    // while the person keeps the Save As dialog open: the file is the
    // offscreen document's, which the new worker keeps open until the
    // download is done, when it lets the file go. Closed as soon as nothing
    // recorded or uploaded, the document took the file with it.
    savesHeld.hold = true;
    await send({ type: 'download', captureId: null });
    const { url } = downloads.at(-1);
    const id = downloads.length;
    const stoppedWorker = listeners.downloadChanged;
    await import('../background.js?save-restart');
    // Time for the new worker's start, and the drain it runs after.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterRestart = { open: keepalive.open, held: objectUrls.has(url) };
    savesHeld.hold = false;
    for (const done of savesHeld.pending.splice(0)) done();
    await until(() => !keepalive.open, 'the offscreen document closed after the download');
    // The stopped worker's own timer for the file, which a stopped worker
    // does not have, let go so that Node exits.
    stoppedWorker({ id, state: { previous: 'in_progress', current: 'complete' } });
    check("a worker restarted while a Save .har is downloading keeps the offscreen document, and its file, until the download is done", () => {
      assert.deepEqual(afterRestart, { open: true, held: true });
      assert.equal(objectUrls.has(url), false);
      assert.deepEqual(sessionStorage.netcaptureSaves ?? {}, {});
    });
  }

  {
    // The blob a body made cannot be written, on any try of its write, as
    // when Chrome fails to write it (DataError "Failed to write blobs"):
    // the entry is queued all the same, that body left out and marked
    // 'write-failed', so that its request is recorded, and the popup counts
    // the body as not kept. The body after it is filed as a blob as before.
    const holdsBlob = (value) => value instanceof Blob || (value !== null && typeof value === 'object' && Object.values(value).some(holdsBlob));
    const OTHER_BIG = JSON.stringify({ other: 'o'.repeat(100_000) });
    const { captureId } = await send({ type: 'start', label: 'blobs-write-failed', project: 'blog' });
    for (let i = 0; i < (store.WRITE_ATTEMPTS ?? 1); i++) idb.abort((ops) => ops.some(([, op, , value]) => op === 'put' && holdsBlob(value)));
    const first = await respond(captureId, { url: 'https://blog.example.com/api/unwritable', body: BIG }).then(() => null, (err) => err);
    await respond(captureId, { url: 'https://blog.example.com/api/after', body: OTHER_BIG });
    const local = await queuedEntries(captureId);
    const rows = await store.blobRows(captureId, [sha256(Buffer.from(BIG)), sha256(Buffer.from(OTHER_BIG))]);
    const status = await send({ type: 'status' });
    await stopAndDrain();
    check("a body whose blob cannot be written is left out of its entry, marked 'write-failed', and its request recorded", () => {
      assert.equal(first, null, String(first));
      assert.deepEqual(
        local.map((e) => [e.request.url, contentOf(e)]),
        [
          ['https://blog.example.com/api/unwritable', { size: Buffer.byteLength(BIG), mimeType: 'application/json', _bodySkipped: 'write-failed' }],
          ['https://blog.example.com/api/after', { size: Buffer.byteLength(OTHER_BIG), mimeType: 'application/json', _blob: { digest: sha256(Buffer.from(OTHER_BIG)), bytes: Buffer.byteLength(OTHER_BIG) } }],
        ],
      );
      assert.deepEqual(rows.map((r) => r?.uses), [undefined, 1]);
    });
    check('and the status the popup reads counts it as a body not kept, with what failed it', () => {
      assert.deepEqual(status.notKept, { entries: 0, bodies: 1, pages: 0, events: 0, error: 'DataError: Failed to write blobs (Error)' });
    });
  }

  {
    // Both of an entry's bodies are blobs, which cannot be written: each is
    // left out, and each is counted.
    const { captureId } = await send({ type: 'start', label: 'blobs-both-unwritable', project: 'blog' });
    const POSTED = 'p'.repeat(150_000);
    const unwritable = idb.failEvery((name, method) => name === 'payloads' && method === 'put');
    const id = 'both-unwritable';
    bodies[id] = BIG;
    listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: id,
      wallTime: 1_764_000_000,
      timestamp: 1000,
      type: 'Fetch',
      request: { url: 'https://blog.example.com/api/both-unwritable', method: 'POST', headers: { 'Content-Type': 'text/plain' }, postData: POSTED, hasPostData: true },
    });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 200, mimeType: 'application/json', headers: {} } });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.dataReceived', { requestId: id, dataLength: BIG.length, encodedDataLength: BIG.length });
    listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.5, encodedDataLength: BIG.length });
    await settled(async () => (await queuedFor(captureId)) === 1);
    unwritable.stop();
    const [local] = await queuedEntries(captureId);
    const status = await send({ type: 'status' });
    await stopAndDrain();
    check("an entry both of whose bodies cannot be written has each left out, and counts two bodies not kept", () => {
      assert.deepEqual([local?.request.postData._bodySkipped, local?.response.content._bodySkipped], ['write-failed', 'write-failed']);
      assert.deepEqual(status.notKept, { entries: 0, bodies: 2, pages: 0, events: 0, error: 'Error: QuotaExceededError: the disk is full' });
    });
  }

  {
    // The disk is full for the entry itself too: without its bodies it
    // cannot be queued either, and is counted as a request lost.
    const { captureId } = await send({ type: 'start', label: 'blobs-nothing-kept', project: 'blog' });
    const full = idb.failEvery((name, method) => name === 'entries' && method === 'add');
    await respond(captureId, { url: 'https://blog.example.com/api/nothing-kept', body: BIG, queued: false });
    await settled(async () => (await send({ type: 'status' })).notKept);
    full.stop();
    const status = await send({ type: 'status' });
    const local = await queuedEntries(captureId);
    await stopAndDrain();
    check('an entry that cannot be queued even without its bodies is counted as a request not kept', () => {
      assert.deepEqual(local, []);
      assert.deepEqual(status.notKept, { entries: 1, bodies: 0, pages: 0, events: 0, error: 'Error: QuotaExceededError: the disk is full' });
    });
  }

  {
    // A server without the feature: bodies inline, as before, and no op of it.
    server.features = ['policy', 'events'];
    const { captureId, policy } = await send({ type: 'start', label: 'no-blobs', project: 'blog' });
    await respond(captureId, { url: 'https://blog.example.com/api/big', body: BIG });
    await send({ type: 'flush' });
    const sentOps = ops(captureId);
    const chunk = chunks(captureId).filter((c) => c.entries.length).at(-1);
    await stopAndDrain();
    check('against a server without blobs a large body goes inline, as before, and nothing is asked or uploaded', () => {
      assert.equal(policy.server.blobs, false);
      assert.equal(contentOf(chunk.entries[0]).text, BIG);
      assert.equal('_blob' in contentOf(chunk.entries[0]), false);
      assert.deepEqual(sentOps.filter((op) => op === 'have' || op === 'blob'), []);
    });
  }

  storage.record = null;
  server.features = null;
}

// --- a write that fails ------------------------------------------------------
/** A request, with no body so that its entry is filed at once. */
const get = (id) => {
  bodies[id] = '';
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: id,
    wallTime: 1_762_000_000,
    timestamp: 1000,
    type: 'Fetch',
    request: { url: `https://example.com/${id}`, method: 'GET', headers: {} },
  });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: id, type: 'Fetch', response: { status: 204, mimeType: 'text/plain', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: id, timestamp: 1000.1, encodedDataLength: 0 });
};
const adding = (name, method) => name === 'entries' && method === 'add';

{
  // An IndexedDB write that fails, as when the disk is full for a moment:
  // it is tried again, and the entry it was for kept. One that fails on
  // every try loses its entry, which the popup counts, and those after it
  // are stored all the same. The writes go one after another on a chain,
  // and one that failed used to fail every write after it, unseen, for the
  // rest of the capture.
  const { captureId } = await send({ type: 'start', label: 'write-fails', project: 'acme-shop' });
  idb.fail(adding);
  get('write-fails-1');
  await settled(async () => (await queuedFor(captureId)) === 1);
  for (let i = 0; i < (store.WRITE_ATTEMPTS ?? 1); i++) idb.fail(adding);
  get('write-fails-2');
  await settled(async () => (await send({ type: 'status' })).notKept?.entries === 1);
  get('write-fails-3');
  await settled(async () => (await queuedFor(captureId)) >= 2);
  const status = await send({ type: 'status' });
  await stopAndDrain();
  const sent = chunks(captureId).flatMap((c) => c.entries.map((e) => e.request.url));
  check('an IndexedDB write that fails is tried again, and its entry kept', () => assert.ok(sent.includes('https://example.com/write-fails-1'), JSON.stringify(sent)));
  check('one that fails on every try loses its entry only, which the popup counts: the entries after it are stored, and uploaded', () => {
    assert.deepEqual(sent, ['https://example.com/write-fails-1', 'https://example.com/write-fails-3']);
    assert.deepEqual(status.notKept, { entries: 1, bodies: 0, pages: 0, events: 0, error: 'Error: QuotaExceededError: the disk is full' });
  });
}

{
  // What a capture could not keep is not forgotten by a worker restart: the
  // resumed capture goes on counting from it, and the popup says the sum.
  const { captureId } = await send({ type: 'start', label: 'write-fails-resume', project: 'acme-shop' });
  const before = idb.failEvery(adding);
  get('resume-fails-1');
  await until(() => storage.recorderState?.notKept?.entries === 1, 'the failure in the stored state');
  before.stop();
  const handshakes = server.handshakes;
  await import('../background.js?not-kept-restart');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  const after = idb.failEvery(adding);
  get('resume-fails-2');
  await settled(async () => (await send({ type: 'status' })).notKept?.entries > 1);
  after.stop();
  const status = await send({ type: 'status' });
  await stopAndDrain();
  check('a capture resumed after a restart counts what it could not keep on from what it had counted', () => {
    assert.deepEqual(status.notKept, { entries: 2, bodies: 0, pages: 0, events: 0, error: 'Error: QuotaExceededError: the disk is full' });
  });
}

{
  // A page and an event whose writes fail on every try are counted as not
  // kept, as an entry is, and what is recorded after them is kept.
  server.features = ['policy', 'events'];
  storage.record = ACTIONS;
  const T = { tabId: 7 };
  const { captureId } = await send({ type: 'start', label: 'write-fails-page', project: 'blog' });
  await eventSeen(captureId, (e) => e.kind === 'session', 'the session');
  const eventsFail = idb.failEvery((name, method) => name === 'events' && method === 'add');
  await send({ type: 'mark', text: 'not kept', windowId: 1 });
  await settled(async () => (await send({ type: 'status' })).notKept?.events === 1);
  eventsFail.stop();
  const pagesFail = idb.failEvery((name, method) => name === 'pages' && method === 'add');
  listeners.debuggerEvent(T, 'Network.requestWillBeSent', {
    requestId: 'WF-NAV', loaderId: 'WF-NAV', frameId: 'F7', wallTime: 1_789_000_300, timestamp: 90, type: 'Document',
    request: { url: 'https://example.com/unkept', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent(T, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'WF-NAV', url: 'https://example.com/unkept' }, type: 'Navigation' });
  await settled(async () => (await send({ type: 'status' })).notKept?.pages === 1);
  pagesFail.stop();
  await send({ type: 'mark', text: 'kept', windowId: 1 });
  await eventSeen(captureId, (e) => e.kind === 'mark' && e.text === 'kept', 'the mark after');
  const status = await send({ type: 'status' });
  await stopAndDrain();
  const marks = sentEvents(captureId).filter((e) => e.kind === 'mark').map((e) => e.text);
  const pages = chunks(captureId).flatMap((c) => c.pages ?? []).map((p) => p.title);
  check('a page and an event whose writes fail on every try are counted as not kept, and what follows them is kept', () => {
    assert.deepEqual(status.notKept, { entries: 0, bodies: 0, pages: 1, events: 1, error: 'Error: QuotaExceededError: the disk is full' });
    assert.deepEqual(marks, ['kept']);
    assert.equal(pages.includes('https://example.com/unkept'), false, JSON.stringify(pages));
  });
  storage.record = null;
  server.features = null;
}

// --- page titles ------------------------------------------------------------
{
  // Network only: a page is titled with its document's title, which the
  // worker reads with chrome.tabs.get at DOMContentLoaded; a tab open at
  // Start gets a page at once.
  const T = { tabId: 7 };
  tabs[0].title = 'Example Domain';
  tabs[1].title = 'Other – Example';
  const capture = await send({ type: 'start', label: 'page-titles', project: 'blog' });
  const { captureId } = capture;
  listeners.debuggerEvent(T, 'Network.requestWillBeSent', {
    requestId: 'TITLED', loaderId: 'TITLED', frameId: 'F7', wallTime: 1_789_000_100, timestamp: 70, type: 'Document',
    request: { url: 'https://example.com/titled', method: 'GET', headers: {} },
  });
  listeners.debuggerEvent(T, 'Page.frameNavigated', { frame: { id: 'F7', loaderId: 'TITLED', url: 'https://example.com/titled' }, type: 'Navigation' });
  Object.assign(tabs[0], { url: 'https://example.com/titled', title: 'Titled – Example' });
  listeners.debuggerEvent(T, 'Page.domContentEventFired', { timestamp: 70.5 });
  await stopAndDrain();
  const pages = new Map();
  for (const page of chunks(captureId).flatMap((c) => c.pages || [])) pages.set(page.id, page);
  const titled = [...pages.values()].filter((p) => p._tabId === 7 && !p._baseline);

  const baselines = [...pages.values()].filter((p) => p._baseline);

  check("a page is uploaded titled with its document's title", () =>
    assert.deepEqual(titled.map((p) => p.title), ['Titled – Example']));
  check('each tab open at Start gets a page at once, marked _baseline, titled with its document', () =>
    assert.deepEqual(baselines.map((p) => [p._tabId, p.title]).sort(), [[7, 'Example Domain'], [9, 'Other – Example']]));
  check('without Actions too, and without a navigate event', () => assert.equal(capture.policy?.actions, false));
  delete tabs[0].title;
  delete tabs[1].title;
  tabs[0].url = 'https://example.com/';
}

// --- snapshots and screenshots ---------------------------------------------
{
  // Custom with Actions, Snapshots and Screenshots, text bodies: on a server
  // with blobs, the page's stylesheet is a blob at any size, a snapshot
  // surveys the tab's frames and has each serialize itself, its documents
  // and the screenshot after it are uploaded without a `have`, the
  // stylesheet with one, and the events name them all.
  const SHOTS = { ...ACTIONS, snapshots: true, screenshots: true, reloadAtStart: true };
  const wasActive = tabs.map((tab) => tab.active);
  tabs.forEach((tab) => (tab.active = tab.id === 7));
  storage.record = SHOTS;
  server.features = ['policy', 'events', 'blobs'];
  const history = screenshots.history;
  screenshots.history = { currentIndex: 1, entries: [{ id: 1, url: 'https://example.com/' }, { id: 2, url: 'https://example.com/', transitionType: 'form_submit' }] };
  const commandsBefore = commands.length;
  const css = '.page { color: teal; }';
  /** What each frame answers: the top frame's agent, and a card frame of another site in it, 320 x 160. */
  frameAnswers.reports = (tabId, injection) => {
    if (injection.func.name === 'surveyFrame') {
      return [
        { frameId: 0, documentId: 'DOC0', result: { path: [], url: 'https://example.com/', top: true, touched: false, visible: true, children: [{ i: 0, url: 'https://pay.example.org/card', w: 320, h: 160, shown: true, readable: false }] } },
        { frameId: 4, documentId: 'DOC4', result: { path: [0], url: 'https://pay.example.org/card', top: false, touched: false, visible: true, children: [] } },
      ];
    }
    if (injection.func.name === 'serializeFrame') {
      const [request] = injection.args;
      if (injection.target.documentIds?.[0] === 'DOC4') return [{ frameId: 4, documentId: 'DOC4', result: { results: [{ path: [0], html: '<p>card ••••••••</p>', url: 'https://pay.example.org/card', nodes: 2, urls: [], parts: [], reused: [] }] } }];
      return [
        {
          frameId: 0,
          documentId: 'DOC0',
          result: {
            results: [
              {
                path: [],
                html: `<!DOCTYPE html><html><head></head><body><link rel="stylesheet" href="../w/https/example.com/site.css"><iframe src="nc-frame:${request.nonce}:0"></iframe></body></html>`,
                url: 'https://example.com/',
                title: 'Example',
                nodes: 6,
                ms: 3.2,
                viewport: { w: 1280, h: 800, dpr: 2, x: 0, y: 0 },
                urls: ['https://example.com/site.css', 'https://example.com/gone.png'],
                parts: [],
                reused: [],
              },
            ],
          },
        },
      ];
    }
    return [{ frameId: 0, result: { path: [], ignored: [] } }];
  };
  const capture = await send({ type: 'start', label: 'snapshots', project: 'blog' });
  const { captureId } = capture;
  await until(() => commands.slice(commandsBefore).some((c) => c.method === 'Page.navigate'), 'the tab open at Start loaded again');
  const reloads = commands.slice(commandsBefore).filter((c) => ['Page.reload', 'Page.navigate'].includes(c.method));
  const top = await helloFrom(contentScript());
  const port = await agentPortFrom(contentScript());
  // The page's stylesheet, small, as Chrome reports it.
  bodies['css-1'] = css;
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: 'css-1', loaderId: 'L1', wallTime: 1_762_000_000, timestamp: 2000, type: 'Stylesheet', request: { url: 'https://example.com/site.css', method: 'GET', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'css-1', type: 'Stylesheet', response: { status: 200, mimeType: 'text/css', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'css-1', timestamp: 2000.1, encodedDataLength: css.length });
  let asset;
  for (const deadline = Date.now() + 5000; !(asset = (await store.assetRows(captureId))[0]); ) {
    if (Date.now() > deadline) throw new Error('the stylesheet was not kept in the assets map');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  port.post({ t: 'snap', item: { at: Date.now(), url: 'https://example.com/', reason: 'action', visible: true } });
  const snapshot = await eventSeen(captureId, (e) => e.kind === 'snapshot' && !e.skipped, 'the snapshot');
  const shot = await eventSeen(captureId, (e) => e.kind === 'screenshot', 'the screenshot');
  const surveys = scriptCalls.filter((q) => q.func === 'surveyFrame');
  const serialized = scriptCalls.filter((q) => q.func === 'serializeFrame');
  const from = server.posts.length;
  await send({ type: 'flush' });
  const sent = server.posts.slice(from).filter((p) => p.captureId === captureId);
  // Snapshot now, and Stop.
  const manual = await send({ type: 'snapshot', text: 'here', windowId: 1 });
  await eventSeen(captureId, (e) => e.kind === 'snapshot' && e.reason === 'manual', 'the snapshot of Snapshot now');
  const state = await send({ type: 'status' });
  await stopAndDrain();
  const events = sentEvents(captureId);
  const kept = server.blobs.get('blog');
  check('the policy pins snapshots and screenshots on a server with blobs, and agents ask for snapshots', () => {
    assert.deepEqual([capture.policy.snapshots, capture.policy.screenshots, capture.policy.reloadAtStart, 'off' in capture.policy], [true, true, true, false]);
    assert.deepEqual(top.policy, { actions: true, outlines: false, snapshots: true, maskCredentials: true });
  });
  check('a tab open at Start whose page a form submitted is loaded again at its URL, never submitted again', () =>
    assert.deepEqual(reloads.map((c) => [c.target.tabId, c.method, c.params]).filter(([tabId]) => tabId === 7), [[7, 'Page.navigate', { url: 'https://example.com/' }]]));
  check("with snapshots, the page's stylesheet is a blob at any size, which the assets map names", () => {
    assert.deepEqual([asset.url, asset.digest, asset.mimeType], ['https://example.com/site.css', sha256(Buffer.from(css)), 'text/css']);
  });
  check("a snapshot surveys every frame of the tab, has the top frame and the card frame serialize themselves by their documents, and records one event of both", () => {
    assert.ok(surveys.length >= 1 && surveys.every((q) => q.allFrames === true));
    assert.deepEqual(serialized.slice(0, 2).map((q) => q.target.documentIds), [['DOC0'], ['DOC4']]);
    assert.equal(serialized[0].args[0].cacheKey, captureId);
    assert.deepEqual([snapshot.reason, snapshot.tab, snapshot.top, snapshot.title, snapshot.nodes, snapshot.missing], ['action', 7, true, 'Example', 8, 1]);
    assert.deepEqual(snapshot.detail.frames.map((f) => [f.path, f.url]), [[[0], 'https://pay.example.org/card']]);
    assert.deepEqual(snapshot.detail.resources, [{ url: 'https://example.com/site.css', mimeType: 'text/css', _blob: { digest: asset.digest, bytes: css.length } }]);
  });
  check('a screenshot follows it, of the visual viewport as WebP at one pixel per CSS pixel, its image a blob', () => {
    const asked = commands.find((c) => c.method === 'Page.captureScreenshot');
    assert.deepEqual(asked.params, { format: 'webp', quality: 60, clip: { x: 0, y: 0, width: 1280, height: 800, scale: 0.5 } });
    assert.deepEqual([shot.w, shot.h, shot.detail.image.mimeType, shot.detail.image.encoding], [1280, 800, 'image/webp', 'base64']);
  });
  check("before the chunk, `have` asks about the stylesheet only, and the documents and the screenshot are uploaded without asking; the chunk's references are counted", () => {
    const ops = sent.map((p) => p.op);
    const have = sent.find((p) => p.op === 'have');
    assert.deepEqual(have?.digests, [asset.digest]);
    const uploaded = sent.filter((p) => p.op === 'blob').map((p) => p.digest);
    assert.ok([snapshot.detail.doc._blob.digest, snapshot.detail.frames[0].doc._blob.digest, shot.detail.image._blob.digest, asset.digest].every((d) => uploaded.includes(d)), JSON.stringify(uploaded));
    assert.ok(ops.indexOf('chunk') > ops.lastIndexOf('blob'), ops.join(','));
    assert.ok(kept.has(snapshot.detail.doc._blob.digest));
  });
  check('Snapshot now takes a snapshot naming its mark, and Stop one of each tab it records; the popup counts them', () => {
    assert.equal(manual.error, undefined);
    const mark = events.find((e) => e.kind === 'mark' && e.text === 'here');
    assert.equal(events.find((e) => e.kind === 'snapshot' && e.reason === 'manual')?.of, mark.id);
    assert.ok(events.some((e) => e.kind === 'snapshot' && e.reason === 'stop'), JSON.stringify(events.map((e) => [e.kind, e.reason])));
    assert.ok(state.snapshots >= 2 && state.screenshots >= 1, JSON.stringify([state.snapshots, state.screenshots]));
  });
  screenshots.history = history;
  tabs.forEach((tab, i) => (tab.active = wasActive[i]));
  frameAnswers.reports = (tabId) => [{ frameId: 0, result: { path: [], ignored: [] } }];
  storage.record = null;
  server.features = null;
}
{
  // Reload open tabs at Start, by what the tab's current entry says of how
  // it was reached: only one reached by a GET is reloaded, as DevTools'
  // Page.reload sends again what the entry was loaded with, a POST
  // included, with no prompt; an entry a person reloaded says `reload`,
  // whatever it was first, and any other is loaded again at its URL.
  const history = screenshots.history;
  storage.record = { ...ACTIONS, actions: false, reloadAtStart: true };
  server.features = ['policy', 'events'];
  const asked = {};
  for (const transitionType of ['reload', 'form_submit', 'other', 'typed', 'link']) {
    screenshots.history = { currentIndex: 0, entries: [{ id: 1, url: 'https://example.com/', transitionType }] };
    const before = commands.length;
    await send({ type: 'start', label: `reload-${transitionType}`, project: 'blog' });
    await until(() => commands.slice(before).some((c) => c.target.tabId === 7 && ['Page.reload', 'Page.navigate'].includes(c.method)), `the tab open at Start loaded again (${transitionType})`);
    asked[transitionType] = commands
      .slice(before)
      .filter((c) => c.target.tabId === 7 && ['Page.reload', 'Page.navigate'].includes(c.method))
      .map((c) => [c.method, c.params]);
    await stopAndDrain();
  }
  check('a tab open at Start is reloaded only when its entry was reached by a GET; one a person reloaded, or a form submitted, or any other, is loaded again at its URL', () => {
    const navigate = [['Page.navigate', { url: 'https://example.com/' }]];
    const reload = [['Page.reload', { ignoreCache: true }]];
    assert.deepEqual(asked, { reload: navigate, form_submit: navigate, other: navigate, typed: reload, link: reload });
  });
  screenshots.history = history;
  storage.record = null;
  server.features = null;
}
{
  // Page snapshots alone, without Actions or Outlines: the agent is armed
  // to ask for snapshots, and records no action.
  storage.record = { ...ACTIONS, actions: false, snapshots: true };
  server.features = ['policy', 'events', 'blobs'];
  frameAnswers.reports = (tabId, injection) => {
    if (injection.func.name === 'surveyFrame') return [{ frameId: 0, documentId: 'DOCA', result: { path: [], url: 'https://example.com/', top: true, visible: true, children: [] } }];
    if (injection.func.name === 'serializeFrame') return [{ frameId: 0, documentId: 'DOCA', result: { results: [{ path: [], html: '<!DOCTYPE html><p>alone</p>', url: 'https://example.com/', nodes: 2, urls: [], parts: [], reused: [] }] } }];
    return [{ frameId: 0, result: { path: [], ignored: [] } }];
  };
  const capture = await send({ type: 'start', label: 'snapshots-alone', project: 'blog' });
  const top = await helloFrom(contentScript());
  const port = await agentPortFrom(contentScript());
  port.post({ t: 'acts', items: [{ kind: 'click', at: Date.now(), button: 0, count: 1, a: 'ab12cd:1', target: SAVE_BUTTON }] });
  port.post({ t: 'snap', item: { at: Date.now(), url: 'https://example.com/', reason: 'load', visible: true } });
  const snapshot = await eventSeen(capture.captureId, (e) => e.kind === 'snapshot' && !e.skipped, 'the snapshot of snapshots alone');
  await stopAndDrain();
  const kinds = sentEvents(capture.captureId).map((e) => e.kind);
  check('Page snapshots alone arm agents that ask for snapshots and record no action, and snapshot the page', () => {
    assert.deepEqual(top.policy, { actions: false, outlines: false, snapshots: true, maskCredentials: true });
    assert.equal(snapshot.reason, 'load');
    assert.ok(!kinds.includes('click') && kinds.includes('session') && kinds.includes('snapshot'), kinds.join(','));
  });
  frameAnswers.reports = (tabId) => [{ frameId: 0, result: { path: [], ignored: [] } }];
  storage.record = null;
  server.features = null;
}
{
  // What cannot be written, on any try of its write. A stylesheet whose
  // blob is not kept is left out of its entry, and the assets map does not
  // name it, so that no snapshot does. A snapshot whose blobs are not kept
  // has no version without them: it is lost whole, counted, and its agents
  // are not told of its parts, which they then send again.
  const { referencesOf } = await import('../blobs.js');
  storage.record = { ...ACTIONS, actions: false, snapshots: true };
  server.features = ['policy', 'events', 'blobs'];
  const css = '.lost { color: teal; }';
  let walks = 0;
  frameAnswers.reports = (tabId, injection) => {
    if (injection.func.name === 'surveyFrame') return [{ frameId: 0, documentId: 'DOCW', result: { path: [], url: 'https://example.com/', top: true, visible: true, children: [] } }];
    if (injection.func.name === 'serializeFrame') {
      const [{ nonce }] = injection.args;
      walks += 1;
      const part = `nc-part:${nonce}:0`;
      return [{ frameId: 0, documentId: 'DOCW', result: { results: [{ path: [], html: `<!DOCTYPE html><p>walk ${walks}</p><link rel="stylesheet" href="../b/${part}.css">`, url: 'https://example.com/', nodes: 2, urls: ['https://example.com/site.css'], parts: [{ part, mimeType: 'text/css', text: `.walk-${walks} { color: red; }` }], reused: [] }] } }];
    }
    return [{ frameId: 0, result: { path: [], ignored: [] } }];
  };
  const holdsBlob = (value) => value instanceof Blob || (value !== null && typeof value === 'object' && Object.values(value).some(holdsBlob));
  const settled = async (cond, what) => {
    for (const deadline = Date.now() + 5000; !(await cond()); await new Promise((resolve) => setTimeout(resolve, 5))) {
      if (Date.now() > deadline) throw new Error(`${what} did not happen within 5 s`);
    }
  };
  const { captureId } = await send({ type: 'start', label: 'snapshots-not-kept', project: 'blog' });
  await helloFrom(contentScript());
  const port = await agentPortFrom(contentScript());
  for (let i = 0; i < store.WRITE_ATTEMPTS; i++) idb.abort((ops) => ops.some(([name]) => name === 'assets') && ops.some(([, op, , value]) => op === 'put' && holdsBlob(value)));
  bodies['css-lost'] = css;
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: 'css-lost', loaderId: 'L1', wallTime: 1_762_000_000, timestamp: 2000, type: 'Stylesheet', request: { url: 'https://example.com/site.css', method: 'GET', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'css-lost', type: 'Stylesheet', response: { status: 200, mimeType: 'text/css', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'css-lost', timestamp: 2000.1, encodedDataLength: css.length });
  await settled(async () => (await send({ type: 'status' })).notKept?.bodies === 1, 'the stylesheet counted as a body not kept');
  const assetsAfter = await store.assetRows(captureId);
  const doneBefore = scriptCalls.filter((q) => q.func === 'snapDoneIn').length;
  port.post({ t: 'snap', item: { at: Date.now(), url: 'https://example.com/', reason: 'load', visible: true } });
  const stored = await eventSeen(captureId, (e) => e.kind === 'snapshot' && e.reason === 'load', 'the snapshot that names no stylesheet');
  await until(() => scriptCalls.filter((q) => q.func === 'snapDoneIn').length > doneBefore, 'its agent told of its parts');
  const doneStored = scriptCalls.filter((q) => q.func === 'snapDoneIn').length;
  // Snapshot now's: its blobs and its event fail together.
  for (let i = 0; i < store.WRITE_ATTEMPTS; i++) idb.abort((ops) => ops.some(([name]) => name === 'events') && ops.some(([, op, , value]) => op === 'put' && holdsBlob(value)));
  await send({ type: 'snapshot', text: 'lost', windowId: 1 });
  await settled(async () => (await send({ type: 'status' })).notKept?.events === 1, 'the snapshot counted as an event not kept');
  const eventsAfter = (await store.readAll(captureId, ['events'])).events;
  const blobsAfter = (await store.blobRows(captureId, [sha256(Buffer.from(`.walk-${walks} { color: red; }`))]))[0];
  const status = await send({ type: 'status' });
  const doneLost = scriptCalls.filter((q) => q.func === 'snapDoneIn').length;
  await stopAndDrain();
  const sent = sentEvents(captureId).filter((e) => e.kind === 'snapshot');
  const held = server.blobs.get('blog');
  const [entryKept] = chunks(captureId).flatMap((c) => c.entries ?? []);
  check("a stylesheet whose blob cannot be written is left out of its entry, and the assets map does not name it", () => {
    assert.equal(entryKept.response.content._bodySkipped, 'write-failed');
    assert.deepEqual(assetsAfter, []);
    assert.deepEqual([stored.missing, stored.detail.resources], [1, []]);
  });
  check('a snapshot whose blobs cannot be written is counted as an event not kept, and leaves no event and no blob', () => {
    assert.deepEqual([status.notKept.entries, status.notKept.bodies, status.notKept.pages, status.notKept.events], [0, 1, 0, 1]);
    assert.ok(!eventsAfter.some((e) => e.reason === 'manual'), JSON.stringify(eventsAfter.map((e) => [e.kind, e.reason])));
    assert.equal(blobsAfter, undefined);
  });
  check('its agents are not told of its parts, as they are of a snapshot stored', () => assert.equal(doneLost, doneStored));
  check('and the snapshots stored after it have every blob they name', () => {
    assert.ok(sent.some((e) => e.reason === 'stop') && !sent.some((e) => e.reason === 'manual'), JSON.stringify(sent.map((e) => e.reason)));
    for (const event of sent) for (const digest of referencesOf([], [event])) assert.ok(held.has(digest), digest);
  });
  frameAnswers.reports = (tabId) => [{ frameId: 0, result: { path: [], ignored: [] } }];
  storage.record = null;
  server.features = null;
}
{
  // Outlines and Screenshots without snapshots: a screenshot follows each
  // top-frame outline, and Snapshot now and Stop take one each, not one for
  // their outline and another of their own.
  storage.record = { ...ACTIONS, outlines: true, screenshots: true };
  server.features = ['policy', 'events', 'blobs'];
  const wasActive = tabs.map((tab) => tab.active);
  tabs.forEach((tab) => (tab.active = tab.id === 7));
  const capture = await send({ type: 'start', label: 'outline-shots', project: 'blog' });
  const { captureId } = capture;
  const port = await agentPortFrom(contentScript());
  const viewport = { w: 800, h: 600, dpr: 1, x: 0, y: 0 };
  port.post({ t: 'outline', item: { at: Date.now(), url: 'https://example.com/', reason: 'load', title: 'Example', viewport, total: 3, nodes: [{ d: 0, role: 'main' }] } });
  await eventSeen(captureId, (e) => e.kind === 'screenshot' && e.reason === 'load', 'the screenshot of the load outline');
  // Snapshot now: the agent answers the worker's ask with its outline.
  const asked = tabMessages.length;
  await send({ type: 'snapshot', text: 'here', windowId: 1 });
  await until(() => tabMessages.slice(asked).some((m) => m.msg.t === 'outline'), 'Snapshot now asked the agents for their outlines');
  port.post({ t: 'outline', item: { at: Date.now(), url: 'https://example.com/', reason: 'manual', title: 'Example', viewport, total: 4, nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'button', name: 'Save' }] } });
  await eventSeen(captureId, (e) => e.kind === 'outline' && e.reason === 'manual', 'the outline of Snapshot now');
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Stop: the agent's last outline, then the worker's own Stop screenshot.
  const answer = port.postMessage;
  port.postMessage = (msg) => {
    answer(msg);
    if (msg?.t !== 'final') return;
    port.post({ t: 'outline', item: { at: Date.now(), url: 'https://example.com/', reason: 'stop', title: 'Example', viewport, total: 5, nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'heading', name: 'Done' }] } });
    port.post({ t: 'flushed' });
  };
  await stopAndDrain();
  const shots = sentEvents(captureId).filter((e) => e.kind === 'screenshot');
  check('with Outlines and Screenshots and no snapshots, Snapshot now and Stop take one screenshot each, and an outline its own', () => {
    const count = (reason) => shots.filter((e) => e.reason === reason && !e.skipped).length;
    assert.deepEqual([count('load'), count('manual'), count('stop')], [1, 1, 1], JSON.stringify(shots.map((e) => [e.reason, e.skipped ?? null])));
  });
  tabs.forEach((tab, i) => (tab.active = wasActive[i]));
  storage.record = null;
  server.features = null;
}
{
  // The same on a server without blobs: snapshots and screenshots are
  // pinned off, and nothing is surveyed.
  storage.record = { ...ACTIONS, snapshots: true, screenshots: true };
  server.features = ['policy', 'events'];
  const queries = scriptCalls.length;
  const capture = await send({ type: 'start', label: 'no-blobs', project: 'blog' });
  const port = await agentPortFrom(contentScript());
  port.post({ t: 'snap', item: { at: Date.now(), url: 'https://example.com/', reason: 'load', visible: true } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await stopAndDrain();
  check('without blobs on the server, snapshots and screenshots are pinned off, and a request for one takes nothing', () => {
    assert.deepEqual([capture.policy.snapshots, capture.policy.screenshots, capture.policy.off], [false, false, { snapshots: 'server', screenshots: 'server' }]);
    assert.deepEqual(scriptCalls.slice(queries).filter((q) => q.func === 'surveyFrame'), []);
    assert.ok(!sentEvents(capture.captureId).some((e) => e.kind === 'snapshot' || e.kind === 'screenshot'));
  });
  storage.record = null;
  server.features = null;
}

// --- the background stream: the browser's log and storage --------------------
{
  // Nothing changes for a capture that does not opt in: Network only, Light
  // and Standard send none of the background stream's commands, on the tab
  // or on what is attached in it, and arm no agent to read storage.
  server.features = ['policy', 'events'];
  for (const [name, record] of [
    ['Network only', null],
    ['Light', { ...ACTIONS, preset: 'light' }],
    ['Standard', { ...ACTIONS, preset: 'standard', outlines: true }],
  ]) {
    storage.record = record;
    const sent = commands.length;
    const capture = await send({ type: 'start', label: `no-background-${name}`, project: 'blog' });
    sessions.set('7:NOBG1', { targetId: 'NB1', type: 'iframe', url: 'https://example.com/frame' });
    listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'NOBG1', targetInfo: { targetId: 'NB1', type: 'iframe', url: 'https://example.com/frame' } });
    await until(() => commands.slice(sent).some((c) => c.method === 'Network.enable' && c.target.sessionId === 'NOBG1'), `the frame enabled under ${name}`);
    const hello = await helloFrom(contentScript());
    const port = record ? await agentPortFrom(contentScript()) : null;
    listeners.debuggerEvent({ tabId: 7 }, 'Storage.indexedDBListUpdated', { origin: 'https://example.com', storageKey: 'https://example.com/', bucketId: '1' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await stopAndDrain();
    sessions.delete('7:NOBG1');
    const methods = commands.slice(sent).map((c) => c.method);
    check(`${name} sends no Log.enable, no Storage command and no Runtime.enable, on the tab or on a frame attached in it`, () => {
      assert.deepEqual(methods.filter((m) => m === 'Log.enable' || m === 'Runtime.enable' || m.startsWith('Storage.') || m.startsWith('DOMStorage.') || m.startsWith('IndexedDB.')), []);
      assert.ok(capture.policy.console !== 'browser' && capture.policy.storage !== 'changes', JSON.stringify(capture.policy));
    });
    check(`${name} arms no agent to read storage, nor asks one for schemas`, () => {
      if (!record) {
        assert.equal(hello.arm, false);
        return;
      }
      assert.equal(hello.arm, true);
      assert.ok(!('storage' in hello.policy), JSON.stringify(hello.policy));
      const arm = port.sent.find((m) => m.t === 'arm');
      assert.ok(arm && !('storage' in arm.policy) && !('schemas' in arm), JSON.stringify(arm));
      assert.ok(!port.sent.some((m) => m.t === 'idb'));
    });
  }
  storage.record = null;
  server.features = null;
}

{
  // Console alone: Log is enabled on every session of a recorded tab, and
  // the browser's warnings and errors are recorded, those it replays from
  // before the attach left out; no agent is registered for it.
  server.features = ['policy', 'events'];
  storage.record = { ...ACTIONS, actions: false, console: 'browser' };
  const injected = injections.length;
  const sent = commands.length;
  const capture = await send({ type: 'start', label: 'console', project: 'blog' });
  const { captureId } = capture;
  await until(() => commands.slice(sent).some((c) => c.method === 'Log.enable' && c.target.tabId === 7 && !c.target.sessionId), 'Log enabled on the tab');
  const enabledAt = Date.now();
  sessions.set('7:LOGS1', { targetId: 'W1', type: 'worker', url: 'https://example.com/worker.js' });
  listeners.debuggerEvent({ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'LOGS1', targetInfo: { targetId: 'W1', type: 'worker', url: 'https://example.com/worker.js' } });
  await until(() => commands.slice(sent).some((c) => c.method === 'Log.enable' && c.target.sessionId === 'LOGS1'), 'Log enabled on the worker');
  listeners.debuggerEvent({ tabId: 7 }, 'Log.entryAdded', { entry: { level: 'error', source: 'javascript', text: 'replayed', timestamp: enabledAt - 60_000 } });
  listeners.debuggerEvent({ tabId: 7 }, 'Log.entryAdded', { entry: { level: 'warning', source: 'deprecation', text: 'Deprecated thing', url: 'https://example.com/app.js?otp=482913', lineNumber: 3, timestamp: Date.now() + 5 } });
  listeners.debuggerEvent({ tabId: 7, sessionId: 'LOGS1' }, 'Log.entryAdded', { entry: { level: 'error', source: 'worker', text: 'from the worker', timestamp: Date.now() + 5 } });
  await eventSeen(captureId, (e) => e.kind === 'log' && e.text === 'from the worker', "the worker's message");
  // The extension's worker restarts. Chrome keeps the page worker's
  // session, its Log enabled by the old worker, and does not report it
  // attached again: what it logs after is recorded by the new worker.
  const handshakes = server.handshakes;
  const resumedAt = commands.length;
  await import('../background.js?console-resume');
  await until(() => server.handshakes > handshakes, "the restarted worker's resume");
  await until(() => commands.slice(resumedAt).some((c) => c.method === 'Log.enable' && c.target.tabId === 7 && !c.target.sessionId), 'Log enabled on the tab again');
  listeners.debuggerEvent({ tabId: 7, sessionId: 'LOGS1' }, 'Log.entryAdded', { entry: { level: 'error', source: 'worker', text: 'from the worker, after the restart', timestamp: Date.now() + 5 } });
  await eventSeen(captureId, (e) => e.kind === 'log' && e.text === 'from the worker, after the restart', "the worker's message after the restart");
  await stopAndDrain();
  const logs = sentEvents(captureId).filter((e) => e.kind === 'log');
  check('Console alone enables Log on the tab and on what is attached in it, registers no agent, and pins the console on', () => {
    assert.equal(capture.policy.console, 'browser');
    assert.equal(registered.size, 0);
    assert.equal(injections.length, injected);
    assert.ok(!commands.slice(sent).some((c) => c.method === 'Runtime.enable'), 'Runtime.enable is never sent');
  });
  check("the browser's warnings and errors are recorded as log events, masked, those replayed from before the attach left out", () => {
    assert.deepEqual(
      logs.map((e) => [e.text, e.level, e.url, e.worker]),
      [
        ['Deprecated thing', 'warning', 'https://example.com/app.js?otp=%5Bmasked%3Aone-time-code%5D', undefined],
        ['from the worker', 'error', undefined, undefined],
        ['from the worker, after the restart', 'error', undefined, undefined],
      ],
    );
  });
  check("after a restart of the extension's worker, a page worker attached before it is still heard, its Log not enabled again", () => {
    assert.ok(!commands.slice(resumedAt).some((c) => c.method === 'Log.enable' && c.target.sessionId === 'LOGS1'));
  });
  sessions.delete('7:LOGS1');
  storage.record = null;
  server.features = null;
}

{
  // Storage alone: the agent is registered and armed to read storage, which
  // its port sends; a top frame's page has its databases tracked, and a
  // change to them asks its agent for the schemas again; cookies gain their
  // attributes; Stop waits for what the agents read last.
  server.features = ['policy', 'events'];
  storage.record = { ...ACTIONS, actions: false, storage: 'changes' };
  // A card frame, the top frame's first, inside an element Never describe keeps out.
  storage.pageIgnore = ['.card-frame'];
  frameAnswers.reports = () => [{ frameId: 0, result: { path: [], ignored: [0] } }];
  bodies['ck.9'] = '{}';
  const sent = commands.length;
  const capture = await send({ type: 'start', label: 'storage', project: 'blog' });
  const { captureId } = capture;
  const registeredMeanwhile = new Map(registered);
  const top = await helloFrom(contentScript());
  const port = await agentPortFrom(contentScript());
  // A frame of the same origin, and one of another, armed after the top frame.
  const same = await agentPortFrom(contentScript({ frameId: 4, url: 'https://example.com/embed' }));
  const other = await agentPortFrom(contentScript({ frameId: 5, url: 'https://app.example.org/widget', tabUrl: 'https://example.com/' }));
  const cardFrame = contentScript({ frameId: 6, url: 'https://pay.example.test/card', tabUrl: 'https://example.com/' });
  const card = fakePort('netcapture-page', cardFrame);
  listeners.connect(card);
  card.post({ t: 'hello', url: cardFrame.url, top: false, path: [0], prerendering: false });
  await until(() => card.sent.length > 0, 'the card frame armed');
  card.post({ t: 'storage', item: { at: Date.now(), area: 'local', op: 'baseline', total: 1, items: [['cardSession', 'card-frame-secret']] } });
  card.post({ t: 'idb', item: { at: Date.now(), total: 1, databases: [{ name: 'pay', version: 1, stores: [] }] } });
  await until(() => commands.slice(sent).some((c) => c.method === 'Storage.trackIndexedDBForStorageKey'), 'the databases tracked');
  port.post({ t: 'storage', item: { at: Date.now(), area: 'local', op: 'baseline', total: 2, items: [['theme', 'dark'], ['password', 'never-recorded']] } });
  port.post({ t: 'storage', item: { at: Date.now(), area: 'local', ops: [{ op: 'set', key: 'theme', value: 'light' }] } });
  port.post({ t: 'idb', item: { at: Date.now(), total: 1, databases: [{ name: 'blog', version: 1, stores: [{ name: 'posts', keyPath: 'id', autoIncrement: true, count: 2, indexes: [] }] }] } });
  await eventSeen(captureId, (e) => e.kind === 'idb', 'the schema');
  const asked = port.sent.length;
  listeners.debuggerEvent({ tabId: 7 }, 'Storage.indexedDBListUpdated', { origin: 'https://example.com', storageKey: 'https://example.com/', bucketId: '1' });
  await until(() => port.sent.slice(asked).some((m) => m.t === 'idb'), 'the agent asked for the schemas', 3000);
  // A request whose cookies Chrome describes.
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: 'ck.9', wallTime: Date.now() / 1000, timestamp: 1, type: 'Fetch', request: { url: 'https://example.com/api/me', method: 'GET', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.requestWillBeSentExtraInfo', { requestId: 'ck.9', headers: { cookie: 'session=abc' }, associatedCookies: [{ blockedReasons: [], cookie: { name: 'session', value: 'abc', domain: 'example.com', path: '/', expires: -1, session: true, httpOnly: true, secure: true, sameSite: 'Lax' } }] });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceived', { requestId: 'ck.9', type: 'Fetch', hasExtraInfo: true, response: { status: 200, mimeType: 'application/json', headers: {} } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.responseReceivedExtraInfo', { requestId: 'ck.9', statusCode: 200, headers: { 'content-type': 'application/json' } });
  listeners.debuggerEvent({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'ck.9', timestamp: 1.1 });
  // At Stop, the agent reads its storage once more before it says it is done.
  const answer = port.postMessage;
  port.postMessage = (msg) => {
    answer(msg);
    if (msg?.t !== 'final') return;
    setTimeout(() => {
      port.post({ t: 'storage', item: { at: Date.now(), area: 'local', ops: [{ op: 'remove', key: 'theme' }] } });
      port.post({ t: 'flushed' });
    }, 100);
  };
  await stopAndDrain();
  const events = sentEvents(captureId);
  const entry = chunks(captureId).flatMap((c) => c.entries ?? []).find((e) => e.request.url === 'https://example.com/api/me');
  check('Storage alone registers the agent, with page/storage.js, and arms it to read storage, recording no action; Stop unregisters it', () => {
    assert.equal(registeredMeanwhile.size, 1);
    assert.ok([...registeredMeanwhile.values()][0]?.js?.includes('page/storage.js'), JSON.stringify([...registeredMeanwhile.values()]));
    assert.equal(registered.size, 0);
    assert.deepEqual(top.policy, { actions: false, outlines: false, snapshots: false, maskCredentials: true, storage: true });
    assert.equal(capture.policy.storage, 'changes');
  });
  check("what the agent reads of its frame's storage is recorded, masked, a change once, and what it read at Stop too", () => {
    const changes = events.filter((e) => e.kind === 'storage');
    assert.deepEqual(changes.map((e) => [e.op, e.key ?? null]), [['baseline', null], ['set', 'theme'], ['remove', 'theme']]);
    assert.deepEqual(changes[0].detail.items, [{ key: 'theme', value: 'dark' }, { key: 'password', value: { masked: 'password' } }]);
    assert.ok(!JSON.stringify(events).includes('never-recorded'));
  });
  check('a frame inside an element never described is armed as such, and nothing of its storage or its databases is recorded', () => {
    assert.deepEqual([card.sent[0]?.t, card.sent[0]?.frameIgnored], ['arm', true]);
    assert.ok(!JSON.stringify(events).includes('card-frame-secret'));
    assert.ok(!events.some((e) => e.origin === 'https://pay.example.test'));
  });
  check('the schemas of an origin are read by its lowest armed frame in the tab alone: a frame of the same origin as one below it is armed without them', () => {
    assert.deepEqual([port.sent[0]?.t, port.sent[0]?.schemas, other.sent[0]?.t, other.sent[0]?.schemas], ['arm', undefined, 'arm', undefined]);
    assert.deepEqual([same.sent[0]?.t, same.sent[0]?.schemas], ['arm', false]);
  });
  check("a top frame's databases are tracked through the Storage domain, and their schemas recorded", () => {
    assert.ok(commands.slice(sent).some((c) => c.method === 'Storage.getStorageKey' && c.target.tabId === 7));
    const idb = events.find((e) => e.kind === 'idb');
    assert.deepEqual([idb.op, idb.db, idb.stores, idb.records], ['schema', 'blog', 1, 2]);
  });
  check('with Storage on, the cookies a request sent carry their attributes', () => {
    assert.deepEqual(entry?.request.cookies, [{ name: 'session', value: 'abc', domain: 'example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' }]);
  });
  check('a capture with Storage finishes counting its storage events', () => assert.equal(finishOf(captureId)?.events, events.length));
  delete storage.pageIgnore;
  frameAnswers.reports = () => [{ frameId: 0, result: { path: [], ignored: [] } }];
  delete bodies['ck.9'];
  storage.record = null;
  server.features = null;
}

// --- the one-time notice that credentials are masked ------------------------
{
  delete storage.maskNotice;
  listeners.installed({ reason: 'update', previousVersion: '1.0.1' });
  await until(() => storage.maskNotice, 'the notice after an update');
  const afterUpdate = storage.maskNotice;
  storage.maskNotice = 'seen';
  listeners.installed({ reason: 'update', previousVersion: '1.1.0' });
  await new Promise((resolve) => setTimeout(resolve, 20));

  check('an update from a version without masking leaves the notice for the popup', () => assert.equal(afterUpdate, 'pending'));
  check('and once it has been seen, a later update does not bring it back', () => assert.equal(storage.maskNotice, 'seen'));
}

console.log('background');
console.log(results.join('\n'));
