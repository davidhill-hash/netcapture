// Value links: which value a person entered on a page a request then sent,
// and where in the request it went. Each is a `link` event (docs/events.md)
// naming the entry (the event a value was committed in), the request
// (`req`, its `_requestId`) and the place (`at`), such as `form:post[title]`,
// with how the two compare (`match`). Pure, like page.js: the service worker
// hands it the commits page.js records and the requests and frames capture.js
// emits, and it hands back the link events, so it runs in Node
// (tests/links.test.mjs).
//
// Values are compared as plain text, in the service worker's memory, and
// nothing of them is kept but there: not queued, not stored, not uploaded,
// and lost with the worker. A link carries no value. One of a credential
// field says why it is masked (`masked`), and is linked only where the
// request has it masked: capture.js hands over each request and frame as
// it was sent with where masking then replaced values (its places), and
// the value links there exactly as it was committed, from either side,
// never as it was being typed, in another case or by its digits, nor where
// a request holds it in clear, such as a URL's path, since a link would
// then say which part of a credential the capture holds in clear. A place
// masking replaced links a masked value only: a value shown in clear
// linked there would say what the masked one is, or begins with.
//
// A link is emitted by whichever side comes second:
//
//   - a request (or a WebSocket frame the page sent), when capture.js emits
//     it, is compared with the commits of its tab (the commit ring);
//   - a commit, when page.js records it, is compared with the requests and
//     frames of its tab of the last minute (the leaf ring), which finds the
//     requests a page sends while a field is typed into, as a typeahead or
//     an autosave does, before the field's value is committed.
//
// What a tab sends is read only while something in it is being edited, or
// has been committed. Until then each request and frame is held for
// LINKS.heldMs as it was sent, unread: the agent reports an edit up to a
// quarter of a second after its first input, and a page may send what was
// pasted or typed sooner, so the edit's first report reads those sent since
// it began. What every tab keeps goes when its window is up, whether the
// tab sends anything more or not (see sweep()), and a tab that keeps
// nothing is forgotten.
//
// A request links only to a field it started after: no earlier than the
// first input of the edit that committed the value (or the commit, when
// nothing was typed), less LINKS.skewMs. A value shorter than
// LINKS.shortChars, and a checkbox's checked state, links only to a request
// that started within LINKS.nearMs of its commit. Of several commits of one
// field, a request links to the latest it started after: one that started
// while the field was being edited again waits for that edit's commit, and
// a request already linked to one commit of a field is not linked to
// another.
//
// A tab whose page goes where page activity is not recorded, or that is no
// longer recorded at all, is forgotten at the moment page.js hears of it
// (see forget()). What was committed in it is set aside, and compared from
// then on only with what its page sent before then: capture.js hands a
// request or frame over once the page agents have synced, which may be
// after the page has moved on, or the tab closed. Those set aside go
// LINKS.leafMs later. Nothing the tab sent before it was forgotten is kept
// for a commit to come, and a tab no longer recorded keeps nothing of what
// it sends.

// A classic script that defines globalThis.netcaptureMask (see its header).
import './mask.js';

const MASK = globalThis.netcaptureMask;

/** What value links keep and compare: rings, caps and windows (see the header). */
export const LINKS = Object.freeze({
  /** Commits kept per tab, and for how long, in milliseconds. */
  commits: 200,
  commitMs: 30 * 60_000,
  /** Leaves of requests and frames kept per tab, and for how long. */
  leaves: 2000,
  leafMs: 60_000,
  /**
   * How long an edit not yet committed holds back the requests of its tab
   * from its field's earlier commits, once nothing more is heard of it: the
   * agent commits an edit a second after its last input, at the latest.
   */
  editMs: 5000,
  /** Requests and frames held unread per tab while nothing in it is edited, and for how long. */
  held: 100,
  heldMs: 2000,
  /** The most leaves read from one request or frame, and the longest body text parsed. */
  entryLeaves: 5000,
  parseChars: MASK.PARSE_LIMIT,
  /** The longest leaf or value compared: a field's live value is at most this long (LIVE.valueChars in page.js). */
  valueChars: 8192,
  /** The most links one request or frame gets, and one capture. */
  perEntry: 20,
  perCapture: 50_000,
  /** Values shorter than this, and checked states, link only within nearMs of their commit. */
  shortChars: 4,
  nearMs: 10_000,
  /** What was being typed, or a prefix of it, links when it is this long, within nearMs of that value. */
  prefixChars: 3,
  /** The digits of a value are compared when it has at least this many, and nothing but separators besides. */
  digits: 6,
  /** How far apart the clocks of the page, the worker and the network may be. */
  skewMs: 20,
  /** How often a gap says links were dropped, at most. */
  gapMs: 1000,
  /** The longest `at`. */
  atChars: 300,
});

