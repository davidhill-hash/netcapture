// Page activity recorded from the debugger connection the extension already
// holds: navigations, tabs, dialogs and prerender activations, as events, and
// the session, gap and mark events around them; and the actions the page
// agent reports from the page (page/agent.js): clicks, submits, keys,
// scrolls, what was typed or chosen, files and drags, and the live values of
// the fields being edited, which are kept in memory only, for the capture to
// mask the network with (see secrets()), and, with what was committed, for
// value links (links.js) to find in what requests send. Built like
// capture.js, and as pure:
// every Chrome dependency is an argument, so the translation runs in Node
// (tests/page.test.mjs).
//
// An event is a JSON object (docs/protocol.md, the events feature; the kinds
// are docs/events.md): `id`, `kind` and `t`, in milliseconds since the epoch
// on the entries' clock; `tab`, `frame`, `top`, `url` and `page` when they
// apply; members of its kind; and anything large in `detail`. Members that
// are null or false are left out. A row, the event without its detail, is
// kept within EVENT_ROW_MAX_BYTES.
//
// Nothing here reaches the page: the debugger sees navigations, dialogs and
// targets without any script running in it, and its Page domain is already
// enabled for the network capture.
//
// Page activity is recorded only in tabs whose top-level document is on the
// capture's page sites (the policy's `pages`; see onPageSites() in
// policy.js), which Start chose: a navigation to another site, a dialog
// there, a tab showing one, are not recorded.

import { onPageSites } from './policy.js';
// Whether a tab's document has a title of its own, and its title masked.
import { documentTitle, maskTitle } from './title.js';

/** The most a row (an event without its detail) takes, in UTF-8 bytes of its JSON. */
export const EVENT_ROW_MAX_BYTES = 2048;
/** The most an event takes, its detail included (docs/protocol.md). */
export const EVENT_MAX_BYTES = 16_384;
/** The most an outline takes, its detail included (docs/protocol.md): the larger limit of its kind. */
export const OUTLINE_MAX_BYTES = 262_144;
/**
 * Outlines: at most `perCapture` a capture, then one of a frame at most
 * every `skippedMs` is recorded as skipped; at most `nodes` nodes each; the
 * latest outline of at most `frames` frames kept, for one the same as the
 * one before; the latest `refs` actions of a tab kept, for an outline to
 * name the one it followed; a manual outline (Snapshot now) taken within
 * `manualMs` of the click.
 */
export const OUTLINE_LIMITS = Object.freeze({ perCapture: 1000, skippedMs: 60_000, nodes: 2000, frames: 200, refs: 200, manualMs: 10_000 });
/**
 * The kinds of the Actions stream: what a capture records only with
 * Actions on. The others, session and gap, which describe the recording,
 * and outline, are recorded whenever a page stream is.
 */
export const ACTION_KINDS = Object.freeze(new Set(['navigate', 'tab', 'dialog', 'click', 'input', 'submit', 'key', 'scroll', 'file', 'drag', 'mark', 'link']));
/** The most a target descriptor takes, as page/describe.js keeps it. */
export const DESCRIPTOR_MAX_BYTES = 1536;
/**
 * What a tab's agents may report: `rate` actions a second, in bursts of up
 * to `burst`, and a gap for what is over at most every `gapMs`.
 */
export const AGENT_LIMITS = Object.freeze({ rate: 20, burst: 100, gapMs: 1000 });
/** The most frames a tab's frame map keeps, by the URL they show. */
const FRAMES_KEPT = 200;
const URL_MAX_CHARS = 2048;
const TITLE_MAX_CHARS = 300;
const MESSAGE_MAX_CHARS = 500;
const VALUE_MAX_CHARS = 1000;
/** The most files a file event names. */
const FILES_MAX = 20;
/** The most options a select's commit names, and the longest name of one. */
const SELECTED_MAX = 10;
const SELECTED_CHARS = 80;
/**
 * Live values: how long a field's latest value and its committed value are
 * used to mask the network, in milliseconds, how many fields are kept, and
 * the longest value kept. A longer value cannot be matched whole anyway.
 */
export const LIVE = Object.freeze({ latestMs: 60_000, committedMs: 30 * 60_000, fields: 500, valueChars: 8192, minChars: 4 });
/**
 * How long after a field's value was committed live its commit may come, in
 * milliseconds: the agent sends the live value just before the commit, over
 * the same port.
 */
const COMMIT_LIVE_MS = 5000;
/** A field's id as the agent gives it: its instance, and a count. */
const FIELD_ID = /^[a-z0-9]{1,12}:\d{1,9}$/;
/** A reason a value is masked, as mask.js gives them. */
const REASON = /^[a-z][a-z-]{0,39}$/;
/** How long Chrome's reason for a navigation it was asked for stays its cause. */
const CAUSE_MS = 5000;
/**
 * Navigation types Chrome announced, and reasons it gave for navigations a
 * frame asked for, that no commit has used yet: at most this many of each,
 * the latest. A frame that asks for a navigation and goes, as an ad's does,
 * leaves its reason behind.
 */
const STARTED_KEPT = 50;

/**
 * How long a navigation waits for its document's title, in milliseconds:
 * a load until DOMContentLoaded, when the head has been read, or this long;
 * a route change of a single-page app this long, for the app to set the
 * title of its new view.
 */
export const TITLE_WAITS = Object.freeze({ load: 3000, sameDocument: 1000 });

/**
 * How long a read of a tab (chrome.tabs.get, for its URL and title) is
 * waited for, in milliseconds. Chrome answers at once; one that does not is
 * given up, so that neither an event nor Stop waits on it for good.
 */
export const TAB_READ_MS = 2000;

/**
 * A worker's boot: 6 random base36 characters, new for each start of the
 * service worker. Event ids are `<boot>.<counter>`, so a worker restarted
 * mid-capture never reuses one.
 */
export function newBoot() {
  return [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => (byte % 36).toString(36)).join('');
}

const utf8 = new TextEncoder();
const bytesOf = (value) => utf8.encode(JSON.stringify(value)).length;

