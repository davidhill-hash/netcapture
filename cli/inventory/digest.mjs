// A chunk's digest: the facts the reports need of its entries, and nothing
// that a later run could not do without (docs/export.md, Digests). The
// cache keeps one per seq, so that a project read again reads only what is
// new. Pure: entries, pages and events in; a digest of plain JSON out.
//
// For each endpoint, by its method, origin, skeleton path (templates.mjs)
// and what tells its requests apart (`_operation`, a split or route rule),
// a digest counts its calls by status (after a revalidated 304 is read as
// its 200), resource type, response type and request body; merges the
// shapes of its parameters and bodies (shapes.mjs), its query, form and
// multipart fields, the names of its non-standard headers and cookies, and
// its authorization schemes; names the screens it was called from; keeps
// the first 3 and the last of its entries as evidence; and records its data
// flows: for each value it sent, which earlier response held it. Live
// channels, by origin and skeleton path, count their messages by direction
// and discriminator, with their shapes and two masked samples.
//
// A URL can be requested as more than one kind of entry, as a page loaded
// as a document and fetched for its JSON: its endpoint is the kind that
// says the most of it (strongerKind()), and holds what each kind of call
// gives, the API calls' parameters and responses and the documents'
// titles.
//
// Data flows compare values in memory only (createSources()): a value a
// request sends (a path segment, a query or form field, a JSON leaf, a
// header or a cookie) of at least 6 characters, or an integer of at least
// 4 digits, against the values of responses that ended at most 30 minutes
// before it started: their JSON leaves, Location headers, Set-Cookie values
// and an HTML body's <meta> tags and hidden fields. A digest keeps where a
// value came from, never the value.
//
// A request's screen is the document its tab showed when it started: by a
// capture's navigate events when it has them, same-document routes
// included, carried from one seq to the next in the state finish()
// returns; otherwise the document its HAR page loaded. A page's document is
// often uploaded in a later seq than what the page loaded first, so a
// digest names such a request's page (`pagerefs`), and the documents of the
// pages it saw (`pages`), and the merge files it (merge.mjs).
//
// What the screens offered and what was done there, read from their
// top-level documents' HTML, their outlines, and the navigations, clicks
// and submits recorded, is the digest's `screens` (screens.mjs), with how
// many actions, navigations and outlines the seq held (`activity`). A
// script's or a stylesheet's source map, named by a SourceMap header or the
// sourceMappingURL in the last 1 KB of its text, or of the blob it is stored
// in (BODY_TAIL), is kept as its template (`maps`).

import { normaliseEntry } from '../lib/normalise.mjs';
import { htmlFacts } from './html.mjs';
import { maskedUrl, maskedValue } from './mask.mjs';
import { newNode, observe, observeText, parseBody } from './shapes.mjs';
import { ruleMatchesPath } from './rules.mjs';
import { createScreenDigest } from './screens.mjs';
import { screenSkeleton, shapeOf, skeletonOf, tailOf } from './templates.mjs';

/**
 * The version of what a digest holds: a cached digest of another is read
 * again (3: source maps named in a blob's tail; 4: the assets stored as
 * blobs; 5: what DOM snapshots offered and named, and what became of each
 * static file fetched).
 */
export const ALGORITHM = 5;
/** The most assets one chunk's digest names, and static files whose body is not a blob. */
const ASSETS_MAX = 2000;
const FETCHED_MAX = 2000;
/** What a snapshot's page uses, and the scripts a rebuild bundle writes: Chrome's types, or the MIME type of one it gave none. */
const ASSET_TYPES = new Set(['Stylesheet', 'Font', 'Image', 'Media', 'Script']);
const ASSET_MIME = /^(?:text\/css|font\/|image\/|audio\/|video\/|(?:text|application)\/(?:x-)?javascript)/i;
/** The kinds of static file a rebuild bundle writes by their URL's path (export --format bundle). */
const CODE_TYPES = new Set(['script', 'stylesheet']);
/**
 * Which of CODE_TYPES a static file is: Chrome's type of it, or, for an
 * entry of none, as a HAR of another tool holds, its response's MIME type
 * (bodyKind()); null for any other.
 */
function codeType(entry) {
  const type = String(entry._resourceType ?? '').toLowerCase();
  if (type) return CODE_TYPES.has(type) ? type : null;
  const kind = bodyKind(entry.response?.content?.mimeType);
  return kind === 'js' ? 'script' : kind === 'css' ? 'stylesheet' : null;
}
/**
 * On a response's content that holds no text, the end of the text it
 * stands for, as a string: the reader (reader.mjs) puts the end of a
 * script's or a stylesheet's blob here, where its sourceMappingURL is,
 * without reading the rest into memory. A symbol, which no HAR can hold.
 */
export const BODY_TAIL = Symbol('netcapture.bodyTail');
/** How far back a data flow's source may be, and how many entries are compared at once. */
export const FLOW_WINDOW_MS = 30 * 60_000;
const FLOW_BATCH = 500;
/** How many values the in-memory index of a capture's responses keeps. */
const SOURCES_MAX = 200_000;
/** How many leaves of one request or response are compared. */
const LEAVES_MAX = 2000;
/** The skew allowed between a page's clock and the network's, when a request is placed after a navigation. */
const SKEW_MS = 20;
/**
 * How much earlier than a response's end a request may start and still be
 * handed a value from it: entries' times are whole milliseconds since 1.0,
 * and a page's script often asks again within one.
 */
const FLOW_SKEW_MS = 5;
/** How many channels of one endpoint a chunk's digest tells apart. */
const CHANNEL_IDS_MAX = 500;
/**
 * How long before its channel began a frame's time can be and be a time of
 * day still, as cli/timeline.mjs reads it: release 1.0.0 recorded Chrome's
 * monotonic clock, seconds since the computer started.
 */
const FRAME_SLACK_MS = 60_000;

