// The background stream: what a page leaves behind it rather than does. The
// browser's own log messages (Console: Browser messages), and Web Storage and
// the schemas of IndexedDB databases (Storage), as events (docs/events.md:
// `log`, `storage` and `idb`). Built like page.js, and as pure: every Chrome
// dependency is an argument, so it runs in Node (tests/activity.test.mjs).
//
// Where each comes from:
//
//   - Log messages from the debugger's Log domain, which background.js
//     enables on every session of a recorded tab with Console on. It reports
//     what the browser itself says (a request that failed, a deprecation, an
//     intervention, a blocked mixed-content load, a CSP violation), never
//     what a page's script logs: that is Runtime.consoleAPICalled, and
//     Runtime.enable, which pages can detect, is never sent (design 4.2).
//   - Web Storage and IndexedDB from the page agent (page/storage.js), in the
//     extension's isolated world, which reads localStorage and
//     sessionStorage, and opens each database to read its stores, never its
//     records. Chrome refuses the DOMStorage and IndexedDB domains to an
//     extension's debugger ("'DOMStorage.enable' wasn't found"): they are not
//     among the domains it lets chrome.debugger use. The Storage domain is,
//     and its Storage.indexedDBListUpdated says when a page's list of
//     databases changes, which asks the agent for the schema again.
//
// Masked before anything is queued (design 6.2): the text and URL of a log
// message as free text and URLs, a storage key as free text, and a storage
// value whole by its key, as a card number or as a value typed into a
// credential field, and otherwise leaf by leaf, as a request body is, with
// the values typed into credential fields (the live-value rule), once the
// page agents have handed them over. The agent masks a stored value first
// by every value a credential field of its document held, as typed, which
// it keeps for the document's life, and sends one that is such a value as
// { masked }, and one that holds such values as { text }, each with the
// fingerprint of what was stored: the worker's live values are lost with
// it and expire, and miss what was typed before Start. Database, store and
// index names are names, not values, and are recorded as they are.

import { sha256 } from './blobs.js';
// A classic script that defines globalThis.netcaptureStorage, which the page agent reads storage with.
import './page/storage.js';

const STORE = globalThis.netcaptureStorage;

/** The kinds of event the background stream records. */
export const ACTIVITY_KINDS = Object.freeze(new Set(['log', 'storage', 'idb']));
/** The debugger's events it takes (see handleEvent()). */
export const ACTIVITY_EVENTS = Object.freeze(new Set(['Log.entryAdded', 'Storage.indexedDBListUpdated']));

/**
 * What each kind may record: `rate` a second per tab, in bursts of up to
 * `burst`, and `perCapture` in all, the schemas counted with storage. What
 * is over is a gap, said at most every `gapMs` (design 4.11).
 */
export const ACTIVITY_LIMITS = Object.freeze({
  log: Object.freeze({ rate: 10, burst: 10, perCapture: 2000 }),
  storage: Object.freeze({ rate: 50, burst: 100, perCapture: 10_000 }),
  gapMs: 1000,
});

/**
 * Storage and schemas: a value of at most `inlineBytes` of JSON is recorded
 * as it is, a longer one by its length and digest (design 3.7), or as a
 * blob at most once in `blobEveryMs` for a key, whose value a page may
 * write again and again; a row shows
 * at most `rowChars` of it, and `keyChars` of a key; a baseline's parts hold
 * at most `partBytes` of items each; at most `areas` areas are told apart;
 * a name is at most `nameChars`; a schema waits `idbDebounceMs` after the
 * last change to the list of databases.
 */
export const STORAGE_LIMITS = Object.freeze({
  inlineBytes: 8192,
  rowChars: 200,
  keyChars: 256,
  partBytes: 14_000,
  areas: 500,
  databases: 50,
  stores: 100,
  indexes: 50,
  keyPathItems: 20,
  nameChars: 200,
  idbDebounceMs: 1000,
  blobEveryMs: 60_000,
});