/** Match kinds, from the strongest. */
export const MATCHES = Object.freeze(['exact', 'option', 'case', 'digits', 'typing', 'prefix']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const NON_ASCII = /[^\x00-\x7f]/;

/** `at` clipped to LINKS.atChars, never inside a surrogate pair. */
function clipAt(at) {
  if (at.length <= LINKS.atChars) return at;
  const cut = at.slice(0, LINKS.atChars);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

const decoder = new TextDecoder();

/** Text read one character per byte, as atob() gives a binary body, as UTF-8. */
function utf8From(binary) {
  if (!NON_ASCII.test(binary)) return binary;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 0xff;
  return decoder.decode(bytes);
}

// --- leaves ------------------------------------------------------------------
//
// What a request sends, as leaves: { at, value, bool }. `at` names where:
//
//   query:<name>         a field of the URL's query string
//   path:<i>             the i-th segment of the URL's path, from 0
//   form:<name>          a field of a urlencoded body
//   part:<name>          a text part of a multipart body, or a file part's file name
//   body:<path>          a JSON body's value ($.post.title, $.tags[0]), a GraphQL
//                        document's string argument, an XML body's text (/post/title)
//   body                 a body of no format, whole
//   ws:<i>:<path>        a value of the i-th frame of a WebSocket, which the page sent
//   ws:<i>               such a frame of no format, whole
//
// and `<at>><path>` for what a string holds one level down: JSON, a GraphQL
// query, urlencoded fields, as `form:data>$.title` or `query:variables>$.id`.

/** Collects leaves, at most `max`. */
function collector(max) {
  const leaves = [];
  return {
    leaves,
    full: () => leaves.length >= max,
    push(at, value, bool = false) {
      if (leaves.length >= max || typeof value !== 'string' || value === '' || value.length > LINKS.valueChars) return;
      leaves.push({ at: clipAt(at), value, bool });
    },
  };
}

/** Push the leaves a tokenizer read (see leavesOf() in mask.js), named `${prefix}${path}`, and what their strings hold one level down. */
function pushParsed(out, prefix, parsed, decode = (v) => v) {
  for (const leaf of parsed.leaves) {
    if (out.full()) return;
    const at = `${prefix}${leaf.path}`;
    const value = decode(leaf.value);
    out.push(at, value, leaf.kind === 'boolean');
    if (leaf.kind !== 'string' || value.length < 2) continue;
    const inner = MASK.nestedLeaves(value, leaf.name, { booleans: true });
    if (!inner) continue;
    for (const nested of inner.leaves) {
      if (out.full()) return;
      out.push(`${at}>${nested.path}`, nested.value, nested.kind === 'boolean');
    }
  }
}

const PREFIX = Object.freeze({ multipart: 'part:', form: 'form:', json: 'body:', graphql: 'body:', xml: 'body:' });

/** A URL's query fields and path segments, for an http(s) or ws(s) URL. */
function urlLeaves(out, url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!/^(?:https?|wss?):$/.test(parsed.protocol)) return;
  const query = parsed.search.slice(1);
  if (query) {
    const fields = MASK.leavesOf(query, 'application/x-www-form-urlencoded');
    if (fields?.format === 'form') pushParsed(out, 'query:', fields);
  }
  const segments = parsed.pathname.split('/').slice(1);
  segments.forEach((segment, i) => {
    if (!segment) return;
    let value = segment;
    try {
      value = decodeURIComponent(segment);
    } catch {
      /* kept as written */
    }
    out.push(`path:${i}`, value);
  });
}

/** A request body's leaves (HAR postData): of a binary body, only a multipart form's. */
function bodyLeaves(out, post) {
  let text = post.text;
  const binary = post._encoding === 'base64';
  if (binary) {
    if (!/^\s*multipart\/form-data\b/i.test(post.mimeType || '')) return;
    try {
      text = atob(text);
    } catch {
      return;
    }
  }
  const parsed = MASK.leavesOf(text, post.mimeType || '', { booleans: true, files: true });
  if (parsed) return pushParsed(out, PREFIX[parsed.format], parsed, binary ? utf8From : undefined);
  // Text of no format, such as a message sent as text/plain: the value is all of it.
  if (!binary) out.push('body', text);
}

/**
 * The leaves of a HAR entry's request, unmasked: its URL's query and path,
 * and its body. At most `max`. A WebSocket's frames are read as they arrive
 * (see frameLeaves()), not here.
 */
export function requestLeaves(entry, max = LINKS.entryLeaves) {
  const out = collector(max);
  const request = entry?.request;
  if (!isObject(request) || typeof request.url !== 'string') return out.leaves;
  urlLeaves(out, request.url);
  const post = request.postData;
  if (isObject(post) && typeof post.text === 'string' && post.text) bodyLeaves(out, post);
  return out.leaves;
}

/** The leaves of the text frame `index` of a WebSocket, which the page sent. At most `max`. */
export function frameLeaves(index, text, max = LINKS.entryLeaves) {
  const out = collector(max);
  if (typeof text !== 'string' || !text) return out.leaves;
  const parsed = text.length <= LINKS.parseChars ? MASK.leavesOf(text, '', { booleans: true }) : null;
  if (parsed) pushParsed(out, `ws:${index}:`, parsed);
  else out.push(`ws:${index}`, text);
  return out.leaves;
}

// --- comparing ---------------------------------------------------------------

/** A value as it is compared: trimmed, in Unicode's composed form. */
function trimmed(value) {
  const text = String(value).trim();
  return NON_ASCII.test(text) ? text.normalize('NFC') : text;
}

/** The digits of a value made of digits and separators only, when there are at least LINKS.digits; else null. */
function digitsOf(text) {
  if (!/^[\d\s.()/+-]+$/.test(text)) return null;
  const digits = text.replace(/\D+/g, '');
  return digits.length >= LINKS.digits ? digits : null;
}

/** A value, ready to compare: its text, case-folded, and digits. */
function prepared(value) {
  const text = trimmed(value);
  return { text, fold: text.toLowerCase(), digits: digitsOf(text) };
}

/**
 * Where the masker names the place `at` names, as an entry's `_masked`
 * lists it (see maskEntry() in mask.js): `url:` for the query, `body:` for
 * a body of every format, `frame:<i>` for a frame; null for a URL's path,
 * which it never masks.
 */
function maskedAt(at) {
  if (at.startsWith('query:')) return `url:${at.slice(6)}`;
  if (at.startsWith('form:') || at.startsWith('part:')) return `body:${at.slice(5)}`;
  if (at === 'body' || at.startsWith('body:')) return at;
  if (at.startsWith('ws:')) return `frame:${at.slice(3)}`;
  return null;
}

/**
 * Whether masking replaced what `item`, a request or frame read, sends at
 * `at`: one of its places (see maskedAt()), or any place in its body when
 * the body was left out whole (`body`), as a binary body is.
 */
function maskedHere(item, at) {
  const place = item.places ? maskedAt(at) : null;
  return place != null && (item.places.has(place) || (item.places.has('body') && place.startsWith('body')));
}

/** The places a request or frame was masked at, as a set, or null for none. */
function placesOf(places) {
  const list = Array.isArray(places) ? places.filter((p) => typeof p === 'string' && p) : [];
  return list.length ? new Set(list) : null;
}

/** A leaf ready to compare. */
const prepareLeaf = (leaf) => (leaf.bool ? { at: leaf.at, bool: leaf.value === 'true' } : { at: leaf.at, ...prepared(leaf.value) });

/**
 * How a commit's values and a leaf of a request that started at `start`
 * compare: one of MATCHES, or null when they do not, or may not be linked.
 * A leaf shorter than LINKS.shortChars, or a checked state, is compared only
 * with a value of its time: the commit, or what was typed, within
 * LINKS.nearMs of the request. What was typed is compared only with a leaf
 * of at least LINKS.prefixChars.
 */
export function matchOf(commit, leaf, start, limits = LINKS) {
  if (start < commit.editAt - limits.skewMs) return null;
  const near = (at) => Math.abs(start - at) <= limits.nearMs;
  if ('bool' in leaf) return commit.bool != null && near(commit.t) && commit.bool === leaf.bool ? 'exact' : null;
  const { text } = leaf;
  if (!text) return null;
  const short = text.length < limits.shortChars;
  if (!short || near(commit.t)) {
    let folded = null;
    for (const v of commit.values) {
      if (v.text === text) return v.match;
      if (!folded && v.fold === leaf.fold) folded = v.match === 'option' ? 'option' : 'case';
    }
    if (folded) return folded;
    if (leaf.digits && commit.values.some((v) => v.digits === leaf.digits)) return 'digits';
  }
  // What was being typed, or its start, sent while it was, before the
  // commit: as an autosave or a typeahead sends it. The first characters of
  // every edit are never enough: a value of 1 or 2 is in too many requests.
  if (text.length < limits.prefixChars || start > commit.t + limits.skewMs) return null;
  if (commit.typed.some((v) => v.text === text && (!short || near(v.at)))) return 'typing';
  const longer = (v) => v.fold.length > leaf.fold.length && v.fold.startsWith(leaf.fold);
  if (commit.typed.some((v) => longer(v) && near(v.at))) return 'prefix';
  if (near(commit.t) && commit.values.some((v) => v.match === 'exact' && longer(v))) return 'prefix';
  return null;
}

/**
 * A commit as the linker compares it: from what page.js gives commit().
 * `values` are [{ value, match }], match 'exact' or 'option'; `typed` the
 * live values of its edit, [{ value, at }].
 */
function commitRecord(c) {
  const values = [];
  const seen = new Set();
  for (const { value, match } of Array.isArray(c.values) ? c.values : []) {
    if (typeof value !== 'string' || !value.trim() || value.length > LINKS.valueChars) continue;
    const p = prepared(value);
    const key = `${match}\n${p.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    values.push({ ...p, match: match === 'option' ? 'option' : 'exact' });
  }
  const committed = new Set(values.map((v) => v.text));
  const typed = [];
  for (const { value, at } of Array.isArray(c.typed) ? c.typed : []) {
    if (typeof value !== 'string' || !value.trim() || value.length > LINKS.valueChars || typeof at !== 'number') continue;
    const p = prepared(value);
    if (committed.has(p.text) || typed.some((v) => v.text === p.text)) continue;
    typed.push({ ...p, at });
  }
  return {
    e: c.e,
    t: c.t,
    editAt: typeof c.editAt === 'number' && c.editAt <= c.t ? c.editAt : c.t,
    field: c.field ?? `event:${c.e}`,
    masked: typeof c.masked === 'string' ? c.masked : null,
    bool: typeof c.bool === 'boolean' ? c.bool : null,
    values,
    typed,
    /** `${req}\n${at}` of the links made, so that each is made once. */
    links: new Set(),
  };
}

// --- the linker ----------------------------------------------------------------

export class ValueLinker {
  /**
   * @param {object} opts
   * @param {(fields: object) => object|null} opts.emit  records an event (page.js's emit())
   * @param {() => number} [opts.now]
   * @param {typeof LINKS} [opts.limits]
   */
  constructor({ emit, now = () => Date.now(), limits = LINKS }) {
    Object.assign(this, { emit, now, limits });
    /**
     * Per tab: { commits, index, items, leafCount, editedAt, edits, held,
     * left, leftAt, gone }: the commit ring, oldest first, and its index
     * (see indexOf()); the leaf ring, as the requests and frames that gave
     * them, and how many leaves it holds; when the worker last heard of an
     * edit in the tab; the edits not yet committed, by field, { at, seen }:
     * when each began, and when it was last heard of (see editBegan()); the
     * requests and frames held unread while the tab was not busy (see
     * sent()); and, once it was forgotten, the commits set aside, as
     * [{ at, commits, index, edits }], when it last was, and whether it is
     * recorded no more (see forget()).
     */
    this.tabs = new Map();
    /**
     * Links made, links dropped for a cap, the comparisons of a leaf with a
     * commit made to find them, and the commits looked through for those
     * being edited when a request or frame started.
     */
    this.stats = { links: 0, dropped: 0, compared: 0, scanned: 0 };
    /** Per tab: the links dropped for a cap and not yet reported, { since, dropped, timer }. */
    this.capped = new Map();
    /** The timer of the next sweep() of every tab, and when it is due. */
    this.sweeper = null;
    this.sweepAt = Infinity;
    this.closed = false;
  }

  tab(tabId) {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = { commits: [], index: null, items: [], leafCount: 0, editedAt: -Infinity, edits: new Map(), held: [], left: [], leftAt: -Infinity, gone: false };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  /** The record of a tab something is edited or committed in: page.js says so of a tab it records, so one forgotten as gone is recorded again. */
  recordedTab(tabId) {
    const tab = this.tab(tabId);
    tab.gone = false;
    return tab;
  }

  /**
   * An edit of a field of the tab (`field`, the id its commits give) began
   * at `at`, as its first input says: what the tab's requests send is kept
   * for its commit, those held since the edit began included, and until
   * that commit a request that started since links to it, not to an
   * earlier one of the field. The agent commits every edit it reports
   * begun, the same value too.
   */
  editBegan(tabId, field, at = this.now()) {
    if (this.closed || tabId == null) return;
    const now = this.now();
    const tab = this.recordedTab(tabId);
    tab.editedAt = now;
    if (field != null) {
      const open = tab.edits.get(field);
      tab.edits.delete(field);
      tab.edits.set(field, { at: open ? Math.min(open.at, at) : at, seen: now });
    }
    this.wake(tabId, tab, at);
    this.schedule(tab);
  }

  /**
   * A field of the tab is being edited, as a live value of it says, in an
   * edit begun at `at`: what the tab's requests send is kept for its commit,
   * those held since included, and an edit of it begun is still under way.
   * A live value begins no edit: the agent sends them at other times too, as
   * when a click reads what a password manager filled in.
   */
  edited(tabId, field, at = this.now()) {
    if (this.closed || tabId == null) return;
    const now = this.now();
    const tab = this.recordedTab(tabId);
    tab.editedAt = now;
    const open = field == null ? null : tab.edits.get(field);
    if (open) {
      tab.edits.delete(field);
      tab.edits.set(field, { at: Math.min(open.at, at), seen: now });
    }
    this.wake(tabId, tab, at);
    this.schedule(tab);
  }

  /** Whether what a tab sends is read as it comes: the tab has commits, or the worker heard of an edit in it within the last LINKS.leafMs. */
  busy(tab, now) {
    this.prune(tab, now);
    return tab.commits.length > 0 || now - tab.editedAt <= this.limits.leafMs;
  }

  /**
   * Forget what is too old, or over the rings' sizes, an edit not heard of
   * for LINKS.editMs, whose commit is not coming, what was held unread for
   * LINKS.heldMs, and the commits set aside LINKS.leafMs ago (see forget()),
   * or made LINKS.commitMs ago, as every commit goes.
   */
  prune(tab, now) {
    const { leafMs, editMs, heldMs } = this.limits;
    if (tab.left.length) tab.left = tab.left.filter((group) => now - group.at <= leafMs && this.pruneCommits(group, now));
    while (tab.held.length && now - tab.held[0].arrived > heldMs) tab.held.shift();
    for (const [field, edit] of tab.edits) {
      if (now - edit.seen <= editMs) break;
      tab.edits.delete(field);
    }
    this.pruneCommits(tab, now);
    while (tab.items.length && (tab.leafCount > this.limits.leaves || now - tab.items[0].arrived > leafMs)) {
      tab.leafCount -= tab.items.shift().leaves.length;
    }
  }

  /** Forget the commits of a tab, or set aside, over the ring's size or LINKS.commitMs old; whether any are left. */
  pruneCommits(holder, now) {
    const { commits, commitMs } = this.limits;
    const before = holder.commits.length;
    while (holder.commits.length && (holder.commits.length > commits || now - holder.commits[0].t > commitMs)) holder.commits.shift();
    if (holder.commits.length !== before) holder.index = null;
    return holder.commits.length > 0;
  }

  /**
   * When the first thing a tab keeps is due to go, by its window (see
   * prune()), or the tab is due to be no longer busy, or no longer to tell
   * what its page sent before it was forgotten (see forget()): Infinity
   * when nothing of it is.
   */
  dueAt(tab, now) {
    const { commitMs, leafMs, editMs, heldMs } = this.limits;
    const edit = tab.edits.values().next().value;
    const ahead = (at) => (at > now ? at : Infinity);
    return Math.min(
      tab.commits.length ? tab.commits[0].t + commitMs : Infinity,
      tab.items.length ? tab.items[0].arrived + leafMs : Infinity,
      tab.held.length ? tab.held[0].arrived + heldMs : Infinity,
      edit ? edit.seen + editMs : Infinity,
      ...tab.left.map((group) => Math.min(group.at + leafMs, group.commits[0].t + commitMs)),
      ahead(tab.editedAt + leafMs),
      ahead(tab.leftAt + leafMs),
    );
  }

  /** Have sweep() run once what `tab` keeps first is due, unless it runs sooner. */
  schedule(tab) {
    const now = this.now();
    const at = this.dueAt(tab, now);
    if (this.closed || !(at < this.sweepAt)) return;
    clearTimeout(this.sweeper);
    this.sweepAt = at;
    // Past the window, which prune() keeps to the millisecond.
    this.sweeper = setTimeout(() => this.sweep(), Math.max(0, at - now) + 1);
    // In Node, so that a test can end; a service worker's timers keep nothing up.
    this.sweeper?.unref?.();
  }

  /**
   * Age every tab, whether it sends anything more or not: what it keeps
   * goes when its window is up, and a tab that keeps nothing, and is no
   * longer busy nor telling what its page sent before it was forgotten, is
   * forgotten whole. Then again once the next thing kept is due.
   */
  sweep() {
    clearTimeout(this.sweeper);
    this.sweeper = null;
    this.sweepAt = Infinity;
    if (this.closed) return;
    const now = this.now();
    let next = null;
    for (const [tabId, tab] of this.tabs) {
      this.prune(tab, now);
      const due = this.dueAt(tab, now);
      if (due === Infinity) this.tabs.delete(tabId);
      else if (!next || due < next.due) next = { tab, due };
    }
    if (next) this.schedule(next.tab);
  }

  /**
   * The commits of a tab by the values a leaf could equal: their text,
   * case-folded and digits, and what was typed. Made again when the commits
   * change, which is far less often than requests come. Masked commits are
   * not in it: they link only where a request was masked (see linkMasked()).
   */
  indexOf(tab) {
    if (tab.index) return tab.index;
    const index = { text: new Map(), fold: new Map(), digits: new Map(), typed: new Map(), booleans: [], typing: [] };
    const put = (map, key, commit) => {
      const list = map.get(key);
      if (list) list.push(commit);
      else map.set(key, [commit]);
    };
    for (const commit of tab.commits) {
      if (commit.masked) continue;
      for (const v of commit.values) {
        put(index.text, v.text, commit);
        put(index.fold, v.fold, commit);
        if (v.digits) put(index.digits, v.digits, commit);
      }
      for (const v of commit.typed) put(index.typed, v.text, commit);
      if (commit.bool != null) index.booleans.push(commit);
      if (commit.values.some((v) => v.match === 'exact') || commit.typed.length) index.typing.push(commit);
    }
    tab.index = index;
    return index;
  }

  /**
   * The commits a leaf could match, by the index: those of its text, its
   * case-folded text, its digits or what was typed, and, for a leaf long
   * enough to be a prefix, `editing`, the commits whose edit was under way
   * when its request started.
   */
  candidates(index, leaf, editing) {
    if ('bool' in leaf) return index.booleans;
    const found = new Set();
    for (const list of [index.text.get(leaf.text), index.fold.get(leaf.fold), leaf.digits ? index.digits.get(leaf.digits) : null, index.typed.get(leaf.text)]) {
      if (list) for (const c of list) found.add(c);
    }
    if (leaf.text.length >= this.limits.prefixChars) for (const c of editing) found.add(c);
    return found;
  }

  /**
   * Link the leaves of a request or frame (`item`) to the tab's commits: of
   * each field, the latest commit a leaf matches, unless the field was being
   * edited again when the request started, whose commit is to come. The
   * commits being edited when it started are found once for all its leaves,
   * so that a request of 5,000 leaves costs lookups, not a scan of the ring
   * for each. A place masking replaced is left to the masked commits.
   */
  offer(tabId, tab, item) {
    const index = this.indexOf(tab);
    const { skewMs } = this.limits;
    const editing = index.typing.filter((c) => item.start >= c.editAt - skewMs && item.start <= c.t + skewMs);
    this.stats.scanned += index.typing.length;
    const reedited = this.reedited(tab, item);
    for (const leaf of item.leaves) {
      if (maskedHere(item, leaf.at)) continue;
      const best = new Map();
      for (const commit of this.candidates(index, leaf, editing)) {
        if (reedited.has(commit.field)) continue;
        this.stats.compared += 1;
        const match = matchOf(commit, leaf, item.start, this.limits);
        if (!match) continue;
        const held = best.get(commit.field);
        if (!held || commit.t > held.commit.t) best.set(commit.field, { commit, match });
      }
      for (const { commit, match } of best.values()) this.link(tabId, commit, item, leaf, match);
    }
  }

  /** The fields of a tab being edited again when `item` started, whose commits to come it waits for. */
  reedited(tab, item) {
    const fields = new Set();
    for (const [field, edit] of tab.edits) if (edit.at <= item.start + this.limits.skewMs) fields.add(field);
    return fields;
  }

  /**
   * Link masked commits (`commits`) to the leaves of `item` at the places
   * it was masked, and there only: exactly as committed, a choice's option
   * as one, within the windows of any other link, and of each field the
   * latest. The whole body, `body`, is every place in it, as for a binary
   * body left out whole. With `earlier`, the commits of the same field
   * before, a place one of them took is left to it.
   */
  linkMasked(tabId, tab, item, commits, earlier = []) {
    if (!item.places || !commits.length) return;
    const reedited = this.reedited(tab, item);
    for (const leaf of item.leaves) {
      if ('bool' in leaf || !maskedHere(item, leaf.at)) continue;
      const key = `${item.req}\n${leaf.at}`;
      if (earlier.some((other) => other.links.has(key))) continue;
      const best = new Map();
      for (const commit of commits) {
        if (reedited.has(commit.field)) continue;
        const value = commit.values.find((v) => v.text === leaf.text);
        if (!value || matchOf(commit, leaf, item.start, this.limits) !== value.match) continue;
        const held = best.get(commit.field);
        if (!held || commit.t > held.commit.t) best.set(commit.field, { commit, match: value.match });
      }
      for (const { commit, match } of best.values()) this.link(tabId, commit, item, leaf, match);
    }
  }

  /** Emit one link, once per (commit, request, place), within the caps. */
  link(tabId, commit, item, leaf, match) {
    const key = `${item.req}\n${leaf.at}`;
    if (commit.links.has(key)) return;
    if (item.links >= this.limits.perEntry || this.stats.links >= this.limits.perCapture) return this.drop(tabId);
    commit.links.add(key);
    item.links += 1;
    this.stats.links += 1;
    this.emit({
      kind: 'link',
      t: Math.max(commit.t, item.start),
      tab: tabId,
      e: commit.e,
      req: item.req,
      at: leaf.at,
      match,
      masked: commit.masked ?? undefined,
    });
  }

  /** A link over a cap: counted, and reported as a gap at most every LINKS.gapMs. */
  drop(tabId) {
    this.stats.dropped += 1;
    let capped = this.capped.get(tabId);
    if (!capped) {
      capped = { since: this.now(), dropped: 0, timer: setTimeout(() => this.capGap(tabId), this.limits.gapMs) };
      this.capped.set(tabId, capped);
    }
    capped.dropped += 1;
  }

  capGap(tabId) {
    const capped = this.capped.get(tabId);
    if (!capped) return;
    clearTimeout(capped.timer);
    this.capped.delete(tabId);
    this.emit({ kind: 'gap', t: this.now(), tab: tabId, reason: 'cap', kinds: ['link'], since: capped.since, dropped: capped.dropped });
  }

  /** Keep a request's or frame's leaves for the commits to come, within the ring, in the order they arrived. */
  keep(tab, item) {
    if (item.leaves.length > this.limits.leaves) item.leaves = item.leaves.slice(0, this.limits.leaves);
    let i = tab.items.length;
    while (i > 0 && tab.items[i - 1].arrived > item.arrived) i -= 1;
    tab.items.splice(i, 0, item);
    tab.leafCount += item.leaves.length;
    this.prune(tab, this.now());
  }

  /**
   * A value committed in tab `tab`, as page.js recorded it: the event `e`
   * at `t`, the edit begun at `editAt`, the field it is a value of (an id,
   * so that a request links to its latest commit only), its `values`, a
   * checkbox's checked state as `bool`, the live values of its edit as
   * `typed`, and `masked`, why it was masked, for a credential.
   */
  commit(c) {
    if (this.closed || !isObject(c) || c.tab == null || typeof c.e !== 'string' || typeof c.t !== 'number') return;
    const commit = commitRecord(c);
    // Its field's edit is over, whatever the commit holds.
    this.tabs.get(c.tab)?.edits.delete(commit.field);
    if (!commit.values.length && commit.bool == null && !commit.typed.length) return;
    const tab = this.recordedTab(c.tab);
    // Those held since its edit began, as when nothing was typed before it.
    this.wake(c.tab, tab, commit.editAt);
    const earlier = tab.commits.filter((other) => other.field === commit.field);
    tab.commits.push(commit);
    tab.index = null;
    this.prune(tab, this.now());
    this.schedule(tab);
    // A masked value only where those requests were masked.
    if (commit.masked) {
      for (const item of tab.items) if (item.start >= commit.editAt - this.limits.skewMs) this.linkMasked(c.tab, tab, item, [commit], earlier);
      return;
    }
    // The requests sent before it, as it was typed: those that started after
    // its edit began, and that no earlier commit of its field took already,
    // when the request came before the worker heard of this edit; never at
    // a place masking replaced, which is a masked value's.
    for (const item of tab.items) {
      if (item.start < commit.editAt - this.limits.skewMs) continue;
      for (const leaf of item.leaves) {
        if (maskedHere(item, leaf.at)) continue;
        const key = `${item.req}\n${leaf.at}`;
        if (earlier.some((other) => other.links.has(key))) continue;
        const match = matchOf(commit, leaf, item.start, this.limits);
        if (match) this.link(c.tab, commit, item, leaf, match);
      }
    }
  }

  /**
   * A request, as capture.js emits its entry: what it sent, as it was sent,
   * and `places`, where masking then replaced values, as the `at` of the
   * entry's `_masked` items (see maskEntry() in mask.js).
   */
  entry(entry, places = []) {
    if (this.closed || !isObject(entry)) return;
    const tabId = entry._tabId;
    const req = entry._requestId;
    const request = entry.request;
    if (tabId == null || typeof req !== 'string' || !req || !isObject(request)) return;
    const now = this.now();
    const start = Date.parse(entry.startedDateTime);
    // Only what is read, kept until it is.
    const post = isObject(request.postData) ? { text: request.postData.text, mimeType: request.postData.mimeType, _encoding: request.postData._encoding } : undefined;
    const sent = { request: { url: request.url, postData: post } };
    this.sent(tabId, { req, start: Number.isFinite(start) ? start : now, arrived: now, places: placesOf(places), read: () => requestLeaves(sent, this.limits.entryLeaves) });
  }

  /**
   * A text frame a page sent over a WebSocket, once capture.js has masked it
   * after the page agents synced: `text` as it was sent, `index` its place
   * among the socket's frames, `t` when it was sent, and `places` where
   * masking replaced values in it, as `frame:<i>…`.
   */
  frame({ tabId, req, index, text, t, places = [] }) {
    if (this.closed || tabId == null || typeof req !== 'string' || !req || !Number.isInteger(index)) return;
    const now = this.now();
    const start = typeof t === 'number' && Number.isFinite(t) ? t : now;
    this.sent(tabId, { req, start, arrived: now, places: placesOf(places), read: () => frameLeaves(index, text, this.limits.entryLeaves) });
  }

  /**
   * What a tab sent, { req, start, arrived, places, read }, `read` giving
   * its leaves: read now while something in the tab is edited or
   * committed, else held unread for LINKS.heldMs, at most LINKS.held a tab,
   * for an edit the worker hears of after it (see wake()). What a tab sent
   * before it was forgotten is compared with the commits set aside then,
   * and not kept; what a tab no longer recorded sends after is not read.
   */
  sent(tabId, sent) {
    const known = this.tabs.get(tabId);
    if (known && sent.start < known.leftAt + this.limits.skewMs) return this.readLeft(tabId, known, sent);
    if (known?.gone) return;
    const tab = known ?? this.tab(tabId);
    if (this.busy(tab, sent.arrived)) this.read(tabId, tab, sent);
    else {
      tab.held.push(sent);
      while (tab.held.length > this.limits.held || sent.arrived - tab.held[0].arrived > this.limits.heldMs) tab.held.shift();
    }
    this.schedule(tab);
  }

  /** A request or frame read: its leaves, ready to compare, or null when it has none. */
  itemOf(sent) {
    const leaves = sent.read().map(prepareLeaf);
    return leaves.length ? { req: sent.req, start: sent.start, arrived: sent.arrived, leaves, links: 0, places: sent.places } : null;
  }

  /** Read what a tab sent, compare it with the commits there are, and keep it in the leaf ring. */
  read(tabId, tab, sent) {
    const item = this.itemOf(sent);
    if (!item) return;
    if (tab.commits.length) {
      this.offer(tabId, tab, item);
      this.linkMasked(tabId, tab, item, tab.commits.filter((c) => c.masked));
    }
    this.keep(tab, item);
  }

  /**
   * What a page a tab has left sent before it left, handed over since:
   * compared with what was committed in the tab until then, set aside
   * when it was forgotten, and not kept.
   */
  readLeft(tabId, tab, sent) {
    this.prune(tab, sent.arrived);
    const groups = tab.left.filter((group) => sent.start < group.at + this.limits.skewMs);
    const item = groups.length ? this.itemOf(sent) : null;
    if (!item) return;
    for (const group of groups) {
      this.offer(tabId, group, item);
      this.linkMasked(tabId, group, item, group.commits.filter((c) => c.masked));
    }
  }

  /** An edit begun at `at` heard of: what the tab sent since, and holds unread, is read. */
  wake(tabId, tab, at) {
    if (!tab.held.length) return;
    const now = this.now();
    const from = at - this.limits.skewMs;
    const held = tab.held;
    tab.held = [];
    for (const sent of held) {
      if (now - sent.arrived > this.limits.heldMs) continue;
      if (sent.start >= from) this.read(tabId, tab, sent);
      else tab.held.push(sent);
    }
  }

  /**
   * A tab whose page went, at `at`, where page activity is not recorded, or,
   * `gone`, that is no longer recorded at all, as when it closed. What was
   * committed in it is set aside, compared only with what its page sent
   * before `at` that capture.js hands over still, and goes LINKS.leafMs
   * later; nothing else of it is kept. What it sent before is never kept for
   * a commit to come, and a tab gone keeps nothing of what it sends until
   * something is edited or committed in it again.
   */
  forget(tabId, at = this.now(), { gone = false } = {}) {
    const was = this.tabs.get(tabId);
    this.tabs.delete(tabId);
    if (this.capped.has(tabId)) this.capGap(tabId);
    if (this.closed) return;
    const tab = this.tab(tabId);
    tab.left = was ? [...was.left] : [];
    if (was?.commits.length) tab.left.push({ at, commits: was.commits, index: was.index, edits: was.edits });
    tab.leftAt = Math.max(was?.leftAt ?? -Infinity, at);
    tab.gone = gone;
    this.prune(tab, this.now());
    this.schedule(tab);
  }

  /** Recording stops: the drops not yet reported are, and nothing is linked after. */
  drain() {
    for (const tabId of [...this.capped.keys()]) this.capGap(tabId);
    clearTimeout(this.sweeper);
    this.sweeper = null;
    this.sweepAt = Infinity;
    this.tabs.clear();
    this.closed = true;
  }
}