const API_TYPES = new Set(['xhr', 'fetch', 'ping', 'cspviolationreport', 'signedexchange']);
/** An HTTP method, upper-cased: an imported HAR can hold any string, and a key holds its method before a space. */
const METHOD = /^[A-Z][A-Z0-9_-]{0,19}$/;
const READ_METHODS = new Set(['GET', 'HEAD']);
/** Request headers that every browser sends, or that say nothing of an API: the others are listed. */
const STANDARD_HEADERS = new Set([
  'accept', 'accept-charset', 'accept-encoding', 'accept-language', 'authorization', 'cache-control', 'connection', 'content-encoding',
  'content-length', 'content-type', 'cookie', 'dnt', 'expect', 'host', 'if-match', 'if-modified-since', 'if-none-match', 'if-range',
  'if-unmodified-since', 'keep-alive', 'origin', 'pragma', 'priority', 'proxy-authorization', 'purpose', 'range', 'referer', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'upgrade-insecure-requests', 'user-agent', 'via', 'x-netcapture-secret',
]);
const AUTH_SCHEMES = new Map(['bearer', 'basic', 'digest', 'negotiate', 'ntlm', 'token', 'apikey', 'aws4-hmac-sha256', 'hoba', 'mutual', 'dpop'].map((s) => [s, s === 'aws4-hmac-sha256' ? 'AWS4-HMAC-SHA256' : s === 'dpop' ? 'DPoP' : s === 'ntlm' ? 'NTLM' : s === 'apikey' ? 'ApiKey' : s[0].toUpperCase() + s.slice(1)]));
/** Values too common to say where another came from. */
const COMMON_VALUES = new Set(['undefined', 'success', 'default', 'pending', 'active', 'enabled', 'disabled', 'unknown', 'application/json', 'text/html', 'text/plain', 'utf-8', 'checked', 'selected']);
/** What tells a live channel's messages apart. */
const MESSAGE_TAGS = ['event', 'type', 'op', 'channel', 'action'];

/** The kinds of an endpoint, the one that says the least of it first. */
const KINDS = ['static', 'document', 'api'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const dict = () => Object.create(null);
const setOwn = (obj, key, value) => Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
const own = (obj, key) => (obj && Object.hasOwn(obj, key) ? obj[key] : undefined);
const bump = (counts, key, by = 1) => setOwn(counts, key, (own(counts, key) ?? 0) + by);
const when = (iso) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};
const decode = (text) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
/** A string from a page, clipped as names are, for a key or a discriminator. */
const clip = (text, max = 80) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The value of an entry's header `name` (lower case), or undefined. */
function header(headers, name) {
  if (!Array.isArray(headers)) return undefined;
  for (const h of headers) if (isObject(h) && typeof h.name === 'string' && h.name.toLowerCase() === name) return typeof h.value === 'string' ? h.value : String(h.value ?? '');
  return undefined;
}

/** A MIME type without its parameters, in lower case. */
const baseMime = (mime) => String(mime ?? '').split(';')[0].trim().toLowerCase();