/** What a log message keeps: warnings and errors, and at most this much text. */
const LOG_LEVELS = new Set(['warning', 'error']);
const LOG_TEXT_CHARS = 500;
/** An event's limit, and its row's (see page.js), and what a schema's detail may take. */
const EVENT_MAX_BYTES = 16_384;
const SCHEMA_DETAIL_BYTES = 13_000;
const AREAS = new Set(['local', 'session']);
const OPS = new Set(['set', 'remove', 'clear']);
/** A reason a value is masked, as mask.js gives them, and a fingerprint as page/storage.js makes them. */
const REASON = /^[a-z][a-z-]{0,39}$/;
const FINGERPRINT = /^s:\d{1,9}:[0-9a-z]{1,12}$/;
const WORD = /^[a-z][a-zA-Z0-9-]{0,39}$/;
/** A URL inside text, up to what closes it there. */
const URL_IN_TEXT = /\b(?:https?|wss?):\/\/[^\s'"<>`]+/gi;
const ABSOLUTE = /^\s*(?:https?|wss?):\/\//i;

const utf8 = new TextEncoder();
const jsonBytes = (value) => utf8.encode(JSON.stringify(value)).length;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const str = (value) => typeof value === 'string';

/** `text` cut to at most `max` characters, never inside a surrogate pair. */
function clip(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * What the worker keeps of a storage value, to tell a change by, never the
 * value, which may hold a secret that masking takes out of what is
 * recorded: a text's fingerprint (page/storage.js), the one the agent sent
 * with a value it masked, or what an object says.
 */
function fingerprint(value) {
  if (str(value)) return STORE.fingerprint(value);
  if (str(value.fingerprint)) return value.fingerprint;
  return value.masked ? `m:${value.masked}` : `o:${value.over}`;
}

/** `value` when it is a whole number from 0 to `max`, else undefined. */
function whole(value, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : undefined;
}

/**
 * A token bucket of `rate` a second and `burst` per tab, and a count against
 * `perCapture`, for one kind, or two that share it (storage and idb). take()
 * says whether one more may be recorded; what may not is held as the gap to
 * say, with how many, since when, and of which kinds.
 */
class Limiter {
  constructor(kind, { rate, burst, perCapture }, now) {
    Object.assign(this, { kind, rate, burst, perCapture, now });
    this.count = 0;
    this.buckets = new Map();
    /** The gaps to say, by `${tab}\n${reason}`: { reason, tab, since, dropped, kinds }. */
    this.gaps = new Map();
  }

  /**
   * null when one more of `kind` may be recorded, and is counted; else why
   * not, 'rate-limit' or 'cap'. With `rate` false, only the cap counts.
   */
  take(tab, { rate = true, kind = this.kind } = {}) {
    const now = this.now();
    if (this.count >= this.perCapture) return this.drop(tab, 'cap', now, kind);
    if (!rate) {
      this.count += 1;
      return null;
    }
    const key = tab ?? '';
    const bucket = this.buckets.get(key) ?? { tokens: this.burst, at: now };
    bucket.tokens = Math.min(this.burst, bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * this.rate);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return this.drop(tab, 'rate-limit', now, kind);
    bucket.tokens -= 1;
    this.count += 1;
    return null;
  }

  /** `n` of `kind` not recorded, for `reason`: held as the gap to say. */
  drop(tab, reason, now, kind = this.kind, n = 1) {
    const key = `${tab ?? ''}\n${reason}`;
    const gap = this.gaps.get(key) ?? { reason, tab, since: now, dropped: 0, kinds: new Set() };
    gap.dropped += n;
    gap.kinds.add(kind);
    this.gaps.set(key, gap);
    return reason;
  }
}

export class ActivityRecorder {
  /**
   * @param {object} opts
   * @param {import('./page.js').PageRecorder} opts.page  the page recorder, whose envelope, tabs, sites and gaps these events share
   * @param {boolean} [opts.console]  Console is `browser`: the browser's log messages are recorded
   * @param {boolean} [opts.storage]  Storage is `changes`: Web Storage and IndexedDB schemas are recorded
   * @param {object|null} [opts.mask]  the credential masker (mask.js), or null with Mask credentials off
   * @param {() => object|null} [opts.live]  the values typed into credential fields now, as mask.liveValues() makes them
   * @param {() => Array<{value: string, reason: string}>|null} [opts.typed]  every value a credential field held in the
   *        last minute (PageRecorder.typedSecrets()), which storage values are masked by: a read of storage can catch
   *        a value a page stored between two inputs; null for those `live` gives
   * @param {() => Promise<void>|null} [opts.synced]  settled once the page agents have handed over what they sent before
   * @param {(url: string) => boolean} [opts.entryFor]  whether a request to `url` is recorded as an entry
   * @param {() => boolean} [opts.asBlob]  whether a large value is stored as a blob, on a server that takes them
   * @param {() => Promise<number>|number} [opts.room]  the bytes the local queue of blobs has left
   * @param {(blob: object) => boolean} [opts.fits]  whether a blob of { digest, bytes, encoding, payload } fits one upload
   * @param {(bytes: Uint8Array) => Promise<string>} [opts.digest]  `sha256:<hex>` of bytes
   * @param {(target: object, method: string, params?: object) => Promise<any>} [opts.send]  a DevTools command, with a time limit
   * @param {(tabId: number, origin: string) => void} [opts.askSchema]  asks an agent of `origin` in the tab for its schemas
   * @param {(source: object) => object|null} [opts.target]  the auto-attached target a session is of (Capture.sessionTarget()), null for a tab's own page
   * @param {(target: object) => boolean|null} [opts.prerendering]  whether a target is of a page Chrome prerenders (Capture.prerendering())
   * @param {object} [opts.limits]  see ACTIVITY_LIMITS
   * @param {() => number} [opts.now]
   */
  constructor({
    page,
    console = false,
    storage = false,
    mask = null,
    live = () => null,
    typed = () => null,
    synced = () => null,
    entryFor = () => true,
    asBlob = () => false,
    room = () => Infinity,
    fits = () => true,
    digest = sha256,
    send = async () => null,
    askSchema = () => {},
    target = () => null,
    prerendering = () => false,
    limits = ACTIVITY_LIMITS,
    now = () => Date.now(),
  }) {
    Object.assign(this, { page, mask, live, typed, synced, entryFor, asBlob, room, fits, digest, send, askSchema, target, prerendering, now });
    /** When each key's large value was last stored as a blob, by `[area, origin, key]`. */
    this.blobbed = new Map();
    /** The live values storage is masked by, made again only when what typed() gives changes. */
    this.typedLive = null;
    this.console = Boolean(console);
    this.storage = Boolean(storage);
    this.limits = limits;
    this.limiters = { log: new Limiter('log', limits.log, now), storage: new Limiter('storage', limits.storage, now) };
    this.gapTimer = null;
    /** When Log was enabled on each tab's own page, by tab: what any of its sessions logged before was replayed. */
    this.logSince = new Map();
    /** What each storage area holds, as the agents last reported it: area key -> Map(key -> fingerprint() of its value). */
    this.areas = new Map();
    /** The schemas recorded of each area's databases: area key -> Map(db -> JSON), at most STORAGE_LIMITS.areas areas. */
    this.schemas = new Map();
    /** The areas whose databases past those the agent reads were said as a gap. */
    this.unread = new Set();
    /** The storage keys whose databases are tracked, by tab; the schema reads waiting for the list to settle. */
    this.tracked = new Map();
    /** The tabs whose databases the debugger could not track, said as a gap (see untracked()). */
    this.untrackedTabs = new Set();
    this.listTimers = new Map();
    /** Storage reports are masked and recorded in the order they came. */
    this.chain = Promise.resolve();
    this.work = new Set();
    this.closed = false;
  }

  /** How many of each were recorded, for the caps, which a resumed capture carries on from. */
  get counts() {
    return { logs: this.limiters.log.count, storage: this.limiters.storage.count };
  }

  set counts({ logs = 0, storage = 0 } = {}) {
    this.limiters.log.count = whole(Number(logs)) ?? 0;
    this.limiters.storage.count = whole(Number(storage)) ?? 0;
  }

  watch(promise) {
    const run = Promise.resolve(promise).catch((err) => console.warn('[har] activity', String(err)));
    this.work.add(run);
    run.finally(() => this.work.delete(run));
    return run;
  }

  /**
   * Run `work`, which masks and records, after what came before it, and
   * once the page agents have handed over the values they sent before this
   * was called, with Mask credentials on: the debugger reports what a page
   * does on a channel of its own, which can reach the worker before the
   * agent's port has said what was typed, as Capture.agentsSynced() says of
   * requests. Everything this records goes through here, so that nothing is
   * masked by the values known before. Resolves once it is recorded.
   */
  masked(work) {
    let synced = null;
    try {
      synced = this.mask ? this.synced() : null;
    } catch (err) {
      console.warn('[har] agent sync', String(err));
    }
    const run = this.chain.then(async () => {
      if (synced) await Promise.resolve(synced).catch((err) => console.warn('[har] agent sync', String(err)));
      return work();
    });
    this.chain = run.catch(() => {});
    return this.watch(run);
  }

  // --- the envelope ---------------------------------------------------------------

  /** Whether tab `tabId` is recorded and shows a page on the page sites. */
  tabRecorded(tabId) {
    const { page } = this;
    return page.recorded.has(tabId) && page.recordable(page.tabs.get(tabId)?.url);
  }

  /**
   * Record `fields` of `kind`'s limiter; null when a cap or the rate keeps
   * it out. With `rate` false, only the capture's cap does: the parts of a
   * baseline after its first are one read, not a burst of changes.
   */
  record(limiter, fields, blobs = [], { rate = true } = {}) {
    if (this.closed) return null;
    if (limiter.take(fields.tab ?? null, { rate, kind: fields.kind })) {
      this.gapSoon();
      return null;
    }
    return this.page.emit(fields, blobs);
  }

  /**
   * `n` reports of `kind` from tab `tab` that a limit of STORAGE_LIMITS keeps
   * out, as an area or a database past the most told apart: a `cap` gap,
   * said as the others are, so that what is not recorded never reads as
   * nothing having happened. Resolves at once.
   */
  refuse(tab, kind, n = 1) {
    if (this.closed) return Promise.resolve();
    this.limiters.storage.drop(tab ?? null, 'cap', this.now(), kind, n);
    this.gapSoon();
    return Promise.resolve();
  }

  /** The gaps held are said once a second has passed since the first. */
  gapSoon() {
    if (this.gapTimer) return;
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.sayGaps();
    }, this.limits.gapMs);
  }

  sayGaps() {
    for (const limiter of Object.values(this.limiters)) {
      for (const gap of limiter.gaps.values()) this.page.gap({ reason: gap.reason, since: gap.since, dropped: gap.dropped, kinds: [...gap.kinds], tab: gap.tab });
      limiter.gaps.clear();
    }
  }

  /** The envelope of what an agent reported from its frame (`source`, its port's sender). */
  agentEnvelope(source, at) {
    const { page } = this;
    return {
      t: page.agentTime(at),
      tab: source.tabId,
      frame: page.frameOf(source),
      top: source.frameId === 0,
      url: page.url(source.url),
      page: page.page(source.tabId),
    };
  }

  /**
   * Whether what an agent reported from `source` is recorded: its tab
   * recorded, on the sites, its frame neither excluded nor the server's,
   * nor inside an element Never describe keeps out (`frameIgnored`, as it
   * was armed), of which nothing is recorded (design 3.8).
   */
  fromAgent(source) {
    if (this.closed || !this.storage || !isObject(source) || source.frameIgnored === true || !this.tabRecorded(source.tabId)) return false;
    return this.page.frameMayArm({ frameUrl: source.url, frameOrigin: source.origin });
  }

  // --- masking ------------------------------------------------------------------------

  /** Text of no format, as a log message or a storage key: the URLs in it masked as URLs, then the rest as text. */
  freeText(text) {
    if (!this.mask) return text;
    const live = this.live();
    const urls = text.replace(URL_IN_TEXT, (found) => {
      // What closes a sentence or a quote is not the URL's.
      const tail = /[.,;:!?)\]}]+$/.exec(found)?.[0] ?? '';
      const url = tail ? found.slice(0, -tail.length) : found;
      return this.mask.maskUrl(url, live) + tail;
    });
    const r = this.mask.maskText(urls, 'text/plain', live);
    return r.changed ? r.text : urls;
  }

  /** The values storage is masked by: every state of a credential field in the last minute, or those `live` gives. */
  storageLive() {
    const list = this.typed();
    if (!Array.isArray(list)) return this.live();
    if (this.typedLive?.from !== list) this.typedLive = { from: list, live: this.mask.liveValues(list) };
    return this.typedLive.live;
  }

  /**
   * A storage value as recorded: `{masked}` when it is a credential whole,
   * by its key, as a card number or as a value typed into a credential
   * field, as it is or written whole as a page writes one (URI-encoded, as
   * a JSON string; mask.storedReason()); a URL masked as one; otherwise
   * masked leaf by leaf (a JSON value, a JSON string's, urlencoded fields)
   * or as text, the rest of its bytes as they were, and whole when that
   * leaves a value typed in it as typed (mask.maskStored()).
   */
  maskValue(key, value) {
    const { mask } = this;
    if (!mask) return value;
    const live = this.storageLive();
    const trimmed = value.trim();
    const reason = mask.keyReason(key, '', value);
    if (reason) return { masked: reason };
    if (mask.cardsAllowed(key, '') && mask.isCardNumber(trimmed)) return { masked: 'card' };
    const typed = mask.storedReason(value, live);
    if (typed) return { masked: typed };
    if (ABSOLUTE.test(value) && !/\s/.test(trimmed)) return mask.maskUrl(value, live);
    const r = mask.maskStored(value, live);
    return r?.masked ? { masked: r.masked } : (r?.text ?? value);
  }

  // --- the browser's log ------------------------------------------------------------------

  /**
   * Log is being enabled on `target` at `at`. On a tab's own page, that is
   * when the tab is attached, or adopted again after a restart: what any
   * session of the tab replays, logged before, is not recorded, and what it
   * logged since is, as a frame or a worker attached later logs while it
   * loads, before its own Log is enabled, and one attached before a restart
   * logs on, its Log enabled by the old worker. A frame's or a worker's own
   * enabling changes nothing.
   */
  logEnabled(target, at = this.now()) {
    if (target?.sessionId || target?.tabId == null) return;
    this.logSince.set(target.tabId, at);
  }

  async handleEvent(source, method, params = {}) {
    if (this.closed || source?.tabId == null) return undefined;
    if (method === 'Log.entryAdded') return this.onLog(source, params);
    if (method === 'Storage.indexedDBListUpdated') return this.onIdbList(source, params);
    return undefined;
  }

  /**
   * A message the browser logged: recorded when it is a warning or an error,
   * in a recorded tab on the page sites, logged after the tab's Log was
   * enabled (Log.enable replays up to 1,000 kept from before), not by a
   * page Chrome prerenders until it is shown (design 4.7), nor on the
   * session of a frame or a worker the exclude filter leaves out or of the
   * netcapture server, or started by one, about no URL of the server or one
   * the filter leaves out, and not about a failed request that is an entry
   * already, which says as much. A frame in the page's own process logs on
   * the page's session, which says nothing of the frame: its messages are
   * told apart by the URL they name only, and those of a frame inside an
   * element Never describe keeps out cannot be told apart at all.
   */
  async onLog(source, params) {
    if (!this.console) return null;
    const entry = params?.entry;
    if (!isObject(entry) || !LOG_LEVELS.has(entry.level) || !this.tabRecorded(source.tabId)) return null;
    const t = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : this.now();
    const since = this.logSince.get(source.tabId);
    if (since === undefined || t < since) return null;
    // A session the worker did not see attach, as after a restart, is looked up first.
    const target = source.sessionId ? this.target(source) : null;
    if (target?.pending) await target.pending;
    if (target && this.prerendering(target) !== false) return null;
    for (let t = target; t; t = t.parent) if (str(t.url) && t.url && !this.page.frameMayArm({ frameUrl: t.url })) return null;
    const url = str(entry.url) && entry.url ? entry.url : null;
    if (url && (this.page.onServer(url) || this.page.excluded(url))) return null;
    const req = str(entry.networkRequestId) && entry.networkRequestId ? clip(entry.networkRequestId, 64) : undefined;
    if (entry.source === 'network' && req && url && this.entryFor(url)) return null;
    // The page it is of, as it is now; its text and URL masked once the agents have synced.
    const page = this.page.page(source.tabId);
    return this.masked(() => {
      const text = clip(this.freeText(clip(String(entry.text ?? ''), 4 * LOG_TEXT_CHARS)), LOG_TEXT_CHARS);
      return this.record(this.limiters.log, {
        kind: 'log',
        t,
        tab: source.tabId,
        url: url ? this.page.url(url) : undefined,
        page,
        level: entry.level,
        source: str(entry.source) && WORD.test(entry.source) ? entry.source : undefined,
        category: str(entry.category) && WORD.test(entry.category) ? entry.category : undefined,
        text: text || undefined,
        line: whole(entry.lineNumber),
        req,
        worker: source.sessionId && str(entry.workerId) && entry.workerId ? true : undefined,
      });
    });
  }

  // --- Web Storage --------------------------------------------------------------------------
  //
  // An agent reports each area of its frame's origin, `local` and `session`:
  // first whole, { at, area, op: 'baseline', items: [[key, value]], total },
  // and then what changed since, { at, area, ops: [{ op, key, value }] }, as
  // it reads them about once a second. A value too long for it to read is
  // `{ over: <chars> }`. Local storage is the origin's in every tab, and
  // session storage the tab's: what each area holds is kept here as the
  // agents last said it, so that what two agents both see is recorded once,
  // and a baseline of an area known already says only what differs: each
  // key by a fingerprint of its value, never the value itself, which is
  // masked only as it is recorded.

  /** The key of an area: its kind, the frame's origin, the tab for session storage, and the page's origin for a frame of another (partitioned storage). */
  areaKey(source, area) {
    const origin = String(source.origin);
    let top = '';
    try {
      const shown = new URL(this.page.tabs.get(source.tabId)?.url ?? '').origin;
      if (shown !== origin) top = ` ^${shown}`;
    } catch {
      // A page with no origin: none to partition by.
    }
    return area === 'session' ? `session ${source.tabId} ${origin}${top}` : `local ${origin}${top}`;
  }

  /**
   * A storage value an agent sent: a string, { over } for one too long to
   * read, { masked, fingerprint } for one the agent masked whole, a value a
   * credential field of its document held, or { text, fingerprint } for one
   * it masked such values in, `fingerprint` that of what was stored.
   * Undefined for anything else.
   */
  static valueOf(raw) {
    if (str(raw)) return raw;
    if (!isObject(raw)) return undefined;
    if (whole(raw.over) !== undefined) return { over: raw.over };
    const print = str(raw.fingerprint) && FINGERPRINT.test(raw.fingerprint) ? raw.fingerprint : undefined;
    if (str(raw.masked) && REASON.test(raw.masked)) return print ? { masked: raw.masked, fingerprint: print } : { masked: raw.masked };
    if (str(raw.text) && print) return { text: raw.text, fingerprint: print };
    return undefined;
  }

  /**
   * Record what an agent read of its frame's storage. The areas are brought
   * up to date at once, in the order reports come, and what changed is
   * masked and recorded once the agents have handed over the values typed
   * before. Resolves once it is recorded.
   */
  agentStorage(source, item) {
    if (!this.fromAgent(source) || !isObject(item) || !AREAS.has(item.area) || !str(source.origin) || source.origin === 'null') return Promise.resolve();
    const key = this.areaKey(source, item.area);
    let model = this.areas.get(key);
    const changes = [];
    let baseline = null;
    if (item.op === 'baseline') {
      if (!Array.isArray(item.items)) return Promise.resolve();
      const items = [];
      for (const pair of item.items) {
        if (!Array.isArray(pair) || !str(pair[0])) continue;
        const value = ActivityRecorder.valueOf(pair[1]);
        if (value !== undefined) items.push([pair[0], value]);
      }
      const total = whole(item.total) ?? items.length;
      if (!model) {
        if (this.areas.size >= STORAGE_LIMITS.areas) return this.refuse(source.tabId, 'storage');
        model = new Map(items.map(([k, value]) => [k, fingerprint(value)]));
        this.areas.set(key, model);
        baseline = { items, total };
      } else {
        const seen = new Set();
        for (const [k, value] of items) {
          seen.add(k);
          const print = fingerprint(value);
          if (model.get(k) !== print) {
            model.set(k, print);
            changes.push({ op: 'set', key: k, value });
          }
        }
        // Keys it no longer has, when it read every key it has.
        if (total <= items.length) {
          for (const k of [...model.keys()]) {
            if (seen.has(k)) continue;
            model.delete(k);
            changes.push({ op: 'remove', key: k });
          }
        }
      }
    } else {
      if (!Array.isArray(item.ops)) return Promise.resolve();
      if (!model) {
        if (this.areas.size >= STORAGE_LIMITS.areas) return this.refuse(source.tabId, 'storage');
        model = new Map();
        this.areas.set(key, model);
      }
      for (const op of item.ops) {
        if (!isObject(op) || !OPS.has(op.op)) continue;
        if (op.op === 'clear') {
          if (!model.size) continue;
          model.clear();
          changes.push({ op: 'clear' });
          continue;
        }
        if (!str(op.key)) continue;
        if (op.op === 'remove') {
          if (!model.delete(op.key)) continue;
          changes.push({ op: 'remove', key: op.key });
          continue;
        }
        const value = ActivityRecorder.valueOf(op.value);
        if (value === undefined) continue;
        const print = fingerprint(value);
        if (model.get(op.key) === print) continue;
        model.set(op.key, print);
        changes.push({ op: 'set', key: op.key, value });
      }
    }
    if (!baseline && !changes.length) return Promise.resolve();
    return this.masked(async () => {
      // Its URL masked with the values handed over by now, as its values are.
      const base = { ...this.agentEnvelope(source, item.at), area: item.area, origin: clip(source.origin, 2048) };
      if (baseline) await this.emitBaseline(base, baseline);
      for (const change of changes) await this.emitChange(base, change);
    });
  }

  /**
   * A value as recorded, masked: { value } inline, or { valueRef, bytes } or
   * { valueRef, chars } for one too long; with the blob it refers to, if
   * any. A value too long to be inline is a blob, on a server that takes
   * them, when one upload carries it, the local queue of blobs has room for
   * it, and its key's value was not stored as one in the last
   * STORAGE_LIMITS.blobEveryMs: otherwise its digest says why it is not
   * (`skipped`). `at` names the area, as `[area, origin]`.
   */
  async recorded(key, raw, at = []) {
    if (isObject(raw) && raw.masked) return { inline: { masked: raw.masked }, blobs: [] };
    // What the agent left of a value it masked values typed in, masked here as any other.
    if (isObject(raw) && str(raw.text)) raw = raw.text;
    if (isObject(raw)) return { ref: { valueRef: { chars: raw.over } }, row: { chars: raw.over }, blobs: [] };
    const value = this.maskValue(key, raw);
    if (isObject(value)) return { inline: value, blobs: [] };
    if (jsonBytes(value) <= STORAGE_LIMITS.inlineBytes + 2) return { inline: value, blobs: [] };
    const text = value.toWellFormed();
    const bytes = utf8.encode(text);
    const digest = await this.digest(bytes);
    let skipped;
    if (this.asBlob()) {
      const blob = { digest, bytes: bytes.length, encoding: 'text', payload: text, have: true };
      const which = JSON.stringify([...at, key]);
      const last = this.blobbed.get(which);
      if (last !== undefined && this.now() - last < STORAGE_LIMITS.blobEveryMs) skipped = 'rate-limit';
      else if (!this.fits(blob)) skipped = 'too-large-for-server';
      else if (Number(await this.room()) < bytes.length) skipped = 'queue-full';
      else {
        this.blobbed.set(which, this.now());
        return { ref: { valueRef: { mimeType: 'text/plain', _blob: { digest, bytes: bytes.length } } }, row: { bytes: bytes.length }, blobs: [blob] };
      }
    }
    return { ref: { valueRef: { bytes: bytes.length, sha256: digest.replace(/^sha256:/, ''), ...(skipped ? { skipped } : {}) } }, row: { bytes: bytes.length }, blobs: [] };
  }

  /** A key as recorded: masked as free text, and clipped. */
  keyOf(key) {
    return clip(this.freeText(key), STORAGE_LIMITS.keyChars);
  }

  /** One change to an area, as a storage event. */
  async emitChange(base, change) {
    const fields = { kind: 'storage', ...base, op: change.op };
    if (change.op === 'clear') return this.record(this.limiters.storage, fields);
    fields.key = this.keyOf(change.key);
    if (change.op === 'remove') return this.record(this.limiters.storage, fields);
    const got = await this.recorded(change.key, change.value, [base.area, base.origin]);
    if (got.ref) return this.record(this.limiters.storage, { ...fields, ...got.row, detail: got.ref }, got.blobs);
    const value = got.inline;
    if (str(value) && value.length > STORAGE_LIMITS.rowChars) {
      return this.record(this.limiters.storage, { ...fields, value: clip(value, STORAGE_LIMITS.rowChars), truncated: true, detail: { value } });
    }
    return this.record(this.limiters.storage, { ...fields, value });
  }

  /** An area's baseline, in as many parts as its items need, each within an event's limit. */
  async emitBaseline(base, { items, total }) {
    const parts = [[]];
    const blobs = [[]];
    let size = 0;
    for (const [key, raw] of items) {
      const got = await this.recorded(key, raw, [base.area, base.origin]);
      const item = got.ref ? { key: this.keyOf(key), ...got.ref } : { key: this.keyOf(key), value: got.inline };
      const bytes = jsonBytes(item) + 1;
      if (size + bytes > STORAGE_LIMITS.partBytes && parts.at(-1).length) {
        parts.push([]);
        blobs.push([]);
        size = 0;
      }
      parts.at(-1).push(item);
      blobs.at(-1).push(...got.blobs);
      size += bytes;
    }
    const many = parts.length > 1;
    for (let i = 0; i < parts.length; i++) {
      this.record(
        this.limiters.storage,
        {
          kind: 'storage',
          ...base,
          op: 'baseline',
          items: parts[i].length,
          total,
          part: many ? i + 1 : undefined,
          parts: many ? parts.length : undefined,
          detail: { items: parts[i] },
        },
        blobs[i],
        { rate: i === 0 },
      );
    }
  }

  // --- IndexedDB schemas ------------------------------------------------------------------
  //
  // An agent reports the databases of its frame's origin when it is armed,
  // when asked (the list of databases changed, as the debugger's Storage
  // domain says), and at Stop: { at, databases: [{ name, version, stores }],
  // total }, each store { name, keyPath, autoIncrement, count, indexes }, or
  // `countOver` in place of `count` for a store holding more records than
  // the agent counts, or a database it could not read as { name, error }.
  // Only the lowest armed frame of an origin in a tab reads them. A schema
  // is recorded when it differs from the one recorded before for that
  // database, and a database no longer listed as deleted.

  /** A key path as recorded: a name, a list of them, or null. */
  static keyPath(raw) {
    if (str(raw)) return clip(raw, STORAGE_LIMITS.nameChars);
    if (Array.isArray(raw)) return raw.filter(str).slice(0, STORAGE_LIMITS.keyPathItems).map((p) => clip(p, STORAGE_LIMITS.nameChars));
    return null;
  }

  static store(raw) {
    if (!isObject(raw) || !str(raw.name)) return null;
    const indexes = (Array.isArray(raw.indexes) ? raw.indexes : [])
      .filter((i) => isObject(i) && str(i.name))
      .slice(0, STORAGE_LIMITS.indexes)
      .map((i) => ({ name: clip(i.name, STORAGE_LIMITS.nameChars), keyPath: ActivityRecorder.keyPath(i.keyPath), unique: i.unique === true, multiEntry: i.multiEntry === true }));
    const store = { name: clip(raw.name, STORAGE_LIMITS.nameChars), keyPath: ActivityRecorder.keyPath(raw.keyPath), autoIncrement: raw.autoIncrement === true, indexes };
    // How many records it holds, or that it holds more than so many, which is as far as the agent counts.
    const count = whole(raw.count);
    const over = whole(raw.countOver);
    if (count !== undefined) store.count = count;
    else if (over !== undefined) store.countOver = over;
    return store;
  }

  /** Record the schemas an agent read of its frame's origin, its URL masked once the agents have synced. Resolves once they are recorded. */
  agentSchema(source, item) {
    if (!this.fromAgent(source) || !isObject(item) || !Array.isArray(item.databases) || !str(source.origin) || source.origin === 'null') return Promise.resolve();
    const area = this.areaKey(source, 'local');
    return this.masked(() => this.recordSchemas(source, item, area));
  }

  /** agentSchema()'s schemas, of the databases of `area`, recorded. */
  recordSchemas(source, item, area) {
    // At most as many origins' databases are told apart as areas.
    if (!this.schemas.has(area) && this.schemas.size >= STORAGE_LIMITS.areas) return this.refuse(source.tabId, 'idb');
    const known = this.schemas.get(area) ?? new Map();
    const listed = new Set();
    const total = whole(item.total);
    let complete = total === item.databases.length;
    // The databases past those the agent reads (page/storage.js LIMITS.databases), said once an origin.
    const unread = (total ?? 0) - Math.min(item.databases.length, STORAGE_LIMITS.databases);
    if (unread > 0 && !this.unread.has(area)) {
      this.unread.add(area);
      this.refuse(source.tabId, 'idb', unread);
    }
    const base = { ...this.agentEnvelope(source, item.at), origin: clip(source.origin, 2048) };
    for (const raw of item.databases.slice(0, STORAGE_LIMITS.databases)) {
      if (!isObject(raw) || !str(raw.name)) continue;
      listed.add(raw.name);
      if (raw.error !== undefined || !Array.isArray(raw.stores)) {
        complete = false;
        continue;
      }
      const all = raw.stores.map(ActivityRecorder.store).filter(Boolean);
      const version = whole(raw.version);
      const json = JSON.stringify([version ?? null, all]);
      if (known.get(raw.name) === json) continue;
      if (!known.has(raw.name) && known.size >= STORAGE_LIMITS.databases) {
        this.refuse(source.tabId, 'idb');
        continue;
      }
      known.set(raw.name, json);
      // As many of its stores as fit, its first.
      const stores = [];
      let size = 0;
      for (const store of all) {
        size += jsonBytes(store) + 1;
        if (size > SCHEMA_DETAIL_BYTES) break;
        stores.push(store);
      }
      const records = all.reduce((n, s) => n + (s.count ?? s.countOver ?? 0), 0);
      const over = all.some((s) => s.countOver !== undefined);
      this.record(this.limiters.storage, {
        kind: 'idb',
        ...base,
        op: 'schema',
        db: clip(raw.name, STORAGE_LIMITS.nameChars),
        version,
        stores: all.length,
        records: all.some((s) => s.count !== undefined || s.countOver !== undefined) ? records : undefined,
        recordsOver: over || undefined,
        more: all.length > stores.length ? all.length - stores.length : undefined,
        detail: { stores },
      });
    }
    if (complete && item.databases.length <= STORAGE_LIMITS.databases) {
      for (const name of [...known.keys()]) {
        if (listed.has(name)) continue;
        known.delete(name);
        this.record(this.limiters.storage, { kind: 'idb', ...base, op: 'deleted', db: clip(name, STORAGE_LIMITS.nameChars) });
      }
    }
    this.schemas.set(area, known);
    return undefined;
  }

  /**
   * Have the debugger say when the databases of a tab's page change: the
   * storage key of its top frame, tracked once (Storage.trackIndexedDBForStorageKey).
   * Asked whenever a top frame's agent is armed, as its page may be of
   * another origin than the last. Storage.getStorageKey is Chrome 142's;
   * an older one, as the manifest allows from 125, has the frame's key from
   * Storage.getStorageKeyForFrame, which 142 deprecates. Should the
   * debugger not say, for any reason, the schemas are read only as the page
   * loads and at Stop, and a database created and deleted in between is
   * never seen: a gap says so (see untracked()).
   */
  async watchIdb(tabId) {
    if (this.closed || !this.storage) return;
    const frameId = (await Promise.resolve(this.page.mainFrameOf?.(tabId)).catch(() => null)) ?? this.page.tabs.get(tabId)?.mainFrame ?? null;
    const keyOf = async (method, params) => {
      const got = await this.send({ tabId }, method, params).catch(() => null);
      return str(got?.storageKey) && got.storageKey ? got.storageKey : null;
    };
    const storageKey = (await keyOf('Storage.getStorageKey', frameId ? { frameId } : {})) ?? (frameId ? await keyOf('Storage.getStorageKeyForFrame', { frameId }) : null);
    if (this.closed) return;
    if (!storageKey) return this.untracked(tabId);
    const tracked = this.tracked.get(tabId) ?? new Set();
    if (tracked.has(storageKey)) return;
    tracked.add(storageKey);
    this.tracked.set(tabId, tracked);
    const ok = await this.send({ tabId }, 'Storage.trackIndexedDBForStorageKey', { storageKey }).then(
      () => true,
      () => false,
    );
    if (ok) return void this.untrackedTabs.delete(tabId);
    // Asked again the next time the tab's top frame arms.
    tracked.delete(storageKey);
    this.untracked(tabId);
  }

  /**
   * The debugger cannot say when the databases of tab `tabId`'s page
   * change: an `untracked` gap of idb events, so that a database created
   * and deleted between two schema reads never reads as none having been.
   * Said once, until the tab's databases are tracked again.
   */
  untracked(tabId) {
    if (this.closed || this.untrackedTabs.has(tabId)) return;
    this.untrackedTabs.add(tabId);
    this.page.gap({ reason: 'untracked', kinds: ['idb'], tab: tabId });
  }

  /** The list of databases of an origin changed: its schemas are asked for once the list settles. */
  onIdbList(source, params) {
    if (!this.storage || !str(params?.origin) || !params.origin) return;
    const key = `${source.tabId}\n${params.origin}`;
    clearTimeout(this.listTimers.get(key));
    this.listTimers.set(
      key,
      setTimeout(() => {
        this.listTimers.delete(key);
        if (!this.closed && this.tabRecorded(source.tabId)) this.askSchema(source.tabId, params.origin);
      }, STORAGE_LIMITS.idbDebounceMs),
    );
  }

  /** A tab went: what was tracked of it, and its session storage, are forgotten. */
  forgetTab(tabId) {
    this.tracked.delete(tabId);
    this.untrackedTabs.delete(tabId);
    for (const key of [...this.areas.keys()]) if (key.startsWith(`session ${tabId} `)) this.areas.delete(key);
  }

  /** Recording stops: what is under way is recorded, the gaps held are said, and nothing is recorded after. */
  async drain() {
    for (const timer of this.listTimers.values()) clearTimeout(timer);
    this.listTimers.clear();
    while (this.work.size) await Promise.allSettled([...this.work]);
    clearTimeout(this.gapTimer);
    this.gapTimer = null;
    this.sayGaps();
    this.closed = true;
  }
}