/** `text` cut to at most `max` characters, never inside a surrogate pair. */
function clip(text, max) {
  if (typeof text !== 'string' || text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

const withoutHash = (url) => {
  const text = String(url ?? '');
  const hash = text.indexOf('#');
  return hash === -1 ? text : text.slice(0, hash);
};

/** `event` without its null, undefined and false members. */
function compact(event) {
  for (const key of Object.keys(event)) if (event[key] == null || event[key] === false) delete event[key];
  return event;
}

/**
 * Keep a row within EVENT_ROW_MAX_BYTES by clipping its long strings, the
 * least useful first, each no shorter than its floor; a value clipped says
 * `truncated`. A file event's files, and a select's chosen options, that do
 * not fit are left out of the row, from the last, their names clipped
 * first, with `more` saying how many, and the detail has them all.
 */
function fitRow(event) {
  const floors = [['title', 64], ['url', 256], ['message', 64], ['value', 64], ['text', 64], ['optionValue', 64]];
  const size = () => {
    const { detail, ...row } = event;
    return bytesOf(row);
  };
  for (const [key, floor] of floors) {
    let excess = size() - EVENT_ROW_MAX_BYTES;
    if (excess <= 0) return;
    while (excess > 0 && typeof event[key] === 'string' && event[key].length > floor) {
      // Every character is at least one byte of JSON, so cutting as many
      // characters as the row is over makes it fit, when the field allows.
      event[key] = clip(event[key], Math.max(floor, event[key].length - excess));
      if (key === 'value') event.truncated = true;
      excess = size() - EVENT_ROW_MAX_BYTES;
    }
  }
  if (Array.isArray(event.files) && size() > EVENT_ROW_MAX_BYTES) {
    const all = event.files;
    event.detail = { ...event.detail, files: all };
    event.files = all.map((file) => ({ ...file, name: clip(file.name, 48) }));
    while (size() > EVENT_ROW_MAX_BYTES && event.files.length > 1) {
      event.files.pop();
      event.more = all.length - event.files.length;
    }
  }
  if (Array.isArray(event.selected) && size() > EVENT_ROW_MAX_BYTES) {
    const all = event.selected;
    event.detail = { ...event.detail, selected: all };
    event.selected = all.map((name) => clip(name, 24));
    while (size() > EVENT_ROW_MAX_BYTES && event.selected.length > 1) {
      event.selected.pop();
      event.more = all.length - event.selected.length;
    }
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A string an agent sent, clipped to `max`, or undefined when it is not one or is empty. */
function text(value, max) {
  return typeof value === 'string' && value !== '' ? clip(value, max) : undefined;
}

/** A URL an agent sent, absolute or a path and query, masked with `maskUrl` when there is one, then clipped to `max`. */
function maskedUrl(value, max, maskUrl) {
  const url = text(value, URL_MAX_CHARS);
  return url === undefined ? undefined : clip(maskUrl ? maskUrl(url) : url, max);
}

/** URLs a frame shows that are not of the web: what the frame that made it wrote, with that frame's origin or an opaque one. */
const LOCAL_SCHEME = /^(?:about|data|blob|filesystem|javascript):/i;

/** The longest document URL an agent's action is taken with; a longer one is not one the agent read. */
const AGENT_URL_CHARS = 16_384;

/** The document URL an agent sent with an action, as URL parses it, or undefined when it sent none that parses. */
function agentUrl(value) {
  if (typeof value !== 'string' || !value || value.length > AGENT_URL_CHARS) return undefined;
  try {
    return new URL(value).href;
  } catch {
    return undefined;
  }
}

/** A finite number an agent sent, rounded, within [min, max]; undefined otherwise. */
function whole(value, min = -1e9, max = 1e9) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.round(value);
  return n >= min && n <= max ? n : undefined;
}

const NAME_FROM = new Set(['labelledby', 'aria-label', 'label', 'contents', 'value', 'alt', 'placeholder', 'title']);
const STATES = ['required', 'disabled', 'checked', 'expanded', 'selected', 'readonly', 'invalid'];
const METHODS = new Set(['GET', 'POST', 'DIALOG']);

/**
 * A target descriptor as page/describe.js makes it, read member by member:
 * what is not a member of a descriptor, or not of its kind, is left out, and
 * strings are clipped. The form's action is masked again with `maskUrl`, as
 * the capture masks URLs: the agent masks it by the rules alone, and a
 * value typed into a credential field (the live-value rule) can be in it,
 * as in the URL of a page a GET form led to. Kept within
 * DESCRIPTOR_MAX_BYTES by giving up the least telling members first.
 */
function descriptor(raw, maskUrl = null) {
  if (raw.ignored === true) return { ignored: true };
  const d = {};
  const role = text(raw.role, 40);
  if (role && /^[a-z-]{2,40}$/.test(role)) d.role = role;
  for (const [key, max] of [['name', 160], ['tag', 40], ['type', 40], ['field', 160], ['id', 160], ['autocomplete', 100], ['placeholder', 160], ['testId', 160], ['label', 160]]) {
    const value = text(raw[key], max);
    if (value !== undefined) d[key] = value;
  }
  if (d.tag && !/^[a-z][a-z0-9-]{0,39}$/.test(d.tag)) delete d.tag;
  if (NAME_FROM.has(raw.nameFrom)) d.nameFrom = raw.nameFrom;
  if (Array.isArray(raw.state)) {
    const states = STATES.filter((state) => raw.state.includes(state));
    if (states.length) d.state = states;
  }
  if (isObject(raw.form)) {
    const form = { name: text(raw.form.name, 160), id: text(raw.form.id, 160), method: METHODS.has(raw.form.method) ? raw.form.method : undefined, action: maskedUrl(raw.form.action, 300, maskUrl) };
    for (const key of Object.keys(form)) if (form[key] === undefined) delete form[key];
    if (Object.keys(form).length) d.form = form;
  }
  if (Array.isArray(raw.context)) {
    const context = raw.context.filter((c) => typeof c === 'string' && c !== '').slice(0, 4).map((c) => clip(c, 120));
    if (context.length) d.context = context;
  }
  if (Array.isArray(raw.rect) && raw.rect.length === 4 && raw.rect.every((n) => typeof n === 'number' && Number.isFinite(n))) d.rect = raw.rect.map(Math.round);
  if (raw.shadow === 'open' || raw.shadow === 'closed') d.shadow = raw.shadow;
  for (const key of ['context', 'label', 'placeholder', 'testId', 'autocomplete', 'id', 'form']) {
    if (bytesOf(d) <= DESCRIPTOR_MAX_BYTES) break;
    delete d[key];
  }
  return d;
}

/** A descriptor reduced to what names an element: its role, name, test id and field, as a drag's ends and a listbox's option are. */
function lite(raw) {
  if (!isObject(raw)) return null;
  const d = descriptor(raw);
  if (d.ignored) return d;
  const out = {};
  for (const key of ['role', 'name', 'testId', 'field']) if (d[key] !== undefined) out[key] = d[key];
  return out;
}

/** A value an agent sent: a string, at most VALUE_MAX_CHARS, or { masked: reason }; undefined otherwise. */
function typedValue(raw) {
  if (typeof raw === 'string') return clip(raw, VALUE_MAX_CHARS);
  if (isObject(raw) && typeof raw.masked === 'string' && REASON.test(raw.masked)) return { masked: raw.masked };
  return undefined;
}

/** The base name of a file name, should one come with a path. */
function baseName(name) {
  if (typeof name !== 'string') return undefined;
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  return base ? clip(base, 255) : undefined;
}

const NAMED_KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn', 'FnLock', 'Hyper', 'Super', 'OS']);
const MODS = ['ctrl', 'alt', 'shift', 'meta'];

/**
 * Each kind of action: `read` gives the row fields it has, from what the
 * agent sent and the capture's maskUrl, or null for an action of that kind
 * that is not recorded; the members of its target named in `target` are
 * added to the row; `detail` gives its detail, from the target, what the
 * agent sent and the row fields as checked, by default the target alone. A
 * kind with `target` null has none, and its detail says what it names.
 */
const AGENT_KINDS = Object.freeze({
  click: {
    target: ['role', 'name', 'field'],
    read: (item) => ({
      button: whole(item.button, 0, 4),
      count: whole(item.count, 0, 10),
      x: whole(item.x),
      y: whole(item.y),
    }),
  },
  submit: {
    target: ['name'],
    read: (item, maskUrl) => ({
      method: METHODS.has(item.method) ? item.method : undefined,
      action: maskedUrl(item.action, 200, maskUrl),
      override: typeof item.override === 'string' && /^[A-Z]{1,16}$/.test(item.override) ? item.override : undefined,
    }),
  },
  key: {
    target: ['role', 'name'],
    read: (item) => {
      const mods = Array.isArray(item.mods) ? MODS.filter((m) => item.mods.includes(m)) : [];
      const key = typeof item.key === 'string' ? item.key : '';
      const named = NAMED_KEYS.has(key) || /^F(?:[1-9]|1[0-2])$/.test(key);
      // A chord: a key held with Ctrl or Meta, never a modifier alone. Never
      // a key a person types into a page.
      const chord = (mods.includes('ctrl') || mods.includes('meta')) && key.length > 0 && key.length <= 16 && !MODIFIER_KEYS.has(key);
      if (!named && !chord) return null;
      return { key, mods: mods.length ? mods : undefined };
    },
  },
  scroll: {
    target: ['role', 'name'],
    read: (item) => ({
      x: whole(item.x, 0),
      y: whole(item.y, 0),
      maxY: whole(item.maxY, 0),
    }),
  },
  input: {
    target: ['role', 'name', 'field'],
    read: (item) => {
      const state = item.state === 'start' || item.state === 'commit' ? item.state : null;
      if (!state) return null;
      const via = item.via === 'option' || item.via === 'editable' ? item.via : undefined;
      if (state === 'start') return { state, via };
      const value = typedValue(item.value);
      if (value === undefined) return null;
      const shown = typeof value === 'string';
      const selected = shown && Array.isArray(item.selected) ? item.selected.filter((s) => typeof s === 'string').slice(0, SELECTED_MAX).map((s) => clip(s, SELECTED_CHARS)) : [];
      return {
        state,
        value,
        truncated: shown && (item.truncated === true || item.value.length > VALUE_MAX_CHARS),
        checked: item.checked === true,
        selected: selected.length ? selected : undefined,
        via,
        optionValue: shown && via === 'option' ? text(item.optionValue, VALUE_MAX_CHARS) : undefined,
      };
    },
    detail: (target, item, fields) => {
      const detail = { target };
      const option = item.via === 'option' ? lite(item.option) : null;
      // An option is named by its text, which is the choice: of a masked one, only its role.
      if (option) detail.option = isObject(fields.value) && !option.ignored ? { role: 'option' } : option;
      const boxes = whole(item.boxes, 2, 64);
      if (boxes) detail.boxes = boxes;
      return detail;
    },
  },
  file: {
    target: ['role', 'name', 'field'],
    read: (item) => {
      const via = item.via === 'picker' || item.via === 'drop' ? item.via : null;
      if (!via || !Array.isArray(item.files)) return null;
      const files = [];
      for (const raw of item.files.slice(0, FILES_MAX)) {
        const name = isObject(raw) ? baseName(raw.name) : undefined;
        if (!name) continue;
        const size = typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size >= 0 ? Math.min(Math.round(raw.size), Number.MAX_SAFE_INTEGER) : undefined;
        const file = { name, size, type: text(raw.type, 100) };
        for (const key of Object.keys(file)) if (file[key] === undefined) delete file[key];
        files.push(file);
      }
      return files.length ? { via, files } : null;
    },
  },
  drag: {
    target: null,
    read: (item) => {
      const via = item.via === 'html' || item.via === 'pointer' ? item.via : null;
      if (!via || !lite(item.from) || !lite(item.to)) return null;
      return { via, dx: whole(item.dx), dy: whole(item.dy) };
    },
    detail: (_target, item) => ({ from: lite(item.from), to: lite(item.to) }),
  },
});

// --- outline nodes ------------------------------------------------------------

/**
 * An outline `event` cut down, in place, to `maxBytes` as `size()` measures
 * it: its last nodes left out until it fits, or none is left, and marked
 * `truncated: 'bytes'`.
 */
function cutNodes(event, maxBytes, size = () => bytesOf(event)) {
  const nodes = event.detail.nodes;
  event.truncated = 'bytes';
  for (let over = size() - maxBytes; over > 0 && nodes.length; over = size() - maxBytes) {
    while (over > 0 && nodes.length) over -= bytesOf(nodes.pop()) + 1;
    event.nodes = nodes.length;
  }
}

/**
 * An event cut down to at most `maxBytes` of JSON in UTF-8, as a chunk of
 * a server that takes no larger one has room for: an outline's last nodes
 * left out, as when it is recorded, a snapshot's last resources, each then
 * counted as missing, and, when that is not enough or it is another kind,
 * its detail. The input is not modified; one that fits is
 * returned as it is. See fitBeforeSend() in background.js.
 */
export function fitEvent(event, maxBytes) {
  if (bytesOf(event) <= maxBytes) return event;
  const out = structuredClone(event);
  if (out.kind === 'outline' && Array.isArray(out.detail?.nodes)) cutNodes(out, maxBytes);
  // A snapshot gives up its last resources, each then missing, before its documents.
  if (out.kind === 'snapshot' && Array.isArray(out.detail?.resources)) {
    let over = bytesOf(out) - maxBytes;
    const list = out.detail.resources;
    while (list.length && over > 0) {
      over -= bytesOf(list.pop()) + 1;
      out.missing = (out.missing ?? 0) + 1;
    }
  }
  // A snapshot or a screenshot is its detail: without it, it is one not taken.
  if (bytesOf(out) > maxBytes && (out.kind === 'snapshot' || out.kind === 'screenshot')) return notTaken(out, 'too-large');
  if (bytesOf(out) > maxBytes) delete out.detail;
  return out;
}

/** A snapshot or a screenshot event as one not taken, `why`: its envelope, what it followed, and why. */
function notTaken(event, why) {
  const out = {};
  for (const key of ['id', 'kind', 't', 'tab', 'frame', 'top', 'url', 'page', 'reason', 'of']) if (event[key] !== undefined) out[key] = event[key];
  out.skipped = why;
  return out;
}

/** Why an outline was taken, and what stopped its walk early. */
const OUTLINE_REASONS = new Set(['load', 'route', 'action', 'input', 'manual', 'stop']);
/** Why an agent asks for a snapshot: Snapshot now and Stop are the worker's own. */
const SNAPSHOT_REASONS = new Set(['load', 'route', 'action']);
const TRUNCATED = new Set(['elements', 'nodes', 'bytes', 'time']);
/** The shortest typed value looked for inside an outline's text; a shorter one only as a whole. */
const LIVE_TEXT_CHARS = 6;
/** The members of an outline node, each read as page/outline.js writes it, and how long its strings may be. */
const NODE_STRINGS = Object.freeze([['name', 160], ['field', 160], ['text', 120], ['message', 160]]);

/**
 * `text` with every value typed into a credential field that it holds
 * replaced with [masked:<reason>], as the network's text is (`live` from
 * PageRecorder.liveText()), or as it is when it holds none: a value of at
 * least LIVE_TEXT_CHARS characters wherever it is in the text, and a
 * shorter one, as a PIN, when it is the whole text, as a dialog that shows
 * the PIN typed holds it.
 */
function maskLive(text, live) {
  if (!live || typeof text !== 'string' || !text) return text;
  const whole = live.exact.get(text.trim());
  if (whole !== undefined) return `[masked:${whole}]`;
  let out = text;
  for (const [value, reason] of live.within) if (out.includes(value)) out = out.split(value).join(`[masked:${reason}]`);
  return out;
}

/**
 * An outline node as page/outline.js makes it, read member by member: what
 * is not a member of a node is left out, strings are clipped and URLs
 * masked again with `maskUrl`, and with Mask credentials on (`live` from
 * liveText(), or `recorder` for its card rule) a value that is a
 * credential, by the card rule or as typed into a credential field, is
 * {masked: reason}, and text that holds one has it replaced. Null for one
 * that is not a node.
 */
function outlineNode(raw, maskUrl, live, recorder) {
  if (!isObject(raw)) return null;
  const d = whole(raw.d, 0, 256);
  if (d === undefined) return null;
  const node = { d };
  if (raw.ignored === true) return { d, ignored: true };
  const role = text(raw.role, 40);
  if (role && /^[a-z-]{2,40}$/.test(role)) node.role = role;
  for (const [key, max] of NODE_STRINGS) {
    const value = text(raw[key], max);
    if (value !== undefined) node[key] = live ? maskLive(value, live) : value;
  }
  const type = text(raw.type, 40);
  if (type && /^[a-z-]{1,40}$/.test(type)) node.type = type;
  if ('value' in raw) {
    const value = typedValue(raw.value);
    if (value !== undefined) node.value = typeof value === 'string' ? clip(value, 200) : value;
    if (typeof node.value === 'string' && recorder.mask) {
      const checked = recorder.checkValue({ value: node.value }, { field: node.field });
      if (isObject(checked.value)) node.value = checked.value;
      else if (live) node.value = maskLive(node.value, live);
    }
  }
  if (Array.isArray(raw.state)) {
    const states = STATES.filter((state) => raw.state.includes(state));
    if (states.length) node.state = states;
  }
  const level = whole(raw.level, 1, 9);
  if (level !== undefined && node.role === 'heading') node.level = level;
  for (const [key, max] of [['href', 200], ['action', 200], ['frame', 300]]) {
    const value = maskedUrl(raw[key], max, maskUrl);
    if (value !== undefined) node[key] = value;
  }
  if (METHODS.has(raw.method)) node.method = raw.method;
  const more = whole(raw.more, 1, 1e9);
  if (more !== undefined) node.more = more;
  if (Array.isArray(raw.rect) && raw.rect.length === 4 && raw.rect.every((n) => typeof n === 'number' && Number.isFinite(n))) node.rect = raw.rect.map(Math.round);
  if (raw.implicit === true) node.implicit = true;
  // A node says what it is, or what it holds, or how many like it were left out.
  return node.role || node.text || node.more ? node : null;
}

/**
 * The debugger events PageRecorder reads; it ignores every other. A caller
 * that hands it the debugger's events can leave out the rest, the network's
 * many among them.
 */
export const PAGE_EVENTS = Object.freeze(
  new Set([
    'Page.frameStartedNavigating',
    'Page.frameRequestedNavigation',
    'Page.frameNavigated',
    'Page.frameDetached',
    'Page.navigatedWithinDocument',
    'Page.domContentEventFired',
    'Page.javascriptDialogOpening',
    'Page.javascriptDialogClosed',
    'Target.attachedToTarget',
    'Target.targetInfoChanged',
    'Target.detachedFromTarget',
    'Network.requestWillBeSent',
  ]),
);

export class PageRecorder {
  /**
   * @param {object} opts
   * @param {string} opts.boot                 the worker's boot, see newBoot()
   * @param {(url: string) => string} [opts.maskUrl]  masks a URL as the capture masks one
   * @param {object|null} [opts.mask]           the credential masker (mask.js), or null with Mask credentials off
   * @param {(tabId: number) => string|null} [opts.pageRef]   the HAR page current in a tab
   * @param {(source: object, loaderId: string) => {requestId: string, wallTime: number}|null} [opts.documentRequest]
   *        the document request of a navigation, as the capture holds it
   * @param {(url: string) => boolean} [opts.onServer]  a URL on the netcapture server, never recorded
   * @param {(url: string) => boolean} [opts.excluded]  a document the exclude filter leaves out
   * @param {'all'|string[]} [opts.pages]  the page sites, made valid (see normalizePages() in policy.js)
   * @param {(tabId: number) => void} [opts.onLeave]  a tab's top-level document is no longer one recorded
   * @param {(tabId: number) => void} [opts.onEnter]  a tab's top-level document moved within itself from a URL not recorded to one that is
   * @param {boolean} [opts.agents]  a page stream the agent records is on (see agentMayArm())
   * @param {boolean} [opts.actions]  the Actions stream is on: its kinds (ACTION_KINDS) are recorded
   * @param {boolean} [opts.outlines]  the Outlines stream is on: the agents' outlines are recorded (see agentOutline())
   * @param {boolean} [opts.snapshots]  the Snapshots stream is on: the agents' snapshot requests are taken (see agentSnapshot())
   * @param {(tabId: number, want: object) => Promise<any>} [opts.onSnapshot]  a snapshot of a tab is wanted, { reason, of, at, visible } (see SnapshotRecorder in snapshots.js)
   * @param {(event: object, visible: boolean) => void} [opts.onOutline]  a top frame's outline was recorded, for its screenshot
   * @param {(tabId: number) => void} [opts.onRoute]  a tab's top-level document recorded moved within itself, for its agent's outline and snapshot
   * @param {{rate: number, burst: number, gapMs: number}} [opts.limits]  see AGENT_LIMITS
   * @param {object|null} [opts.links]  value links (a ValueLinker of links.js), handed each value committed
   * @param {(tabId: number) => Promise<{url: string, title: string}|null>} [opts.tabInfo]  chrome.tabs.get
   * @param {(target: object, method: string, params?: object) => Promise<any>} [opts.send]
   *        a DevTools command, with a time limit
   * @param {(event: object, blobs: object[], stored: ?function) => void} opts.onEvent  an event recorded, with the blobs its detail refers to, and what to call once they are stored
   * @param {() => Promise<void>|null} [opts.synced]
   *        settled once the page agents have handed over every value they
   *        sent before it was asked for, or null when there is none to wait
   *        for (see syncAgents() in background.js)
   * @param {() => number} [opts.now]
   * @param {{load: number, sameDocument: number}} [opts.waits]  see TITLE_WAITS
   * @param {number} [opts.tabReadMs]  see TAB_READ_MS
   */
  constructor({
    boot,
    maskUrl = (url) => url,
    mask = null,
    pageRef = () => null,
    documentRequest = () => null,
    onServer = () => false,
    excluded = () => false,
    pages = 'all',
    onLeave = () => {},
    onEnter = () => {},
    agents = false,
    actions = true,
    outlines = false,
    snapshots = false,
    onSnapshot = async () => null,
    onOutline = () => {},
    onRoute = () => {},
    limits = AGENT_LIMITS,
    links = null,
    tabInfo = async () => null,
    send = async () => null,
    onEvent,
    synced = () => null,
    now = () => Date.now(),
    waits = TITLE_WAITS,
    tabReadMs = TAB_READ_MS,
  }) {
    Object.assign(this, { boot, maskUrl, mask, pageRef, documentRequest, onServer, excluded, onLeave, onEnter, onRoute, onSnapshot, onOutline, links, tabInfo, send, onEvent, synced, now, waits, tabReadMs });
    this.snapshots = Boolean(snapshots);
    this.pages = pages === 'all' || Array.isArray(pages) ? pages : 'all';
    this.agents = Boolean(agents);
    this.actions = Boolean(actions);
    this.outlines = Boolean(outlines);
    /**
     * Outlines recorded, for their cap, which a resumed capture sets to
     * those it recorded before; when each frame's last was said to be
     * skipped past it; the latest of each frame, for one the same; the event
     * ids of the agents' actions, for those an outline follows.
     */
    this.outlineCount = 0;
    this.skippedAt = new Map();
    this.lastOutlines = new Map();
    this.actionIds = new Map();
    this.limits = limits;
    /** Per tab: the token bucket of its agents' actions, and the gap of what it let through no more. */
    this.buckets = new Map();
    this.limited = new Map();
    /** With every site, tab events follow the tabs alone, as before sites could be chosen. */
    this.allSites = this.pages === 'all';
    this.counter = 0;
    this.stats = { events: 0 };
    /** Set by drain(): nothing is recorded after Stop. */
    this.closed = false;
    /**
     * Per tab: { mainFrame, url, route, pending, document, frameTree }.
     * `url` is the URL the tab's top-level document was last known to show,
     * as Chrome reported it; `route` the one the debugger last reported its
     * top frame at, by a navigation; `pending` the navigations waiting for
     * their title; `document` counts the documents it has shown, so that
     * work begun for one can tell the next has replaced it.
     */
    this.tabs = new Map();
    /** Tabs the capture records. See track(). */
    this.recorded = new Set();
    /**
     * Tabs whose tab events are reported: those it records, and those a
     * recorded tab opened, which it may not record. A tab reported only for
     * its opener makes none of the tabs it opens known in turn.
     */
    this.known = new Set();
    /** Chrome's reason for a navigation a frame asked for: `${tabId}:${frameId}` -> { reason, at }. */
    this.requested = new Map();
    /** navigationType of a navigation Chrome started: `${tabId}:${loaderId}` -> type. */
    this.started = new Map();
    /** Pages Chrome is prerendering in a tab: `${tabId}:${sessionId}` -> { targetId, url, req }. */
    this.prerenders = new Map();
    /** Dialogs open: `${tabId}:${sessionId}` -> what Chrome said when it opened. */
    this.dialogs = new Map();
    /** Title reads and emissions under way. See settled(). */
    this.work = new Set();
    /**
     * The live values of the fields being edited, by `${tabId}:${field}`, in
     * memory only, the most recently changed last: { reason, latest,
     * latestAt, recent, committed, committedAt, edit }, `edit` being the
     * edit under way, { at, done }, from its first input. See agentLive().
     */
    this.fields = new Map();
    /** Bumped whenever what secrets() gives may have changed, and what it gave. */
    this.fieldsVersion = 0;
    this.secretsCache = { version: -1, at: 0, list: null, values: null };
  }

  // --- the envelope -----------------------------------------------------------

  /**
   * Record an event: give it an id, leave out what is empty, fit its row.
   * One of the Actions stream's kinds is not recorded with Actions off.
   * `blobs` are those its detail refers to, as a snapshot's are, which are
   * stored with it, and `stored` is called once it and they are.
   */
  emit(fields, blobs = [], stored = null) {
    if (this.closed || (!this.actions && ACTION_KINDS.has(fields.kind))) return null;
    const event = compact({ id: `${this.boot}.${++this.counter}`, ...fields });
    fitRow(event);
    this.stats.events += 1;
    // The navigation a tab's load and route outlines follow.
    if (event.kind === 'navigate' && event.tab != null) this.tab(event.tab).navigated = event.id;
    this.onEvent(event, blobs, stored);
    return event;
  }

  /** A page's title as an event carries it: masked like a URL, the values typed into credential fields masked in it too, and clipped. */
  title(raw) {
    if (typeof raw !== 'string' || !raw) return undefined;
    const live = this.mask ? this.liveText() : null;
    const masked = maskTitle(raw, this.maskUrl);
    return clip(live ? maskLive(masked, live) : masked, TITLE_MAX_CHARS) || undefined;
  }

  /** A URL as an event carries it: masked, and clipped. */
  url(raw) {
    return typeof raw === 'string' && raw ? clip(this.maskUrl(raw), URL_MAX_CHARS) : undefined;
  }

  /** Whether a page at `url` is on the capture's page sites. */
  onSites(url) {
    return onPageSites(url, this.pages);
  }

  /**
   * Whether a top-level document at `url` is page activity this capture
   * records: not an empty tab, not the netcapture server, not left out by the
   * exclude filter, which applies to documents as well as requests, and on
   * the page sites.
   */
  recordable(url) {
    return (
      typeof url === 'string' && url !== '' && url !== 'about:blank' && !this.onServer(url) && !this.excluded(url) && this.onSites(url)
    );
  }

  /**
   * Whether a tab event of a tab whose page is at `url` is recorded: with
   * every site, whatever it shows; with sites chosen, when it shows one of
   * them.
   */
  tabRecorded(url) {
    return this.allSites || this.recordable(url);
  }

  /** The URL a tab event carries for a tab at `raw`: none for one whose page is not recorded. */
  tabUrl(raw) {
    return this.recordable(raw) ? this.url(raw) : undefined;
  }

  tab(tabId) {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      // `frames`: the tab's other frames, as the debugger reported them, by
      // id, with the URL each shows, for the agent's actions (see frameOf()).
      // `linkFrom`: since when what is typed in it can be part of a value
      // committed, for value links (see unlink()).
      tab = { mainFrame: null, url: null, route: null, pending: [], document: 0, frameTree: null, frames: new Map(), linkFrom: -Infinity };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  page(tabId) {
    return this.pageRef(tabId) ?? undefined;
  }

  watch(promise) {
    const run = promise.catch((err) => console.warn('[har] page event', String(err)));
    this.work.add(run);
    run.finally(() => this.work.delete(run));
    return run;
  }

  /** Resolves once every title read and event under way is done. */
  async settled() {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  // --- titles -------------------------------------------------------------------

  /** What chrome.tabs.get says of a tab, or null when it fails or does not answer within tabReadMs. */
  readTab(tabId) {
    let timer;
    return Promise.race([
      Promise.resolve()
        .then(() => this.tabInfo(tabId))
        .catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), this.tabReadMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * The title of a tab's document, masked like a URL, when the tab still
   * shows `url`, apart from its fragment. Read through chrome.tabs, so
   * nothing runs in the page. Chrome titles a page without a title with its
   * URL, as it shows URLs; that is no title (see documentTitle() in
   * title.js).
   */
  async titleOf(tabId, url = null) {
    const info = await this.readTab(tabId);
    if (!info) return undefined;
    if (url !== null && withoutHash(info.url) !== withoutHash(url)) return undefined;
    return this.cleanTitle(info);
  }

  cleanTitle(info) {
    const title = documentTitle(info);
    return title === null ? undefined : clip(maskTitle(title, this.maskUrl), TITLE_MAX_CHARS);
  }

  /** Hold a navigation until its title can be read, at most `ms`. `item.released` settles once it is recorded. */
  hold(tabId, item, ms) {
    const tab = this.tab(tabId);
    item.released = new Promise((resolve) => (item.onReleased = resolve));
    item.timer = setTimeout(() => this.release(tabId, item), ms);
    tab.pending.push(item);
  }

  /**
   * Record a held navigation now: with its title, unless its document is
   * gone. Its URL, in `fields` as it was, is masked here, once the page
   * agents have handed over the values they sent before: the debugger can
   * report a navigation to a URL that carries one first, as a GET form's
   * does (see Capture.agentsSynced()).
   */
  release(tabId, item, { title = true } = {}) {
    clearTimeout(item.timer);
    const tab = this.tab(tabId);
    const i = tab.pending.indexOf(item);
    if (i !== -1) tab.pending.splice(i, 1);
    return this.watch(
      (async () => {
        await this.agentsSynced();
        const read = title ? await this.titleOf(tabId, item.url) : undefined;
        this.emit({ ...item.fields, url: this.url(item.fields.url), title: read });
      })().finally(() => item.onReleased?.()),
    );
  }

  /** Settled once the page agents have handed over the values they sent before, with Mask credentials on; at once otherwise. */
  async agentsSynced() {
    const synced = this.mask ? this.synced() : null;
    if (synced) await synced;
  }

  /** A new document replaced a tab's last: what waited for that one's title is recorded without it. */
  supersede(tabId) {
    const tab = this.tab(tabId);
    tab.document += 1;
    for (const item of [...tab.pending]) this.release(tabId, item, { title: false });
  }

  // --- the debugger's events ----------------------------------------------------

  async handleEvent(source, method, params = {}) {
    if (this.closed || source?.tabId == null) return undefined;
    switch (method) {
      case 'Page.frameStartedNavigating':
        return this.onStartedNavigating(source, params);
      case 'Page.frameRequestedNavigation':
        return this.onRequestedNavigation(source, params);
      case 'Page.frameNavigated':
        this.noteFrame(source, params.frame);
        return this.onFrameNavigated(source, params);
      case 'Page.frameDetached':
        return this.onFrameDetached(source, params);
      case 'Page.navigatedWithinDocument':
        return this.onWithinDocument(source, params);
      case 'Page.domContentEventFired':
        return this.onContentLoaded(source);
      case 'Page.javascriptDialogOpening':
        return this.onDialogOpening(source, params);
      case 'Page.javascriptDialogClosed':
        return this.onDialogClosed(source, params);
      case 'Target.attachedToTarget':
        return this.onAttachedToTarget(source, params);
      case 'Target.targetInfoChanged':
        return this.onTargetInfoChanged(source, params);
      case 'Target.detachedFromTarget':
        return this.onDetachedFromTarget(source, params);
      case 'Network.requestWillBeSent':
        return this.onDocumentRequest(source, params);
      default:
        return undefined;
    }
  }

  // Navigations of the top-level frame are reported on the tab's own session.
  // A frame reports on that session when it runs in the page's process, and on
  // a session of its own when it runs in another (an out-of-process iframe);
  // so does a page Chrome is prerendering, which is no navigation until it is
  // shown (see onTargetInfoChanged).

  /** Chrome says what kind of navigation it starts (feature-detected: Chrome 131 and later). */
  onStartedNavigating(source, params) {
    if (source.sessionId || !params.loaderId || !params.navigationType) return;
    this.started.set(`${source.tabId}:${params.loaderId}`, params.navigationType);
    if (this.started.size > STARTED_KEPT) this.started.delete(this.started.keys().next().value);
  }

  /** Why the page asked for a navigation: a link, a form, a script, a refresh. */
  onRequestedNavigation(source, params) {
    if (source.sessionId || !params.frameId || !params.reason) return;
    const key = `${source.tabId}:${params.frameId}`;
    // The latest last, so that the oldest is the first to go.
    this.requested.delete(key);
    this.requested.set(key, { reason: params.reason, at: this.now() });
    if (this.requested.size > STARTED_KEPT) this.requested.delete(this.requested.keys().next().value);
  }

  onFrameNavigated(source, params) {
    if (source.sessionId) return;
    const frame = params.frame || {};
    if (frame.parentId) return;
    const tabId = source.tabId;
    const tab = this.tab(tabId);
    if (frame.id) tab.mainFrame = frame.id;
    // A document of its own, with frames of its own, unless it came back
    // from the back/forward cache with them.
    if (params.type !== 'BackForwardCacheRestore') tab.frames.clear();
    this.supersede(tabId);
    const now = this.now();
    const asked = this.requested.get(`${tabId}:${frame.id}`);
    this.requested.delete(`${tabId}:${frame.id}`);
    const type = this.started.get(`${tabId}:${frame.loaderId}`);
    this.started.delete(`${tabId}:${frame.loaderId}`);
    const raw = `${frame.url ?? ''}${frame.urlFragment ?? ''}`;
    tab.url = raw;
    tab.route = raw;
    if (!this.recordable(raw)) {
      this.left(tabId);
      return;
    }
    this.back(tab, now);
    const backForward = params.type === 'BackForwardCacheRestore';
    // The document request this navigation loaded: its request id is the
    // navigation's loader id. A page restored from the back/forward cache
    // loaded nothing.
    const document = backForward ? null : this.documentRequest(source, frame.loaderId);
    const fields = {
      kind: 'navigate',
      // At the start of its document request, as its HAR page is; otherwise
      // when Chrome committed it.
      t: document?.wallTime ? document.wallTime * 1000 : now,
      tab: tabId,
      frame: frame.id,
      top: true,
      // As it is, masked when it is recorded (see release()).
      url: raw,
      page: this.page(tabId),
      how: backForward ? 'back-forward' : 'load',
      type,
      cause: asked && now - asked.at <= CAUSE_MS ? asked.reason : undefined,
      req: document?.requestId,
    };
    // A restored page has its title already; a loading one once its head is read.
    if (backForward) return this.release(tabId, { fields, url: raw });
    this.hold(tabId, { fields, url: raw, load: true }, this.waits.load);
  }

  /**
   * A tab whose top-level document is no longer one recorded: its agents
   * are disarmed (onLeave), and value links forget what was committed in
   * it, which is not compared with the requests of a page not recorded,
   * as of another site the same password is typed into, only with what
   * the page it left sent before now, still to be handed over.
   */
  left(tabId) {
    this.unlink(tabId, this.now());
    this.onLeave(tabId);
  }

  /**
   * Value links forget a tab whose page went, at `at`, where page activity
   * is not recorded (see forget() in links.js). Until it comes back
   * (back()), nothing typed in it is part of a value committed in it: an
   * edit begun there, or a prompt opened there, counts from when it came
   * back, so that nothing the page sent there is compared with its value.
   */
  unlink(tabId, at) {
    this.links?.forget(tabId, at);
    this.tab(tabId).linkFrom = Infinity;
  }

  /** A tab's page is, at `now`, where page activity is recorded: back, when value links had forgotten it (see unlink()). */
  back(tab, now) {
    if (tab.linkFrom === Infinity) tab.linkFrom = now;
  }

  /**
   * Since when what is typed in a tab can be part of a value committed in
   * it (see unlink()): -Infinity for a tab that never left, and now for one
   * the worker has yet to hear came back, as when chrome.tabs said so first.
   */
  linkFrom(tabId) {
    return Math.min(this.tabs.get(tabId)?.linkFrom ?? -Infinity, this.now());
  }

  /** A frame other than the top one committed a document: keep its URL, for the agent's actions in it. */
  noteFrame(source, frame) {
    if (!frame?.id || (!source.sessionId && !frame.parentId)) return;
    // A page Chrome prerenders is no frame of the tab until it is shown.
    if (source.sessionId && this.prerenders.has(`${source.tabId}:${source.sessionId}`)) return;
    const frames = this.tab(source.tabId).frames;
    frames.delete(frame.id);
    frames.set(frame.id, withoutHash(frame.url));
    if (frames.size > FRAMES_KEPT) frames.delete(frames.keys().next().value);
  }

  /** A frame went; one swapped to another process goes on under its id. */
  onFrameDetached(source, params) {
    if (params.reason === 'swap' || !params.frameId) return;
    this.tabs.get(source.tabId)?.frames.delete(params.frameId);
  }

  onContentLoaded(source) {
    if (source.sessionId) return;
    const load = this.tabs.get(source.tabId)?.pending.find((item) => item.load);
    if (load) this.release(source.tabId, load);
  }

  /**
   * The tab's top-level frame, asked for with Page.getFrameTree once when it
   * is not known, as for a tab that was open before Start or that a restarted
   * worker took over.
   */
  async mainFrameOf(tabId) {
    const tab = this.tab(tabId);
    if (tab.mainFrame) return tab.mainFrame;
    await this.learnFrames(tabId);
    return tab.mainFrame;
  }

  /**
   * Ask a tab for its frame tree, once at a time, for its top frame and the
   * frames under it with the URLs they show: what a tab open before Start,
   * or taken over after a worker restart, loaded before the debugger saw it.
   * Frames the debugger has reported since are kept as it reported them.
   */
  learnFrames(tabId) {
    const tab = this.tab(tabId);
    const document = tab.document;
    tab.frameTree ??= this.send({ tabId }, 'Page.getFrameTree')
      .then((result) => {
        const tree = result?.frameTree;
        if (!tree?.frame?.id || tab.document !== document) return;
        if (!tab.mainFrame) tab.mainFrame = tree.frame.id;
        const walk = (node, depth) => {
          for (const child of Array.isArray(node?.childFrames) ? node.childFrames : []) {
            const frame = child?.frame;
            if (frame?.id && !tab.frames.has(frame.id) && tab.frames.size < FRAMES_KEPT) tab.frames.set(frame.id, withoutHash(frame.url));
            if (depth < 16) walk(child, depth + 1);
          }
        };
        walk(tree, 0);
      })
      .catch(() => {})
      .finally(() => {
        tab.frameTree = null;
      });
    return tab.frameTree;
  }

  /** A route change of a single-page app: pushState, replaceState, a fragment. */
  async onWithinDocument(source, params) {
    if (source.sessionId || !params.frameId) return;
    const tabId = source.tabId;
    const now = this.now();
    const tab = this.tab(tabId);
    const document = tab.document;
    if ((await this.mainFrameOf(tabId)) !== params.frameId) return;
    const raw = params.url ?? '';
    // Not `url`, which chrome.tabs.onUpdated may have moved on already.
    const was = tab.route;
    tab.url = raw;
    tab.route = raw;
    if (!this.recordable(raw)) {
      // A view the exclude filter leaves out: what still waits for its title
      // is recorded without one, since the title the tab shows now is that
      // view's, and nothing typed before is linked to its requests, only
      // to those the views before it sent.
      if (tab.document === document) for (const item of [...tab.pending]) this.release(tabId, item, { title: false });
      this.unlink(tabId, now);
      return;
    }
    // From a view not recorded, as a single-page app that loads at a sign-in
    // view the exclude filter leaves out moves on from it: the agent its
    // document loaded, which was not armed there, may be now.
    if (!this.recordable(was)) this.onEnter(tabId);
    this.back(tab, now);
    // The document is the same, so a navigation still waiting for its title
    // reads it at this URL now.
    if (tab.document === document) for (const item of tab.pending) item.url = raw;
    // Its top frame's agent takes the outline of the new view.
    if (tab.document === document) this.onRoute(tabId);
    const fields = {
      kind: 'navigate',
      t: now,
      tab: tabId,
      frame: params.frameId,
      top: true,
      url: raw,
      page: this.page(tabId),
      how: 'same-document',
      type: params.navigationType,
    };
    // Replaced by another document while the frame was asked for: no title is its own.
    if (tab.document !== document) return this.release(tabId, { fields, url: raw }, { title: false });
    this.hold(tabId, { fields, url: raw }, this.waits.sameDocument);
  }

  // --- prerendering ---------------------------------------------------------------
  //
  // A page Chrome prerenders for speculation rules is a target of its own,
  // attached with the subtype prerender. It is no navigation until it is
  // shown: then Chrome drops the subtype, and the page becomes the tab's.
  // Chrome does not prerender in a tab being recorded (docs/extension.md,
  // Limitations), so this follows the protocol as documented, unverified.

  onAttachedToTarget(source, params) {
    const info = params.targetInfo;
    if (!params.sessionId) return;
    // An out-of-process frame: its target id is its frame id, for the agent's actions in it.
    if (info?.type === 'iframe' && info.targetId) {
      const tab = this.tab(source.tabId);
      tab.sessions ??= new Map();
      tab.sessions.set(params.sessionId, info.targetId);
      if (info.url) this.noteFrame(source, { id: info.targetId, parentId: 'target', url: info.url });
      return;
    }
    if (info?.type !== 'page' || info.subtype !== 'prerender') return;
    this.prerenders.set(`${source.tabId}:${params.sessionId}`, { targetId: info.targetId, url: info.url, req: null });
  }

  /**
   * A document request: of a frame other than the top one, the URL that
   * frame is loading, for the agent's actions in it (an out-of-process
   * frame's starts on its parent's session, before the frame's own session
   * can report it); of a page being prerendered, the request its navigate
   * names when it is shown.
   */
  onDocumentRequest(source, params) {
    if (params.type === 'Document' && params.frameId && !(source.sessionId && this.prerenders.has(`${source.tabId}:${source.sessionId}`))) {
      const tab = this.tabs.get(source.tabId);
      if (tab && tab.mainFrame && params.frameId !== tab.mainFrame && typeof params.request?.url === 'string') {
        this.noteFrame(source, { id: params.frameId, parentId: 'request', url: params.request.url });
      }
    }
    this.onPrerenderRequest(source, params);
  }

  /** The prerendering page's document request, which its navigate names when it is shown. */
  onPrerenderRequest(source, params) {
    if (!source.sessionId) return;
    const prerender = this.prerenders.get(`${source.tabId}:${source.sessionId}`);
    if (prerender && params.type === 'Document' && params.frameId === prerender.targetId) prerender.req = params.requestId;
  }

  onTargetInfoChanged(source, params) {
    const info = params.targetInfo;
    if (!info?.targetId) return;
    const frames = this.tabs.get(source.tabId)?.frames;
    if (info.type === 'iframe' && info.url && frames?.has(info.targetId)) this.noteFrame(source, { id: info.targetId, parentId: 'target', url: info.url });
    for (const [key, prerender] of this.prerenders) {
      if (prerender.targetId !== info.targetId || !key.startsWith(`${source.tabId}:`)) continue;
      if (info.url) prerender.url = info.url;
      if (info.subtype === 'prerender') continue;
      this.prerenders.delete(key);
      this.activated(source.tabId, prerender);
    }
  }

  onDetachedFromTarget(source, params) {
    if (!params.sessionId) return;
    this.prerenders.delete(`${source.tabId}:${params.sessionId}`);
    const tab = this.tabs.get(source.tabId);
    const frame = tab?.sessions?.get(params.sessionId);
    if (frame) {
      tab.sessions.delete(params.sessionId);
      tab.frames.delete(frame);
    }
  }

  activated(tabId, prerender) {
    const now = this.now();
    const tab = this.tab(tabId);
    this.supersede(tabId);
    tab.mainFrame = prerender.targetId;
    tab.url = prerender.url;
    tab.route = prerender.url;
    if (!this.recordable(prerender.url)) {
      this.left(tabId);
      return;
    }
    this.back(tab, now);
    const fields = {
      kind: 'navigate',
      t: now,
      tab: tabId,
      frame: prerender.targetId,
      top: true,
      url: prerender.url,
      page: this.page(tabId),
      how: 'prerender',
      req: prerender.req ?? undefined,
    };
    this.release(tabId, { fields, url: prerender.url });
  }

  // --- dialogs ----------------------------------------------------------------------
  //
  // alert(), confirm(), prompt() and the prompt to leave a page. The
  // extension never answers one (Page.handleJavaScriptDialog): the person, or
  // Chrome, does, and the dialog is recorded when it closes, or at Stop
  // while it is still open.

  onDialogOpening(source, params) {
    this.dialogs.set(`${source.tabId}:${source.sessionId ?? ''}`, {
      tabId: source.tabId,
      type: params.type,
      message: params.message,
      url: params.url,
      frameId: params.frameId,
      // A prompt's answer cannot be sent before: what value links compare it
      // from, whenever the worker hears of the close.
      opened: this.now(),
    });
  }

  onDialogClosed(source, params) {
    const key = `${source.tabId}:${source.sessionId ?? ''}`;
    const open = this.dialogs.get(key);
    this.dialogs.delete(key);
    if (open) this.emitDialog(open, params);
  }

  emitDialog(open, closed) {
    if (open.url && (this.onServer(open.url) || this.excluded(open.url))) return;
    // A dialog of a page the capture does not record, whatever its frame:
    // on another site than the page sites, or, with every site too, the
    // netcapture server or a view the exclude filter leaves out, which
    // value links keep nothing of.
    if (!this.recordable(this.tabs.get(open.tabId)?.url || open.url)) return;
    const message = clip(open.message, MESSAGE_MAX_CHARS);
    const answered = open.type === 'prompt' && closed?.result === true ? this.answer(message, closed.userInput) : {};
    const main = this.tabs.get(open.tabId)?.mainFrame;
    const event = this.emit({
      kind: 'dialog',
      t: this.now(),
      tab: open.tabId,
      frame: open.frameId,
      top: Boolean(open.frameId && main && open.frameId === main),
      url: this.url(open.url),
      page: this.page(open.tabId),
      dialog: open.type,
      message: message || undefined,
      result: closed?.result === true,
      ...answered,
      open: !closed,
    });
    // A prompt's answer is a value entered on the page, as a field's is,
    // from when the dialog opened: a page sends it as prompt() returns,
    // which may be before this worker hears of the close.
    if (event && 'value' in answered) {
      this.linkCommit({ tab: open.tabId, e: event.id, t: event.t, editAt: open.opened, values: [{ value: closed.userInput, match: 'exact' }], masked: answered.value?.masked });
    }
  }

  /**
   * A prompt's answer: masked when the prompt asks for a credential, as a
   * field of that name is masked, or when it is a card number; otherwise
   * kept, up to VALUE_MAX_CHARS.
   */
  answer(message, input) {
    if (typeof input !== 'string') return {};
    if (this.mask) {
      const reason = this.mask.keyReason(message ?? '') ?? (this.mask.isCardNumber(input.trim()) ? 'card' : null);
      if (reason) return { value: { masked: reason } };
    }
    return input.length > VALUE_MAX_CHARS ? { value: clip(input, VALUE_MAX_CHARS), truncated: true } : { value: input };
  }

  // --- tabs -----------------------------------------------------------------------------
  //
  // Opened, activated and closed, for the tabs a capture records and the tabs
  // they open, which it may not record (with Tabs set to the active tab), and
  // not for the tabs those open in turn. Which tabs are recorded is
  // background.js's to say.

  /**
   * A tab the capture records, showing `url` when it was attached, as
   * chrome.tabs gave it. Its tab events, and its dialogs, are recorded by the
   * URL its page shows, so a tab whose page the debugger has not reported,
   * as one a restarted worker took over, takes that one until it navigates.
   * A URL the recorder already holds, which the debugger reported since, is
   * the newer, and is kept.
   */
  track(tabId, url = null) {
    this.recorded.add(tabId);
    this.known.add(tabId);
    if (typeof url === 'string' && url) this.tab(tabId).url ||= url;
  }

  /**
   * A tab opened: reported when the capture records it, or when a tab it
   * records opened it. A tab reported only for its opener is not recorded,
   * so the tabs it opens, which may show anything, are not reported. Its
   * URL is masked once the page agents have handed over the values they
   * sent before: a page can open a tab at a URL that carries one, which
   * Chrome reports on a channel of its own, as the debugger does a
   * navigation (see release()).
   */
  async tabOpened(tab, { recorded = false } = {}) {
    if (tab?.id == null || (!recorded && !this.recorded.has(tab.openerTabId))) return;
    const t = this.now();
    const opener = this.recorded.has(tab.openerTabId) ? this.tabs.get(tab.openerTabId)?.url : undefined;
    this.known.add(tab.id);
    if (recorded) this.recorded.add(tab.id);
    const raw = tab.pendingUrl || tab.url || '';
    if (raw) this.tab(tab.id).url = raw;
    // With sites chosen: opened from a page on them, or for one.
    if (!this.allSites && !this.recordable(opener) && !this.recordable(raw)) return;
    await this.watch(
      (async () => {
        if (this.tabUrl(raw)) await this.agentsSynced();
        this.emit({ kind: 'tab', t, tab: tab.id, url: this.tabUrl(raw), what: 'opened', opener: tab.openerTabId, recorded });
      })(),
    );
  }

  /**
   * A known tab shows another URL (chrome.tabs.onUpdated): what its closing
   * and its activation then name, also for a tab opened by window.open(),
   * which Chrome creates with no URL and whose first navigation can come
   * before it is attached.
   */
  tabUpdated(tabId, url) {
    if (this.known.has(tabId) && typeof url === 'string' && url) this.tab(tabId).url = url;
  }

  async tabActivated(tabId) {
    if (!this.known.has(tabId)) return;
    const t = this.now();
    const info = await this.readTab(tabId);
    const tab = this.tab(tabId);
    if (info?.url) tab.url = info.url;
    if (!this.tabRecorded(tab.url)) return;
    this.emit({ kind: 'tab', t, tab: tabId, url: this.tabUrl(tab.url), page: this.page(tabId), what: 'activated' });
  }

  async tabClosed(tabId) {
    if (!this.known.has(tabId)) return;
    const t = this.now();
    const tab = this.tab(tabId);
    this.supersede(tabId);
    if (this.tabRecorded(tab.url)) this.emit({ kind: 'tab', t, tab: tabId, url: this.tabUrl(tab.url), page: this.page(tabId), what: 'closed' });
    this.untrack(tabId);
  }

  /**
   * A tab the capture no longer records: closed, or let go while it stays
   * open, because the person turned down its debugging banner or it went to
   * the netcapture server. Nothing more is recorded of it, its activation
   * and its closing included, until it is recorded again (track()). A
   * navigation still waiting for its title is recorded without it. Value
   * links compare what was committed in it only with what it sent before,
   * still to be handed over, and keep nothing of what it sends after.
   */
  untrack(tabId) {
    if (this.tabs.has(tabId)) this.supersede(tabId);
    this.links?.forget(tabId, this.now(), { gone: true });
    this.recorded.delete(tabId);
    this.known.delete(tabId);
    this.tabs.delete(tabId);
    const ofTab = (key) => key.startsWith(`${tabId}:`);
    for (const map of [this.dialogs, this.requested, this.started, this.prerenders, this.lastOutlines, this.skippedAt, this.actionIds]) {
      for (const key of [...map.keys()]) if (ofTab(key)) map.delete(key);
    }
  }

  /** A tab open when recording started: its page, as navigate how existing. */
  async existing(tabId) {
    const t = this.now();
    const info = await this.readTab(tabId);
    if (!info?.url) return;
    this.tab(tabId).url = info.url;
    if (!this.recordable(info.url)) return;
    this.emit({
      kind: 'navigate',
      t,
      tab: tabId,
      top: true,
      url: this.url(info.url),
      page: this.page(tabId),
      how: 'existing',
      title: this.cleanTitle(info),
    });
  }

  // --- the page agent ------------------------------------------------------------------------
  //
  // page/agent.js runs in every frame, in the extension's isolated world, and
  // does nothing until the worker arms it. background.js asks agentMayArm()
  // whether it may, after checking that the tab is one the capture records,
  // and hands what an armed agent reports to agentAction(), one item at a
  // time, with the frame it came from: { tabId, frameId, url, origin,
  // parent }, frameId being Chrome's (0 for the top frame), url and origin
  // the frame's as Chrome gave them, parent its parent's origin as the
  // agent read it.
  //
  // Nothing an agent sends is taken as it is: each kind's fields are read
  // one by one, checked and clipped, and a descriptor keeps only the members
  // a descriptor has.

  /**
   * Whether an agent may arm in a frame whose tab shows `topUrl`: a page
   * stream that needs it is on, the tab's page is one this capture records
   * (on the page sites, not excluded, not the netcapture server), and the
   * frame is neither excluded nor the server's, by its URL or its origin.
   * A frame whose URL is not one of the web (about:blank, about:srcdoc,
   * data:, blob:) shows what the frame that made it wrote: it is excluded
   * when its origin is, as `<origin>/`, and an opaque one ("null") when its
   * parent's origin is (`parentOrigin`, from the agent's
   * location.ancestorOrigins).
   */
  agentMayArm({ topUrl, frameUrl, frameOrigin, parentOrigin } = {}) {
    if (!this.agents || this.closed || !this.recordable(topUrl)) return false;
    return this.frameMayArm({ frameUrl, frameOrigin, parentOrigin });
  }

  /** Whether an agent may arm in a frame at `frameUrl`, of `frameOrigin`, whatever the page it is in: see agentMayArm(). */
  frameMayArm({ frameUrl, frameOrigin, parentOrigin } = {}) {
    if (typeof frameUrl === 'string' && frameUrl && (this.onServer(frameUrl) || this.excluded(frameUrl))) return false;
    if (typeof frameOrigin === 'string' && frameOrigin && this.onServer(frameOrigin)) return false;
    if (typeof frameUrl === 'string' && LOCAL_SCHEME.test(frameUrl)) {
      for (const origin of [frameOrigin, parentOrigin]) {
        if (typeof origin !== 'string' || !origin || origin === 'null') continue;
        if (this.onServer(origin) || this.excluded(`${origin}/`)) return false;
      }
    }
    return true;
  }

  /**
   * The debugger's id of the frame an agent's action came from: the tab's top
   * frame, or the one frame of the tab that shows the frame's URL. Undefined
   * when several or none do: the action is then the tab's.
   */
  frameOf(source) {
    const tab = this.tabs.get(source.tabId);
    if (!tab) return undefined;
    if (source.frameId === 0) return tab.mainFrame ?? undefined;
    const url = withoutHash(source.url);
    let found;
    for (const [id, shown] of tab.frames) {
      if (shown !== url) continue;
      if (found) return undefined;
      found = id;
    }
    return found;
  }

  /** Take one action of a tab's agents from its bucket; false when there is none left, and the action is not recorded. */
  take(tabId, kind) {
    const now = this.now();
    const { rate, burst } = this.limits;
    const bucket = this.buckets.get(tabId) ?? { tokens: burst, at: now };
    bucket.tokens = Math.min(burst, bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * rate);
    bucket.at = now;
    this.buckets.set(tabId, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return true;
    }
    let limited = this.limited.get(tabId);
    if (!limited) {
      limited = { since: now, dropped: 0, kinds: new Set(), timer: setTimeout(() => this.limitGap(tabId), this.limits.gapMs) };
      this.limited.set(tabId, limited);
    }
    limited.dropped += 1;
    limited.kinds.add(kind);
    return false;
  }

  /** The gap of the actions a tab's bucket let through no more. */
  limitGap(tabId) {
    const limited = this.limited.get(tabId);
    if (!limited) return;
    clearTimeout(limited.timer);
    this.limited.delete(tabId);
    this.gap({ reason: 'rate-limit', since: limited.since, dropped: limited.dropped, kinds: [...limited.kinds], tab: tabId });
  }

  /**
   * Record what an armed agent reported: a click, a submit, a key or a
   * scroll (see AGENT_KINDS), or the gap of what it could not keep. Not
   * recorded from a tab the capture does not record, a page that is no
   * longer on the sites or is excluded, as after a route change, or a frame
   * of the server or an excluded one, by the URL its document had when the
   * action happened (`item.url`, else the frame's). Returns the event, or
   * null.
   */
  agentAction(source, item) {
    if (this.closed || !this.actions || !source || !isObject(item) || !this.recorded.has(source.tabId)) return null;
    const tab = this.tabs.get(source.tabId);
    const top = source.frameId === 0;
    // Where the action happened, as the agent read it then: a route can have
    // moved on since, as across a worker restart, or since the frame's port
    // opened, whose URL Chrome gave once.
    const at = agentUrl(item.url) ?? (top ? tab?.url || source.url : source.url);
    const pageUrl = tab?.url || (top ? at : source.topUrl);
    if (!this.agentMayArm({ topUrl: pageUrl, frameUrl: at, frameOrigin: source.origin, parentOrigin: source.parent })) return null;
    if (item.kind === 'gap') return this.agentGap(source.tabId, item);
    const kind = Object.hasOwn(AGENT_KINDS, item.kind) ? AGENT_KINDS[item.kind] : null;
    if (!kind) return null;
    // URLs are masked again as the capture masks them, the live-value rule included.
    const maskUrl = (url) => this.maskUrl(url);
    const target = kind.target === null ? null : isObject(item.target) ? descriptor(item.target, maskUrl) : undefined;
    if (target === undefined) return null;
    // What is typed or picked in an element never described is not recorded at all.
    if (target?.ignored && (item.kind === 'input' || item.kind === 'file')) return null;
    let fields = kind.read(item, maskUrl);
    if (!fields) return null;
    if (item.kind === 'input') fields = this.checkValue(fields, target);
    // The first input of an edit, which a request must start after to carry what it typed.
    if (item.kind === 'input' && fields.state === 'start') this.editBegan(source.tabId, item.f, this.agentTime(item.at));
    if (!this.take(source.tabId, item.kind)) return null;
    const detail = kind.detail ? kind.detail(target, item, fields) : { target };
    if (item.kind === 'submit' && isObject(item.submitter)) detail.submitter = descriptor(item.submitter, maskUrl);
    // What the row says of the target: nothing of one the page sites' ignore list keeps out.
    const shown = !target || target.ignored ? {} : Object.fromEntries(kind.target.map((key) => [key, target[key]]));
    const event = this.emit({
      kind: item.kind,
      t: this.agentTime(item.at),
      tab: source.tabId,
      frame: this.frameOf(source),
      top,
      url: this.url(at),
      page: this.page(source.tabId),
      ...fields,
      ...shown,
      detail,
    });
    if (event) {
      this.linkAction(event, item);
      // What the agent calls the action, for an outline it takes after it to name it (see agentOutline()).
      if (typeof item.a === 'string' && FIELD_ID.test(item.a)) {
        const key = `${source.tabId}:${item.a}`;
        this.actionIds.set(key, event.id);
        if (this.actionIds.size > OUTLINE_LIMITS.refs * 8) this.actionIds.delete(this.actionIds.keys().next().value);
      }
    }
    return event;
  }

  /**
   * A commit's value, checked again with Mask credentials on, as the network
   * is masked: one that holds a card number, whole or, as a value of at most
   * VALUE_MAX_CHARS is, written in groups in its text (as the agent's card
   * rule reads a typed value), unless the field's name or id says it holds
   * an identifier, or a value typed into a field whose value is a
   * credential (secrets()), is masked here too, whatever the field the agent
   * read it from. What goes with a value that is masked is left out.
   */
  checkValue(fields, target) {
    if (!this.mask || typeof fields.value !== 'string') return fields;
    const value = fields.value.trim();
    const cards = !target?.ignored && this.mask.cardsAllowed(target?.field ?? '', '') && this.mask.cardsAllowed(target?.id ?? '', '');
    const reason = cards && this.mask.cardIn(value) ? 'card' : (this.secretValues().get(value) ?? null);
    if (!reason) return fields;
    return { ...fields, value: { masked: reason }, truncated: undefined, selected: undefined, optionValue: undefined };
  }

  // --- live values ---------------------------------------------------------------------------
  //
  // While a person edits a field, its agent reports its value: at each input
  // for a field whose value is a credential, at most every 250 milliseconds
  // for another, and before each action, and what a paste or text dropped
  // into a credential field brings, as `{ f, v, r, c, at }`: the field's id
  // in its document, its value, why it is a credential when it is one, and
  // whether the value was just committed. They are kept here only, never in
  // an event, never queued, and lost with the worker. The capture masks the
  // network with those of credential fields (secrets()); the latest value
  // of each, for LIVE.latestMs, and the last one committed, for
  // LIVE.committedMs, never the values a field held on the way.

  /**
   * Keep the live values an armed agent reported, from a tab the capture
   * records and a frame it was armed in, whatever view the tab shows now: a
   * live value only adds masking, and a page can send it and then move on
   * within its document to a view the exclude filter leaves out, whose
   * report can come before the value, as can what the page sends.
   */
  agentLive(source, items) {
    if (this.closed || !this.agents || !source || !Array.isArray(items) || !this.recorded.has(source.tabId)) return;
    if (!this.frameMayArm({ frameUrl: source.url, frameOrigin: source.origin, parentOrigin: source.parent })) return;
    const now = this.now();
    // Value links hear of an edit only on a view the capture records, as
    // its commit is: a value from another view only masks, and value links
    // forgot the tab when it moved there (see left() and onWithinDocument()).
    const pageUrl = this.tabs.get(source.tabId)?.url || (source.frameId === 0 ? source.url : source.topUrl);
    const links = this.recordable(pageUrl) ? this.links : null;
    for (const item of items) {
      if (!isObject(item) || typeof item.f !== 'string' || !FIELD_ID.test(item.f)) continue;
      if (typeof item.v !== 'string' || item.v.length > LIVE.valueChars) continue;
      const key = `${source.tabId}:${item.f}`;
      const field = this.fields.get(key) ?? { reason: null, latest: null, latestAt: 0, recent: [], committed: null, committedAt: 0, edit: null };
      // A field that once held a credential stays one, as a card number typed in full and edited after.
      if (typeof item.r === 'string' && REASON.test(item.r)) field.reason = item.r;
      field.latest = item.v;
      field.latestAt = now;
      field.recent = field.recent.filter((r) => r.value !== item.v && now - r.at <= LIVE.latestMs).slice(-19);
      field.recent.push({ value: item.v, at: now });
      if (item.c === true) {
        field.committed = item.v;
        field.committedAt = now;
      }
      // The edit under way: from its first input, until a commit ends it. A
      // value committed by a choice is an edit of its own, begun then.
      if (!field.edit || (field.edit.done && item.c !== true)) field.edit = { at: Math.min(this.agentTime(item.at), now), done: false };
      if (item.c === true) field.edit.done = true;
      // What the tab's requests send is kept for this edit's commit.
      else links?.edited(source.tabId, key, Math.max(field.edit.at, this.linkFrom(source.tabId)));
      this.fields.delete(key);
      this.fields.set(key, field);
      if (field.reason) this.fieldsVersion += 1;
    }
    while (this.fields.size > LIVE.fields) this.fields.delete(this.fields.keys().next().value);
  }

  /** A field's live-value record, made when there is none yet. */
  liveField(key) {
    let field = this.fields.get(key);
    if (!field) {
      field = { reason: null, latest: null, latestAt: 0, recent: [], committed: null, committedAt: 0, edit: null };
      this.fields.set(key, field);
      while (this.fields.size > LIVE.fields) this.fields.delete(this.fields.keys().next().value);
    }
    return field;
  }

  /**
   * An edit's first input, as the agent reported it, field `f` at `at`: an
   * edit begins then, unless its live values began it earlier. It reaches
   * the worker after them, batched, and after the commit of a value typed
   * at once, which may have ended the edit it began.
   */
  editBegan(tabId, f, at) {
    if (typeof f !== 'string' || !FIELD_ID.test(f)) return;
    const key = `${tabId}:${f}`;
    const field = this.liveField(key);
    if (!field.edit || field.edit.done) field.edit = { at, done: false };
    else field.edit.at = Math.min(field.edit.at, at);
    this.links?.editBegan(tabId, key, Math.max(field.edit.at, this.linkFrom(tabId)));
  }

  // --- value links ----------------------------------------------------------------------------
  //
  // What a person committed, handed to value links (links.js), which compare
  // it with what the tab's requests send: an input's value, whole, from its
  // live value when it has one (a credential's included, which its event
  // masks), a choice's options, a checkbox's state, the files picked or
  // dropped, a prompt's answer. Nothing here is kept beyond what links.js
  // keeps in memory.

  /**
   * Hand a commit to value links, when there are: of what was typed, and
   * from when, only what came since the tab's page last came back to where
   * page activity is recorded (see unlink()).
   */
  linkCommit(commit) {
    if (!this.links) return;
    const from = this.linkFrom(commit.tab);
    if (from > -Infinity) {
      commit = { ...commit, editAt: Math.max(commit.editAt ?? commit.t, from), typed: commit.typed?.filter((v) => v.at >= from) };
    }
    try {
      this.links.commit(commit);
    } catch (err) {
      console.warn('[har] links', String(err));
    }
  }

  /** What an input commit or a file event an agent reported gives value links to compare. */
  linkAction(event, item) {
    if (!this.links) return;
    if (event.kind === 'file') {
      const files = event.detail?.files ?? event.files ?? [];
      this.linkCommit({ tab: event.tab, e: event.id, t: event.t, values: files.map((file) => ({ value: file.name, match: 'exact' })) });
      return;
    }
    if (event.kind !== 'input' || event.state !== 'commit') return;
    const now = this.now();
    const key = typeof item.f === 'string' && FIELD_ID.test(item.f) ? `${event.tab}:${item.f}` : null;
    const field = key ? this.fields.get(key) : null;
    const masked = isObject(event.value) ? event.value.masked : undefined;
    /** A live value committed with this commit: the agent sends it just before. */
    const committedLive = (f) => (f && f.committed != null && now - f.committedAt <= COMMIT_LIVE_MS ? f.committed : null);
    const option = event.via === 'option';
    const shown = masked || event.truncated ? null : event.value;
    // The value whole, and a credential's in clear, from its live value; else
    // as the event has it. An option's is its name, which the event has: its
    // chooser's live value is what was typed into it before, unless the
    // option is masked, when the agent sends its name live with it.
    const value = option && !masked ? shown : (committedLive(field) ?? shown);
    const values = [];
    const choice = option || event.detail?.target?.tag === 'select';
    // A checkbox's or a radio's value is what its form sends while it is
    // checked, and nothing while it is not: one unchecked is compared by its
    // state alone.
    const unchecked = typeof item.checked === 'boolean' && !item.checked;
    if (typeof value === 'string' && !unchecked) values.push({ value, match: choice ? 'option' : 'exact' });
    if (option) {
      const optionValue = masked ? committedLive(typeof item.fv === 'string' && FIELD_ID.test(item.fv) ? this.fields.get(`${event.tab}:${item.fv}`) : null) : event.optionValue;
      if (typeof optionValue === 'string') values.push({ value: optionValue, match: 'option' });
    }
    for (const name of [...(event.detail?.selected ?? event.selected ?? [])]) values.push({ value: name, match: 'option' });
    const edit = field?.edit;
    if (field) field.edit = null;
    const editAt = edit && edit.at <= event.t ? edit.at : event.t;
    // What the field held while it was typed into; an option chosen is no typing.
    const typed = option ? [] : (field?.recent ?? []).filter((r) => r.at >= editAt - 20).map((r) => ({ value: r.value, at: r.at }));
    this.linkCommit({
      tab: event.tab,
      e: event.id,
      t: event.t,
      editAt,
      field: key,
      values,
      bool: typeof item.checked === 'boolean' ? item.checked : undefined,
      typed,
      masked,
    });
  }

  /**
   * The values the capture masks the network with, as mask.js's
   * liveValues() takes them: [{ value, reason }], of fields whose value is a
   * credential, at least LIVE.minChars long. The same list until it changes.
   * Null with Mask credentials off.
   */
  secrets() {
    if (!this.mask) return null;
    const now = this.now();
    const cache = this.secretsCache;
    // A value expires within a second of its time, which is soon enough.
    if (cache.list && cache.version === this.fieldsVersion && now - cache.at < 1000) return cache.list;
    const list = [];
    const values = new Map();
    const add = (value, reason) => {
      if (typeof value !== 'string' || value.length < LIVE.minChars || values.has(value)) return;
      values.set(value, reason);
      list.push({ value, reason });
    };
    for (const field of this.fields.values()) {
      if (!field.reason) continue;
      if (now - field.latestAt <= LIVE.latestMs) add(field.latest, field.reason);
      if (now - field.committedAt <= LIVE.committedMs) add(field.committed, field.reason);
    }
    const same = cache.list && cache.list.length === list.length && cache.list.every((s, i) => s.value === list[i].value && s.reason === list[i].reason);
    this.secretsCache = { version: this.fieldsVersion, at: now, list: same ? cache.list : list, values: same ? cache.values : values };
    return this.secretsCache.list;
  }

  /**
   * Every value a credential field held in the last minute, as typed: those
   * secrets() gives, and the states before them. What a page stores as a
   * field changes can be read between two inputs, a state the field has
   * left by the time it is masked; the storage it is read from is masked by
   * all of them (see activity.js). Null with Mask credentials off.
   */
  typedSecrets() {
    if (!this.mask) return null;
    const now = this.now();
    const cache = this.typedCache;
    if (cache && cache.version === this.fieldsVersion && now - cache.at < 1000) return cache.list;
    const list = [...(this.secrets() ?? [])];
    const seen = new Set(list.map((s) => s.value));
    for (const field of this.fields.values()) {
      if (!field.reason) continue;
      for (const state of field.recent) {
        if (now - state.at > LIVE.latestMs || state.value.length < LIVE.minChars || seen.has(state.value)) continue;
        seen.add(state.value);
        list.push({ value: state.value, reason: field.reason });
      }
    }
    this.typedCache = { version: this.fieldsVersion, at: now, list };
    return list;
  }

  /**
   * secrets() as a map from each value, as typed and as sent, trimmed too,
   * to its reason: a value cut inside an emoji holds a lone surrogate, which
   * a document, a message and a request write as U+FFFD.
   */
  secretValues() {
    this.secrets();
    const values = this.secretsCache.values ?? new Map();
    if (!this.secretsCache.trimmed || this.secretsCache.trimmed.from !== values) {
      const trimmed = new Map();
      for (const [value, reason] of values) {
        const sent = value.toWellFormed();
        trimmed.set(value, reason);
        for (const form of [value.trim(), sent, sent.trim()]) if (form) trimmed.set(form, reason);
      }
      this.secretsCache.trimmed = { from: values, map: trimmed };
    }
    return this.secretsCache.trimmed.map;
  }

  /**
   * When an agent's action happened: the time it measured from the event,
   * on this clock, unless that is no time or is far from now, when the time
   * it arrived.
   */
  agentTime(at) {
    const now = this.now();
    return typeof at === 'number' && Number.isFinite(at) && at > now - 10 * 60_000 && at < now + 5000 ? at : now;
  }

  /** What an agent could not keep while it could not reach the worker: a queue-full gap. */
  agentGap(tabId, item) {
    if (item.reason !== 'queue-full') return null;
    const kinds = Array.isArray(item.kinds) ? item.kinds.filter((k) => typeof k === 'string' && /^[a-z]{1,20}$/.test(k)).slice(0, 10) : [];
    return this.gap({
      reason: 'queue-full',
      since: typeof item.since === 'number' && Number.isFinite(item.since) ? item.since : null,
      dropped: Number.isSafeInteger(item.dropped) && item.dropped > 0 ? item.dropped : null,
      kinds: kinds.length ? kinds : null,
      tab: tabId,
    });
  }

  // --- outlines ---------------------------------------------------------------------------
  //
  // With Outlines on, an armed agent takes an outline of its frame
  // (page/outline.js) once the page has settled after a trigger, and sends
  // it as { at, url, reason, of, title, viewport, nodes, total, truncated }:
  // `reason` the trigger, `of` the agent's own name for the action it
  // followed, if one did; for a trigger whose outline it took with a later
  // one's, as { at, url, reason, of, skipped: 'rate' }. Each is read here as an action is, member by
  // member, its strings masked again with the values typed into credential
  // fields (the live-value rule), and recorded as an `outline` event: its
  // nodes in its detail, `of` the event it followed, or as `{same}` when it
  // is the same as its frame's outline before.

  /**
   * Record an outline an armed agent sent, from a tab and frame it may arm
   * in, as agentAction() checks an action. A load's and a route's outline
   * waits for its navigation, which it names, to be recorded first.
   * Resolves to the event, or null.
   */
  agentOutline(source, item) {
    if (this.closed || !this.outlines || !source || !isObject(item) || !this.recorded.has(source.tabId)) return Promise.resolve(null);
    const tab = this.tabs.get(source.tabId);
    const top = source.frameId === 0;
    const at = agentUrl(item.url) ?? (top ? tab?.url || source.url : source.url);
    const pageUrl = tab?.url || (top ? at : source.topUrl);
    if (!this.agentMayArm({ topUrl: pageUrl, frameUrl: at, frameOrigin: source.origin, parentOrigin: source.parent })) return Promise.resolve(null);
    const reason = OUTLINE_REASONS.has(item.reason) ? item.reason : null;
    // One skipped for the rate has no nodes: it says only what it would have followed.
    if (!reason || (item.skipped !== 'rate' && !Array.isArray(item.nodes))) return Promise.resolve(null);
    const t = this.agentTime(item.at);
    let of;
    if ((reason === 'action' || reason === 'input') && typeof item.of === 'string' && FIELD_ID.test(item.of)) of = this.actionIds.get(`${source.tabId}:${item.of}`);
    if (reason === 'manual' && tab?.manual && this.now() - tab.manual.at <= OUTLINE_LIMITS.manualMs) of = tab.manual.of ?? undefined;
    const waits = top && tab && (reason === 'load' || reason === 'route') ? tab.pending.map((p) => p.released).filter(Boolean) : [];
    return this.watch(
      (async () => {
        await Promise.all(waits);
        if (this.closed) return null;
        if (top && (reason === 'load' || reason === 'route')) of = this.tabs.get(source.tabId)?.navigated;
        return this.emitOutline(source, { t, at, top, reason, of, item });
      })(),
    );
  }

  /** The outline event of agentOutline(), once what it names is known. */
  emitOutline(source, { t, at, top, reason, of, item }) {
    const base = {
      kind: 'outline',
      t,
      tab: source.tabId,
      frame: this.frameOf(source),
      top,
      url: this.url(at),
      page: this.page(source.tabId),
      reason,
      of,
    };
    const frameKey = `${source.tabId}:${top ? 0 : source.frameId}`;
    // A trigger whose outline the agent took with a later one's, as one that
    // came while the page settled after it: no detail, and not counted. Past
    // the cap, nothing is said of it.
    if (item.skipped === 'rate') return this.outlineCount >= OUTLINE_LIMITS.perCapture ? null : this.emit({ ...base, skipped: 'rate' });
    // Past the cap: said once a minute for each frame, as nothing more of it is recorded.
    if (this.outlineCount >= OUTLINE_LIMITS.perCapture) {
      const said = this.skippedAt.get(frameKey);
      if (said !== undefined && t - said < OUTLINE_LIMITS.skippedMs) return null;
      this.skippedAt.delete(frameKey);
      this.skippedAt.set(frameKey, t);
      if (this.skippedAt.size > OUTLINE_LIMITS.frames) this.skippedAt.delete(this.skippedAt.keys().next().value);
      return this.emit({ ...base, skipped: 'cap' });
    }
    const live = this.mask ? this.liveText() : null;
    const nodes = [];
    for (const raw of item.nodes.slice(0, OUTLINE_LIMITS.nodes)) {
      const node = outlineNode(raw, (url) => this.maskUrl(url), live, this);
      if (node) nodes.push(node);
    }
    const viewport = {};
    if (isObject(item.viewport)) {
      for (const key of ['w', 'h', 'x', 'y']) {
        const n = whole(item.viewport[key], -1e7, 1e7);
        if (n !== undefined) viewport[key] = n;
      }
      const dpr = item.viewport.dpr;
      if (typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 && dpr <= 16) viewport.dpr = Math.round(dpr * 100) / 100;
    }
    const title = typeof item.title === 'string' && item.title ? clip(live ? maskLive(maskTitle(item.title, this.maskUrl), live) : maskTitle(item.title, this.maskUrl), TITLE_MAX_CHARS) : undefined;
    let truncated = TRUNCATED.has(item.truncated) ? item.truncated : undefined;
    const event = {
      ...base,
      title,
      nodes: nodes.length,
      total: whole(item.total, 0, 1e9),
      truncated,
      detail: { format: 'outline/1', viewport, nodes },
    };
    // Within the size of its kind, as it is recorded, its id first and the
    // mark that it was cut included: the last nodes go first, until it fits.
    const size = () => bytesOf({ id: `${this.boot}.${this.counter + 1}`, ...event });
    if (size() > OUTLINE_MAX_BYTES) {
      cutNodes(event, OUTLINE_MAX_BYTES, size);
      truncated = event.truncated;
    }
    // The same as its frame's outline before: named, rather than sent again.
    const key = JSON.stringify([event.url, title, viewport, nodes]);
    const before = this.lastOutlines.get(frameKey);
    if (before?.key === key) {
      const same = this.emit({ ...event, detail: { same: before.id } });
      if (same) this.outlineCount += 1;
      return same;
    }
    const recorded = this.emit(event);
    if (!recorded) return null;
    this.outlineCount += 1;
    this.lastOutlines.delete(frameKey);
    this.lastOutlines.set(frameKey, { id: recorded.id, key });
    if (this.lastOutlines.size > OUTLINE_LIMITS.frames) this.lastOutlines.delete(this.lastOutlines.keys().next().value);
    // A top frame's outline is what a screenshot follows when snapshots are off.
    if (top) this.onOutline(recorded, item.visible !== false);
    return recorded;
  }

  // --- snapshots --------------------------------------------------------------------------
  //
  // With Snapshots on, a tab's top-frame agent asks for a snapshot once its
  // page has settled after a load, a route change, or an action that
  // changed what it shows (page/agent.js), as { at, url, reason, of,
  // visible }. It is checked here as an outline is, `of` made the event it
  // followed, and handed to the snapshot recorder (snapshots.js), which
  // takes it.

  /**
   * A snapshot an armed top-frame agent asked for. A load's and a route's
   * names its navigation, once that is recorded. Resolves to what the
   * snapshot recorder made of it, or null.
   */
  agentSnapshot(source, item) {
    if (this.closed || !this.snapshots || !source || !isObject(item) || source.frameId !== 0 || !this.recorded.has(source.tabId)) return Promise.resolve(null);
    const tab = this.tabs.get(source.tabId);
    const at = agentUrl(item.url) ?? (tab?.url || source.url);
    const pageUrl = tab?.url || at;
    if (!this.agentMayArm({ topUrl: pageUrl, frameUrl: at, frameOrigin: source.origin, parentOrigin: source.parent })) return Promise.resolve(null);
    const reason = SNAPSHOT_REASONS.has(item.reason) ? item.reason : null;
    if (!reason) return Promise.resolve(null);
    const t = this.agentTime(item.at);
    let of;
    if (reason === 'action' && typeof item.of === 'string' && FIELD_ID.test(item.of)) of = this.actionIds.get(`${source.tabId}:${item.of}`);
    const waits = tab && (reason === 'load' || reason === 'route') ? tab.pending.map((p) => p.released).filter(Boolean) : [];
    return this.watch(
      (async () => {
        await Promise.all(waits);
        if (this.closed) return null;
        if (reason === 'load' || reason === 'route') of = this.tabs.get(source.tabId)?.navigated;
        return this.onSnapshot(source.tabId, { reason, of, at: t, visible: item.visible !== false });
      })(),
    );
  }

  /**
   * The values typed into credential fields (secrets()), for an outline's
   * strings: { exact, within }, `exact` secretValues(), looked for as the
   * whole of a string, `within` those of at least LIVE_TEXT_CHARS
   * characters, the longest first, looked for inside text. Null when there
   * are none.
   */
  liveText() {
    const values = this.secretValues();
    if (!values.size) return null;
    const within = [...values].filter(([value]) => value.length >= LIVE_TEXT_CHARS).sort((a, b) => b[0].length - a[0].length);
    return { exact: values, within };
  }

  /**
   * Snapshot now, from the popup, over tab `tabId`: a mark, with Actions
   * on, which the outlines its agents take now name. Resolves to the tab
   * whose agents are to take them, or null, with nothing marked, when the
   * capture does not record it, or its page is not on the page sites: no
   * outline would name the mark.
   */
  async snapshotNow({ tabId = null, text = '' } = {}) {
    if (tabId == null || !this.recorded.has(tabId)) return null;
    if (!this.recordable(this.tabs.get(tabId)?.url)) return null;
    const mark = await this.mark({ tabId, text });
    const tab = this.tabs.get(tabId);
    if (!tab || !this.recordable(tab.url)) return null;
    tab.manual = { of: mark?.tab === tabId ? mark.id : null, at: this.now() };
    return tabId;
  }

  // --- the recording ----------------------------------------------------------------------

  /** Recording started, or resumed: the boot, the versions, and the policy it records with. */
  session({ t = this.now(), resumed = false, extension = null, chrome = null, policy = null } = {}) {
    return this.emit({ kind: 'session', t, boot: this.boot, resumed, extension, chrome, detail: policy ? { policy } : undefined });
  }

  /** Something was not recorded: why, since when, what, and in which tab. */
  gap({ t = this.now(), reason, since = null, kinds = null, dropped = null, tab = null } = {}) {
    return this.emit({ kind: 'gap', t, tab, reason, since, kinds, dropped });
  }

  /**
   * The popup's Mark, in the tab it was clicked over: with that tab, its URL
   * and its page when the capture records the tab, and otherwise only the
   * moment and the note.
   */
  async mark({ tabId = null, text = '' } = {}) {
    const t = this.now();
    let tab = tabId != null && this.recorded.has(tabId) ? tabId : null;
    const info = tab != null ? await this.readTab(tab) : null;
    // Over a page of another site than the page sites: only the moment and the note.
    if (tab != null && !this.allSites && !this.recordable(info?.url ?? this.tabs.get(tab)?.url)) tab = null;
    return this.emit({
      kind: 'mark',
      t,
      tab: tab ?? undefined,
      url: this.tabUrl(info?.url),
      page: tab != null ? this.page(tab) : undefined,
      text: clip(String(text ?? '').trim(), MESSAGE_MAX_CHARS) || undefined,
    });
  }

  /**
   * Recording stops: the navigations still waiting for their titles are
   * recorded with them, and the dialogs still open as open. Nothing is
   * recorded after.
   */
  async drain() {
    for (const tabId of [...this.limited.keys()]) this.limitGap(tabId);
    for (const [tabId, tab] of this.tabs) for (const item of [...tab.pending]) this.release(tabId, item);
    for (const open of this.dialogs.values()) this.emitDialog(open, null);
    this.dialogs.clear();
    await this.settled();
    // What value links dropped for a cap, and not yet said.
    this.links?.drain();
    this.closed = true;
  }
}