/** What a request or response body is, in a word: json, form, multipart, xml, html, text, js, css, image, font, binary or none. */
export function bodyKind(mime, text, encoding) {
  const type = baseMime(mime);
  if (/json/.test(type)) return 'json';
  if (type === 'application/x-www-form-urlencoded') return 'form';
  if (type === 'multipart/form-data') return 'multipart';
  if (/html/.test(type)) return 'html';
  if (/xml/.test(type)) return 'xml';
  if (/graphql/.test(type)) return 'json';
  if (/javascript|ecmascript/.test(type)) return 'js';
  if (type === 'text/css') return 'css';
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('font/') || /woff|ttf|otf/.test(type)) return 'font';
  if (type.startsWith('text/')) return typeof text === 'string' && /^\s*[{[]/.test(text) && encoding !== 'base64' ? 'json' : 'text';
  if (typeof text === 'string' && text && encoding !== 'base64' && /^\s*[{[]/.test(text)) return 'json';
  if (!type || type === 'x-unknown') return typeof text === 'string' && text ? 'text' : 'none';
  return 'binary';
}

/** The kind of an endpoint requested as both `a` and `b`: an API call's over a document's over a static file's. */
export const strongerKind = (a, b) => (KINDS.indexOf(b) > KINDS.indexOf(a) ? b : a);

/** What an endpoint holds of its API calls, fresh. */
export function apiMembers() {
  return { query: dict(), form: dict(), parts: dict(), body: null, headers: dict(), cookies: dict(), auth: dict(), responses: dict(), flows: dict(), carried: dict(), path: dict() };
}

/** What an entry is to the reports: an API call, a document, a static file, a live channel, or skipped (a preflight, data:). */
export function classify(entry) {
  const request = entry.request;
  const url = String(request.url ?? '');
  const method = String(request.method ?? 'GET').toUpperCase();
  const type = String(entry._resourceType ?? '').toLowerCase();
  if (!/^(?:https?|wss?):/i.test(url)) return 'skip';
  if (type === 'websocket' || type === 'eventsource' || /^wss?:/i.test(url) || Array.isArray(entry._webSocketMessages) || Array.isArray(entry._eventSourceMessages)) return 'channel';
  if (baseMime(entry.response?.content?.mimeType) === 'text/event-stream') return 'channel';
  if (type === 'preflight' || (method === 'OPTIONS' && header(request.headers, 'access-control-request-method') !== undefined)) return 'skip';
  if (entry._operation || API_TYPES.has(type)) return 'api';
  const mime = baseMime(entry.response?.content?.mimeType);
  if (type === 'document' || (!type && /html/.test(mime))) return READ_METHODS.has(method) ? 'document' : 'api';
  if (!type || type === 'other') {
    if (!READ_METHODS.has(method)) return 'api';
    if (/json|xml/.test(mime)) return 'api';
  }
  return 'static';
}

/** A JSON value at a simple path, $.a.b or $.a[0].b, or undefined. */
function at(value, path) {
  let here = value;
  for (const part of path.slice(1).match(/\.[^.[\]]+|\[\d*\]/g) ?? []) {
    if (here === null || typeof here !== 'object') return undefined;
    here = part.startsWith('.') ? own(here, part.slice(1)) : Array.isArray(here) ? here[Number(part.slice(1, -1)) || 0] : undefined;
  }
  return here;
}

/**
 * The leaves of a body's JSON values (parseBody()), each read from `$`, as
 * [path, value, name, parent], `[]` for every array index, at most `max`.
 */
function jsonLeaves(values, max = LEAVES_MAX) {
  const out = [];
  const walk = (v, path, name, parent, depth) => {
    if (out.length >= max || depth > 12) return;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length && i < 1000 && out.length < max; i++) walk(v[i], `${path}[]`, name, parent, depth + 1);
    } else if (isObject(v)) {
      for (const key of Object.keys(v)) {
        if (out.length >= max) return;
        walk(v[key], `${path}${/^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`}`, key, name, depth + 1);
      }
    } else if (typeof v === 'string' || typeof v === 'number') out.push([path, v, name, parent]);
  };
  for (const value of values) walk(value, '$', '', '', 0);
  return out;
}

/** Whether a value can say where another came from: 6 characters or more, or an integer of 4 digits or more. */
function flowValue(value) {
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) >= 1000 ? String(value) : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^-?\d+$/.test(text)) return text.replace(/^-/, '').length >= 4 ? text : null;
  if (text.length < 6 || text.length > 4096 || COMMON_VALUES.has(text.toLowerCase()) || /^\[masked:[a-z-]+\]$/.test(text)) return null;
  return text;
}

/**
 * The index of a capture's response values, in memory only, for data
 * flows: for each value, where it was last seen (at most 4 places) and
 * when its response ended; and the order values were added in, read from
 * `head` on, to forget them once they are older than the window, or once
 * there are more than SOURCES_MAX.
 */
export function createSources() {
  return { byValue: new Map(), order: [], head: 0 };
}

/** Add `value`, found at `source`, as of `t` (ms). */
function addSource(sources, value, source, t) {
  let list = sources.byValue.get(value);
  if (!list) {
    list = [];
    sources.byValue.set(value, list);
  }
  const old = list.findIndex((s) => s.source === source);
  if (old !== -1) list.splice(old, 1);
  list.push({ source, t });
  if (list.length > 4) list.shift();
  sources.order.push([value, t]);
  while (sources.byValue.size > SOURCES_MAX) forgetOldest(sources, Infinity);
}

/** Forget the oldest value added, and what of it is older than `before`, or all of it. */
function forgetOldest(sources, before) {
  const [value] = sources.order[sources.head];
  sources.head += 1;
  const list = sources.byValue.get(value);
  if (list) {
    const kept = before === Infinity ? [] : list.filter((s) => s.t >= before);
    if (kept.length) sources.byValue.set(value, kept);
    else sources.byValue.delete(value);
  }
  // The queue is read from its head; what is behind it goes now and then.
  if (sources.head > 50_000 && sources.head * 2 > sources.order.length) {
    sources.order = sources.order.slice(sources.head);
    sources.head = 0;
  }
}

/** Forget what ended more than FLOW_WINDOW_MS before `t`. */
function expire(sources, t) {
  const before = t - FLOW_WINDOW_MS;
  while (sources.head < sources.order.length && sources.order[sources.head][1] < before) forgetOldest(sources, before);
}

/** The values a response holds for data flows: [value, at], `at` where in it, as `$.order.id`. */
function responseSources(entry, request, facts) {
  const out = [];
  const response = entry.response ?? {};
  for (const [path, value] of jsonLeaves(facts.values)) out.push([value, path]);
  if (facts.html) {
    for (const meta of facts.html.metas) out.push([meta.content, `html meta ${clip(meta.name, 40)}`]);
    for (const input of facts.html.inputs) out.push([input.value, `html input ${clip(input.name, 40)}`]);
  }
  const location = header(response.headers, 'location');
  if (location) {
    out.push([location, 'header:location']);
    try {
      const target = new URL(location, request.url);
      for (const segment of target.pathname.split('/').slice(1)) out.push([decode(segment), 'header:location']);
      for (const [, value] of target.searchParams) out.push([value, 'header:location']);
    } catch {
      /* not a URL */
    }
  }
  for (const cookie of Array.isArray(response.cookies) ? response.cookies : []) {
    if (isObject(cookie) && typeof cookie.name === 'string') out.push([cookie.value, `cookie:${clip(cookie.name, 40)}`]);
  }
  return out;
}

/**
 * A response's values for data flows without those its own request sent: a
 * response that echoes an id or an email it was sent is not where the
 * value came from.
 */
function echoesLeftOut(sources, sent) {
  if (!sent.length) return sources;
  const own = new Set();
  for (const [, value] of sent) {
    const v = flowValue(value);
    if (v !== null) own.add(v);
  }
  return own.size ? sources.filter(([value]) => !own.has(flowValue(value))) : sources;
}

/**
 * Observe one call's fields, [name, value] in the order it sent them, in
 * `into` by name. A name sent again in the same call is a repeat, counted
 * in its node's `rep` (shapes.mjs), so that n - rep calls sent it.
 */
function observeFields(into, fields) {
  const seen = new Set();
  for (const [name, value] of fields) {
    let node = own(into, name);
    if (!node) node = setOwn(into, name, newNode())[name];
    if (seen.has(name)) node.rep = (node.rep ?? 0) + 1;
    seen.add(name);
    observeText(node, value, name, '');
  }
}

/**
 * A form body's fields as its HAR postData lists them, or null for none.
 * HAR 1.2 makes `params` and `text` exclusive, so another tool may write a
 * form's fields without its text: such a body is read from its params.
 */
const paramsOf = (post) => {
  const params = Array.isArray(post?.params) ? post.params.filter(isObject) : [];
  return params.length ? params : null;
};

/**
 * The method a request asks its server to apply instead of its own, as an
 * extension of release 1.1 records it in _methodOverride: an
 * X-HTTP-Method-Override header's, or a urlencoded or multipart form's
 * `_method` field's, from its params or else its text, upper-cased; '' for
 * none. For an entry without the field, as release 1.0.0 and other tools
 * write them.
 */
export function methodOverrideOf(request) {
  const headers = Array.isArray(request?.headers) ? request.headers : [];
  let value = headers.find((h) => isObject(h) && String(h.name).toLowerCase() === 'x-http-method-override')?.value;
  const post = isObject(request?.postData) ? request.postData : null;
  const params = paramsOf(post);
  if (value === undefined && post && (params || (typeof post.text === 'string' && post.text))) {
    const type = baseMime(post.mimeType);
    if (params) value = params.find((p) => p.name === '_method' && p.fileName === undefined)?.value;
    else if (type === 'application/x-www-form-urlencoded' && post._encoding !== 'base64') value = new URLSearchParams(post.text.slice(0, 65536)).get('_method') ?? undefined;
    // A form with a binary file is base64: its fields' names and values are read from its bytes.
    else if (type === 'multipart/form-data') value = multipartParts(post._encoding === 'base64' ? Buffer.from(post.text, 'base64').toString('latin1') : post.text, post.mimeType).find((part) => part.name === '_method' && part.fileName === null)?.text;
  }
  const method = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z]{1,16}$/.test(method) ? method.toUpperCase() : '';
}

/** Split a multipart body's text into its parts: [{ name, fileName, type, text }]. */
function multipartParts(text, mime) {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(String(mime ?? ''));
  if (!boundary || typeof text !== 'string') return [];
  const mark = `--${boundary[1] ?? boundary[2]}`;
  const parts = [];
  for (const piece of text.split(mark).slice(1, 200)) {
    if (piece.startsWith('--')) break;
    const split = piece.indexOf('\r\n\r\n');
    const head = split === -1 ? piece : piece.slice(0, split);
    const disposition = /content-disposition:[^\r\n]*/i.exec(head)?.[0] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disposition)?.[1];
    if (name === undefined) continue;
    const fileName = /\bfilename="([^"]*)"/i.exec(disposition)?.[1] ?? null;
    const type = /content-type:\s*([^\r\n]*)/i.exec(head)?.[1]?.trim() ?? null;
    parts.push({ name, fileName, type, text: split === -1 ? '' : piece.slice(split + 4).replace(/\r\n$/, '') });
  }
  return parts;
}

/** What became of a fetch, the best first: what `fetched` keeps of a URL fetched more than once. */
export const FETCH_RANK = Object.freeze(['stored', 'redirect', 'too-large', 'unavailable', 'not-modified', 'skipped', 'no-body', 'failed']);

/** What became of a static file's fetch, `entry` normalised: its body stored, or why not (see noteFetched()). */
export function fetchState(entry) {
  const response = isObject(entry.response) ? entry.response : {};
  const content = isObject(response.content) ? response.content : {};
  const status = Number(response.status);
  if (entry._error !== undefined && entry._error !== null) return { s: 'failed' };
  if (!Number.isFinite(status) || status <= 0) return { s: 'failed' };
  if (status >= 300 && status < 400 && status !== 304) {
    let to = null;
    try {
      to = new URL(String(header(response.headers, 'location') ?? response.redirectURL ?? ''), entry.request.url).href.split('#')[0];
    } catch {
      /* led nowhere it says */
    }
    return to && /^https?:/i.test(to) && to.length <= 2048 ? { s: 'redirect', to: maskedUrl(to) } : { s: 'redirect' };
  }
  if (content._bodySkipped !== undefined) {
    const why = String(content._bodySkipped);
    return why === 'too-large' || why === 'too-large-for-server' ? { s: 'too-large' } : { s: 'skipped', why: clip(why, 40) };
  }
  if (content._bodyUnavailable) return { s: 'unavailable' };
  if ((typeof content.text === 'string' && content.text !== '') || isObject(content._blob) || Number(content.size) === 0) return status === 304 && !(typeof content.text === 'string' && content.text) && !isObject(content._blob) ? { s: 'not-modified' } : { s: 'stored' };
  return { s: status === 304 ? 'not-modified' : 'no-body' };
}

/**
 * A digester of one chunk, or of a HAR read as one: add its pages, events
 * and entries, in order, then finish(). `rules` are the --rules
 * (rules.mjs); `state` what finish() returned for the seq before, or null;
 * `offset` the n of its first entry in the capture; `sources` the
 * capture's response values (createSources()), carried from one seq to the
 * next while it is read.
 */
export function createDigester({ rules, state = null, offset = 0, sources = createSources() }) {
  const digest = { v: ALGORITHM, entries: 0, span: null, endpoints: dict(), channels: dict(), pages: dict(), screens: dict(), activity: null, assets: dict(), fetched: dict() };
  let assets = 0;
  let fetched = 0;
  /**
   * What became of a static file this chunk fetched whose body is no blob
   * of the project (those are its assets): by its URL, the best of its
   * fetches (FETCH_RANK), the URL and where a redirect led masked as a
   * report prints them (mask.mjs maskedUrl()), for `coverage --resources`
   * to say why what a snapshot named was not stored, and for a script's or
   * a stylesheet's body kept in its entry, its entry's `n` and its type
   * (`t`), which `export --format bundle` reads: `stored`, `redirect` with
   * where it led (`to`), `too-large`, `unavailable`, `not-modified`,
   * `skipped` with why (`why`), `no-body` or `failed`.
   */
  function noteFetched(entry, n) {
    const url = String(entry.request?.url ?? '').split('#')[0];
    if (!/^https?:\/\//i.test(url) || url.length > 2048 || own(digest.assets, url)) return;
    const state = fetchState(entry);
    // A script's or a stylesheet's body kept in its entry: where it is, for the rebuild bundle.
    const type = codeType(entry);
    if (state.s === 'stored' && type) Object.assign(state, { n, t: type });
    const key = maskedUrl(url);
    const was = own(digest.fetched, key);
    if (was && FETCH_RANK.indexOf(was.s) <= FETCH_RANK.indexOf(state.s)) return;
    if (!was && fetched >= FETCHED_MAX) return;
    if (!was) fetched += 1;
    setOwn(digest.fetched, key, state);
  }
  /**
   * A stylesheet, font, image or media body stored as a blob, by its URL:
   * { digest, bytes, mimeType }, for `netcapture snapshot` to find what a
   * snapshot names in other captures of its project (docs/cli.md).
   */
  function noteAsset(raw) {
    const content = raw?.response?.content;
    const blob = content?._blob;
    if (!isObject(blob) || typeof blob.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(blob.digest) || !Number.isSafeInteger(blob.bytes)) return;
    if (!ASSET_TYPES.has(raw._resourceType) && !(!raw._resourceType && ASSET_MIME.test(String(content.mimeType ?? '')))) return;
    const status = Number(raw.response.status);
    if (status !== 200 && status !== 304) return;
    const url = String(raw.request?.url ?? '').split('#')[0];
    if (!/^https?:\/\//i.test(url) || url.length > 2048) return;
    if (!own(digest.assets, url) && assets >= ASSETS_MAX) return;
    if (!own(digest.assets, url)) assets += 1;
    const type = codeType(raw);
    setOwn(digest.assets, url, { digest: blob.digest, bytes: blob.bytes, mimeType: String(content.mimeType ?? '').slice(0, 100), ...(type ? { type } : {}) });
  }
  // Where a tab's requests are filed: its routes, from events, and its pages' documents.
  const routes = new Map(Object.entries(state?.routes ?? {}).map(([tab, route]) => [tab, [route]]));
  const screens = createScreenDigest({ rules, state: state?.screens ?? null });
  const pageDocs = new Map();
  const pageTitles = new Map();
  const pageStarts = new Map();
  const pending = [];
  let batch = [];

  const span = (start, end) => {
    if (start === null) return;
    const s = digest.span;
    digest.span = s ? [Math.min(s[0], start), Math.max(s[1], end ?? start)] : [start, end ?? start];
  };

  /** The endpoint of `key`, as a call of `fields.kind` needs it: its API members for an API call, titles for a document. */
  function endpointOf(key, fields) {
    let e = own(digest.endpoints, key);
    if (!e) {
      e = { ...fields, calls: 0, status: dict(), type: dict(), mime: dict(), req: dict(), screens: dict(), pagerefs: dict(), background: 0, evidence: [], first: null, last: null };
      setOwn(digest.endpoints, key, e);
    }
    e.kind = strongerKind(e.kind, fields.kind);
    if (fields.kind === 'api' && !e.responses) Object.assign(e, apiMembers());
    if (fields.kind === 'document' && !e.titles) e.titles = dict();
    return e;
  }

  /** The discriminator of a request: what a split or route rule reads, else its operation, masked and clipped. */
  function discriminator(entry, method, origin, path, json) {
    for (const rule of [...(rules?.split ?? []), ...(rules?.route ?? [])]) {
      if (!ruleMatchesPath(rule, method, origin, path)) continue;
      let value;
      if (rule.by.in === 'query') value = new URL(entry.request.url).searchParams.get(rule.by.at) ?? undefined;
      else if (rule.by.in === 'header') value = header(entry.request.headers, rule.by.at);
      else if (json !== undefined) value = at(json, rule.by.at);
      if (value === undefined || value === null || typeof value === 'object') continue;
      const name = rule.by.at.replace(/^\$\./, '');
      return `${rule.by.at}=${clip(String(maskedValue(name, '', value).value), 40)}`;
    }
    if (typeof entry._operation === 'string' && entry._operation) return clip(entry._operation);
    return null;
  }

  /** What an entry is, and the key of its endpoint, or null for one the reports pass over. */
  function read(raw) {
    if (!isObject(raw) || !isObject(raw.request) || typeof raw.request.url !== 'string') return null;
    const entry = normaliseEntry(raw);
    const request = entry.request;
    const start = when(entry.startedDateTime);
    const end = start === null ? null : start + Math.max(0, Number(entry.time) || 0);
    const kind = classify(entry);
    if (kind === 'skip') return { entry, start, end, kind };
    if (kind === 'channel') return { entry, start, end, kind };
    // A request whose method is none is passed over; an override that is none is not taken.
    const sent = String(request.method || 'GET').toUpperCase();
    if (!METHOD.test(sent)) return null;
    const override = typeof entry._methodOverride === 'string' ? entry._methodOverride.toUpperCase() : methodOverrideOf(request);
    const method = METHOD.test(override) && override !== sent ? override : sent;
    const via = method === sent ? null : sent;
    const skeleton = skeletonOf(request.url, { rules, method });
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return null;
    }
    if (!skeleton) return null;
    const post = isObject(request.postData) ? request.postData : null;
    const postText = typeof post?.text === 'string' ? post.text : '';
    // A form's fields, which may be all a HAR has of its body (paramsOf()).
    const postParams = paramsOf(post);
    // A body's JSON: one value, or an NDJSON body's lines, of which a rule
    // reads the first.
    const postValues = (kind === 'api' && postText && post?._encoding !== 'base64' ? parseBody(postText, post.mimeType)?.values : null) ?? [];
    const op = kind === 'api' ? discriminator(entry, method, skeleton.origin, url.pathname, postValues[0]) : null;
    const key = `${method} ${skeleton.origin}${skeleton.path}${op ? ` ${op}` : ''}`;
    return { entry, start, end, kind, method, via, skeleton, url, post, postText, postParams, postValues, op, key };
  }

  /**
   * The facts a response holds for data flows and screens: its JSON, each
   * line of an NDJSON body a value, and how it was read (json, jsonp or
   * ndjson); its HTML.
   */
  function responseFacts(kind, content, text) {
    const facts = { values: [], format: null, html: null };
    if (text && (kind === 'api' || kind === 'document')) {
      const kindOf = bodyKind(content.mimeType, text, content.encoding);
      if (kindOf === 'html') facts.html = htmlFacts(content.encoding === 'base64' ? '' : text);
      else if (kind === 'api') {
        const parsed = parseBody(text, content.mimeType, content.encoding);
        if (parsed) Object.assign(facts, { values: parsed.values, format: parsed.format });
      }
    }
    return facts;
  }

  /** An entry of a seq before, read again for what its responses hold, for the data flows of those after it. */
  function prime(raw) {
    const r = read(raw);
    if (!r || (r.kind !== 'api' && r.kind !== 'document')) return;
    const response = isObject(r.entry.response) ? r.entry.response : {};
    const content = isObject(response.content) ? response.content : {};
    const status = Number.isInteger(response.status) ? response.status : 0;
    const facts = responseFacts(r.kind, content, typeof content.text === 'string' ? content.text : '');
    const sent = requestTargets(r.entry.request, r.url, r.post, r.postText, r.postParams, r.postValues);
    batch.push({ e: null, start: r.start, end: r.end, targets: [], sources: echoesLeftOut(responseSources(r.entry, r.entry.request, facts), sent), source: `${r.key}\t${status}` });
    if (batch.length >= FLOW_BATCH) flushFlows();
  }

  function addEntry(raw) {
    const n = offset + digest.entries;
    digest.entries += 1;
    if (isObject(raw)) noteAsset(raw);
    const r = read(raw);
    if (!r) return;
    const { entry, start, end, kind } = r;
    span(start, end);
    if (kind === 'static') noteFetched(entry, n);
    if (kind !== 'skip' && kind !== 'channel') screens.document(entry, n, entry.pageref ? pageStarts.get(entry.pageref) : undefined, kind);
    if (kind === 'skip') return;
    if (kind === 'channel') return addChannel(entry, n, start, end);
    const { method, via, skeleton, url: raw0, post, postText, postParams, postValues, op, key } = r;
    const request = entry.request;
    const response = isObject(entry.response) ? entry.response : {};
    const e = endpointOf(key, { method, origin: skeleton.origin, skeleton: skeleton.path, op, via, kind });
    e.calls += 1;
    if (e.evidence.length < 3) e.evidence.push(n);
    else e.evidence[3] = n;
    if (start !== null) {
      e.first = e.first === null ? start : Math.min(e.first, start);
      e.last = e.last === null ? start : Math.max(e.last, start);
    }
    const status = Number.isInteger(response.status) ? response.status : 0;
    bump(e.status, String(status));
    bump(e.type, String(entry._resourceType ?? '').toLowerCase() || 'other');
    const content = isObject(response.content) ? response.content : {};
    const text = typeof content.text === 'string' ? content.text : '';
    // Chrome's type of a response with no content is x-unknown.
    const mime = (baseMime(content.mimeType) || 'none').replace(/^x-unknown$/, 'none');
    bump(e.mime, mime);
    // A body known by its fields alone is a form's, urlencoded or multipart.
    bump(e.req, postText ? bodyKind(post.mimeType, postText, post._encoding) : postParams ? (baseMime(post.mimeType) === 'multipart/form-data' ? 'multipart' : 'form') : 'none');
    pending.push([key, 'e', entry._tabId ?? null, entry.pageref ?? null, start]);
    if (kind === 'static') sourceMaps(e, entry, request, response, content, text);

    const facts = responseFacts(kind, content, text);
    if (kind === 'document') {
      const title = facts.html?.title ?? null;
      const tail = title ? tailOf(title) : null;
      if (tail) bump(e.titles, tail);
      // A page's own document began when the page did; without the page to
      // go by, the first document filed under it is taken for it.
      const ref = entry.pageref;
      const began = ref ? pageStarts.get(ref) : undefined;
      if (ref && READ_METHODS.has(method) && (began === undefined ? !pageDocs.has(ref) : began === entry.startedDateTime)) remember(ref, screenSkeleton(request.url, { rules, method }));
    }
    if (kind === 'api') apiFacts(e, entry, request, response, content, text, mime, raw0, postText, postParams, post, postValues, facts, status);
    // Values for data flows, compared once a batch is complete, in time order.
    const targets = kind === 'api' || kind === 'document' ? requestTargets(request, raw0, post, postText, postParams, postValues) : [];
    batch.push({ e: kind === 'api' ? e : null, start, end, targets: kind === 'api' ? targets : [], sources: kind === 'static' ? [] : echoesLeftOut(responseSources(entry, request, facts), targets), source: `${key}\t${status}` });
    if (batch.length >= FLOW_BATCH) flushFlows();
  }

  /** A script's or a stylesheet's source map, by its SourceMap header or the sourceMappingURL its text ends with: its template, or data: for one inlined. */
  function sourceMaps(e, entry, request, response, content, text) {
    const type = String(entry._resourceType ?? '').toLowerCase();
    const kindOf = bodyKind(content.mimeType, text, content.encoding);
    if (!(type === 'script' || type === 'stylesheet' || kindOf === 'js' || kindOf === 'css')) return;
    const refs = [];
    const named = header(response.headers, 'sourcemap') ?? header(response.headers, 'x-sourcemap');
    if (named) refs.push(named.trim());
    const tail = text ? (content.encoding !== 'base64' ? text.slice(-1024) : '') : typeof content[BODY_TAIL] === 'string' ? content[BODY_TAIL].slice(-1024) : '';
    if (tail) {
      const found = [...tail.matchAll(/[#@]\s*sourceMappingURL=([^\s*'"]+)/g)];
      if (found.length) refs.push(found[found.length - 1][1]);
    }
    for (const ref of refs.slice(0, 2)) {
      let at = null;
      if (/^data:/i.test(ref)) at = 'data:';
      else {
        try {
          const skeleton = skeletonOf(new URL(ref, request.url).href, { rules, method: 'GET' });
          if (skeleton) at = `${skeleton.origin}${skeleton.path}`;
        } catch {
          /* not a URL */
        }
      }
      if (at) bump((e.maps ??= dict()), clip(at, 300));
    }
  }

  function remember(pageref, screen) {
    if (screen) pageDocs.set(pageref, screen);
  }

  function apiFacts(e, entry, request, response, content, text, mime, url, postText, postParams, post, postValues, facts, status) {
    // The path's segments, as values of its parameters. A segment the value
    // shape calls a token is one whatever its length, as invite and reset
    // links carry, and is masked as a value named token is.
    const skeleton = e.skeleton.split('/');
    url.pathname.split('/').slice(1).forEach((segment, i) => {
      const shape = shapeOf(skeleton[i + 1] ?? '');
      if (!shape) return;
      let node = own(e.path, String(i));
      if (!node) node = setOwn(e.path, String(i), newNode())[String(i)];
      observeText(node, decode(segment), shape === 'token' ? 'token' : String(i), '');
    });
    observeFields(e.query, url.searchParams);
    if (postText || postParams) {
      const type = baseMime(post.mimeType);
      if (type === 'application/x-www-form-urlencoded' || (postParams && type !== 'multipart/form-data')) {
        observeFields(e.form, postParams ? postParams.map((p) => [String(p.name ?? ''), String(p.value ?? '')]) : new URLSearchParams(postText));
      } else if (type === 'multipart/form-data') {
        const parts = postParams ? postParams.map((p) => ({ name: String(p.name ?? ''), fileName: p.fileName ?? null, type: p.contentType ?? null, text: String(p.value ?? '') })) : multipartParts(post._encoding === 'base64' ? Buffer.from(postText, 'base64').toString('latin1') : postText, post.mimeType);
        // A part's n is the calls that sent it, and rep its parts after the
        // first in one call, as several files under one name; its text
        // values' node counts its repeats as a field's does.
        const sent = new Set();
        const sentText = new Set();
        for (const part of parts) {
          let fact = own(e.parts, part.name);
          if (!fact) fact = setOwn(e.parts, part.name, { n: 0, files: 0, types: dict(), node: newNode() })[part.name];
          if (sent.has(part.name)) fact.rep = (fact.rep ?? 0) + 1;
          else fact.n += 1;
          sent.add(part.name);
          if (part.fileName !== null) {
            fact.files += 1;
            if (part.type) bump(fact.types, clip(part.type, 60));
            continue;
          }
          if (sentText.has(part.name)) fact.node.rep = (fact.node.rep ?? 0) + 1;
          sentText.add(part.name);
          observeText(fact.node, part.text, part.name, '');
        }
      } else if (postValues.length) {
        e.body ??= newNode();
        for (const value of postValues) observe(e.body, value);
      }
    }
    for (const h of Array.isArray(request.headers) ? request.headers : []) {
      if (!isObject(h) || typeof h.name !== 'string') continue;
      const name = h.name.toLowerCase();
      if (name === 'authorization' || name === 'proxy-authorization') {
        const word = String(h.value ?? '').trim().split(/\s+/)[0].toLowerCase();
        bump(e.auth, AUTH_SCHEMES.get(word) ?? 'other');
        continue;
      }
      if (name.startsWith(':') || name.startsWith('sec-') || STANDARD_HEADERS.has(name) || name.includes('x-netcapture-secret')) continue;
      let fact = own(e.headers, name);
      if (!fact) fact = setOwn(e.headers, name, { name: clip(h.name, 80), node: newNode() })[name];
      observeText(fact.node, String(h.value ?? ''), name, '');
    }
    const cookies = Array.isArray(request.cookies) && request.cookies.length ? request.cookies.map((c) => c?.name) : (header(request.headers, 'cookie') ?? '').split(';').map((c) => c.split('=')[0].trim());
    for (const name of new Set(cookies.filter((c) => typeof c === 'string' && c))) bump(e.cookies, clip(name, 80));
    // The response, by status and type.
    const rkey = `${status} ${mime}`;
    let r = own(e.responses, rkey);
    if (!r) r = setOwn(e.responses, rkey, { status, mime, n: 0, unseen: 0, location: 0, format: dict(), node: null })[rkey];
    r.n += 1;
    if (header(response.headers, 'location') !== undefined) r.location += 1;
    if (!text) {
      if (status !== 204 && status !== 304 && !(status >= 300 && status < 400) && request.method !== 'HEAD') r.unseen += 1;
    } else if (facts.values.length) {
      r.node ??= newNode();
      for (const value of facts.values) observe(r.node, value);
      bump(r.format, facts.format);
    } else {
      bump(r.format, bodyKind(content.mimeType, text, content.encoding));
    }
  }

  /** The values a request sends, for data flows: [target, value], target as path:2, query:q, form:x, part:x, body:$.a, header:x, cookie:x. */
  function requestTargets(request, url, post, postText, postParams, postValues) {
    const out = [];
    url.pathname.split('/').slice(1).forEach((segment, i) => out.push([`path:${i}`, decode(segment)]));
    for (const [name, value] of url.searchParams) out.push([`query:${name}`, value]);
    if ((postText || postParams) && post) {
      const type = baseMime(post.mimeType);
      // A form's fields from its text, or from its params when a HAR has no text of it.
      if (type === 'application/x-www-form-urlencoded' || (postParams && !postText && type !== 'multipart/form-data')) for (const [name, value] of postText ? new URLSearchParams(postText) : postParams.map((p) => [p.name, p.value])) out.push([`form:${name}`, value]);
      else if (type === 'multipart/form-data') for (const part of postParams ? postParams.map((p) => ({ name: p.name, fileName: p.fileName ?? null, text: p.value })) : multipartParts(postText, post.mimeType)) if (part.fileName === null) out.push([`part:${part.name}`, part.text]);
      for (const [path, value] of jsonLeaves(postValues)) out.push([`body:${path}`, value]);
    }
    for (const h of Array.isArray(request.headers) ? request.headers : []) {
      if (!isObject(h) || typeof h.name !== 'string') continue;
      const name = h.name.toLowerCase();
      if (name.startsWith(':') || name.startsWith('sec-') || STANDARD_HEADERS.has(name) || name.includes('x-netcapture-secret')) continue;
      out.push([`header:${name}`, h.value]);
    }
    for (const cookie of Array.isArray(request.cookies) ? request.cookies : []) if (isObject(cookie)) out.push([`cookie:${cookie.name}`, cookie.value]);
    return out.slice(0, LEAVES_MAX);
  }

  /** Compare the batch's requests with the responses before them, in time order. */
  function flushFlows() {
    const steps = [];
    for (const item of batch) {
      if (item.start !== null && item.targets.length && item.e) steps.push([item.start, 1, item]);
      if (item.end !== null && item.sources.length) steps.push([item.end - FLOW_SKEW_MS, 0, item]);
    }
    steps.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [t, kind, item] of steps) {
      expire(sources, t);
      if (kind === 0) {
        for (const [value, where] of item.sources) {
          const v = flowValue(value);
          if (v !== null) addSource(sources, v, `${item.source}\t${where}`, t);
        }
        continue;
      }
      const { e } = item;
      // The name of the operation a request performs is no value it was handed.
      const named = e.op ? e.op.replace(/^[a-z]+:/, '') : null;
      for (const [target, value] of item.targets) {
        const v = flowValue(value);
        if (v === null || v === named) continue;
        bump(e.carried, target);
        const found = sources.byValue.get(v);
        if (!found) continue;
        const from = new Set(found.filter((s) => s.t <= t && t - s.t <= FLOW_WINDOW_MS).map((s) => s.source));
        if (!from.size) continue;
        let flows = own(e.flows, target);
        if (!flows) flows = setOwn(e.flows, target, dict())[target];
        for (const source of from) bump(flows, source);
      }
    }
    batch = [];
  }

  function addChannel(entry, n, start, end) {
    const request = entry.request;
    const skeleton = skeletonOf(request.url, { rules, method: 'GET' });
    if (!skeleton) return;
    const type = String(entry._resourceType ?? '').toLowerCase();
    const kind = type === 'eventsource' || Array.isArray(entry._eventSourceMessages) || baseMime(entry.response?.content?.mimeType) === 'text/event-stream' ? 'eventsource' : 'websocket';
    const key = `${kind} ${skeleton.origin}${skeleton.path}`;
    let c = own(digest.channels, key);
    if (!c) c = setOwn(digest.channels, key, { kind, origin: skeleton.origin, skeleton: skeleton.path, opens: dict(), entries: 0, messages: dict(), query: dict(), evidence: [], first: null, last: null })[key];
    c.entries += 1;
    if (c.evidence.length < 3) c.evidence.push(n);
    else c.evidence[3] = n;
    // A channel's handshake and segments share its request id, and are
    // often in different seqs: where it was opened from is named by its id,
    // for the merge to count once.
    const id = `${entry._tabId ?? ''}|${entry._requestId ?? `n${n}`}`;
    if (!Object.hasOwn(c.opens, id) && Object.keys(c.opens).length < CHANNEL_IDS_MAX) {
      setOwn(c.opens, id, null);
      pending.push([key, 'c', entry._tabId ?? null, entry.pageref ?? null, start, id]);
    }
    try {
      for (const name of new Set(new URL(request.url).searchParams.keys())) bump(c.query, name);
    } catch {
      /* no query */
    }
    const seen = (t) => {
      if (t === null) return;
      c.first = c.first === null ? t : Math.min(c.first, t);
      c.last = c.last === null ? t : Math.max(c.last, t);
    };
    seen(start);
    seen(end);
    // A frame's time, when it is a time of day: on or after its channel began, but for the slack.
    const timeOf = (time) => (typeof time === 'number' && start !== null && time * 1000 >= start - FRAME_SLACK_MS ? time * 1000 : null);
    const frames = Array.isArray(entry._webSocketMessages) ? entry._webSocketMessages : [];
    for (const frame of frames) {
      if (!isObject(frame) || frame._dropped) continue;
      const dir = frame.type === 'send' ? 'send' : 'recv';
      const t = timeOf(frame.time);
      if (frame.opcode !== 1 && frame.opcode !== undefined) message(c, dir, 'binary', undefined, t);
      else message(c, dir, ...readMessage(frame.data), t);
    }
    for (const msg of Array.isArray(entry._eventSourceMessages) ? entry._eventSourceMessages : []) {
      if (!isObject(msg)) continue;
      const t = timeOf(msg.time);
      const parsed = typeof msg.data === 'string' && msg.data.length <= 1_000_000 ? parseBody(msg.data, 'application/json')?.values?.[0] : undefined;
      const name = typeof msg.eventName === 'string' && msg.eventName ? msg.eventName : 'message';
      message(c, 'recv', `event=${clip(name, 40)}`, parsed, t);
    }
  }

  /** A text frame's discriminator and payload: a JSON tag, socket.io's event, or json, or text. */
  function readMessage(data) {
    if (typeof data !== 'string' || data.length > 1_000_000) return ['text', undefined];
    const io = /^42\d*\[/.exec(data);
    if (io) {
      try {
        const list = JSON.parse(data.slice(io[0].length - 1));
        if (Array.isArray(list) && typeof list[0] === 'string') return [`event=${clip(list[0], 40)}`, list[1]];
      } catch {
        /* not socket.io */
      }
    }
    const parsed = parseBody(data, 'application/json')?.values?.[0];
    if (parsed === undefined) return ['text', undefined];
    if (isObject(parsed)) {
      for (const tag of MESSAGE_TAGS) {
        const value = own(parsed, tag);
        if (typeof value === 'string' && value && value.length <= 40 && !maskedValue(tag, '', value).masked) return [`${tag}=${value}`, parsed];
      }
    }
    return ['json', parsed];
  }

  function message(c, dir, disc, payload, t) {
    const key = `${dir} ${disc}`;
    let m = own(c.messages, key);
    if (!m) m = setOwn(c.messages, key, { dir, disc, n: 0, node: null, samples: [], first: null, last: null })[key];
    m.n += 1;
    if (t !== null && Number.isFinite(t)) {
      m.first = m.first === null ? t : Math.min(m.first, t);
      m.last = m.last === null ? t : Math.max(m.last, t);
    }
    if (payload === undefined) return;
    m.node ??= newNode();
    observe(m.node, payload);
    if (m.samples.length < 2) {
      const sample = clip(JSON.stringify(maskedCopy(payload)), 80);
      if (!m.samples.includes(sample)) m.samples.push(sample);
    }
  }

  function addPage(page) {
    if (!isObject(page) || typeof page.id !== 'string') return;
    if (typeof page.startedDateTime === 'string') pageStarts.set(page.id, page.startedDateTime);
    if (typeof page.title === 'string' && /^https?:\/\//.test(page.title)) pageTitles.set(page.id, screenSkeleton(page.title, { rules, method: 'GET' }));
    screens.page(page);
  }

  const events = [];
  function addEvent(event) {
    screens.event(event);
    if (!isObject(event) || event.kind !== 'navigate' || typeof event.url !== 'string' || typeof event.t !== 'number') return;
    const screen = screenSkeleton(event.url, { rules, method: 'GET' });
    if (screen) events.push({ tab: String(event.tab ?? ''), t: event.t, screen, page: typeof event.page === 'string' ? event.page : null });
  }

  /**
   * Where a request of `tab`, filed under `page`, that started at `start`
   * was made from: { screen } by its tab's route, { page } for the merge to
   * file by the page's document, or null for none (a worker's).
   */
  function screenOf(tab, page, start) {
    const list = tab === null ? null : routes.get(String(tab));
    if (list && start !== null) {
      let best = null;
      for (const route of list) if (route.t <= start + SKEW_MS && (!best || route.t >= best.t)) best = route;
      if (best && (!page || !best.page || best.page === page)) return { screen: best.screen };
    }
    if (page) return { page };
    return list?.length ? { screen: list.at(-1).screen } : null;
  }

  function finish() {
    flushFlows();
    events.sort((a, b) => a.t - b.t);
    for (const event of events) {
      if (!routes.has(event.tab)) routes.set(event.tab, []);
      routes.get(event.tab).push(event);
    }
    for (const [key, type, tab, page, start, id] of pending) {
      const where = screenOf(tab, page, start);
      if (type === 'c') {
        setOwn(digest.channels[key].opens, id, where?.screen ? { screen: where.screen } : where?.page ? { page: where.page } : null);
        continue;
      }
      const fact = digest.endpoints[key];
      if (where?.screen) bump(fact.screens, where.screen);
      else if (where?.page) bump(fact.pagerefs, where.page);
      else fact.background += 1;
    }
    for (const [page, screen] of pageTitles) if (!pageDocs.has(page)) setOwn(digest.pages, page, screen);
    for (const [page, screen] of pageDocs) setOwn(digest.pages, page, screen);
    const seen = screens.finish();
    digest.screens = seen.screens;
    digest.activity = seen.activity;
    const next = { routes: {}, screens: seen.state };
    for (const [tab, list] of routes) if (list.length) next.routes[tab] = list.at(-1);
    return { digest, state: next };
  }

  return { addEntry, addPage, addEvent, prime, finish };
}


/** `value`, parsed JSON, with what mask.mjs masks replaced, as a channel's samples show it. */
function maskedCopy(value, name = '', parent = '', depth = 0) {
  if (depth > 12) return '…';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => maskedCopy(v, name, parent, depth + 1));
  if (isObject(value)) {
    const out = dict();
    for (const key of Object.keys(value).slice(0, 50)) setOwn(out, key, maskedCopy(value[key], key, name, depth + 1));
    return out;
  }
  return maskedValue(name, parent, value).value;
}

/**
 * Add the response values of `entries`, of a seq read again for them, to
 * `sources`, for the data flows of the seqs after it, without digesting
 * them.
 */
export function primeSources(sources, entries, rules) {
  const digester = createDigester({ rules, sources });
  for (const entry of entries) digester.prime(entry);
  digester.finish();
}
