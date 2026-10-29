// What `netcapture timeline` reads of a capture: its page activity and its
// requests in one list, in time, each request listed under the last action
// of its tab that it started after. Shared by the CLI and, later, the web
// UI's Timeline tab, so that both order, nest and label alike; pure, with no
// I/O and no dependencies (cli/tests/timeline.test.mjs).
//
// It reads the rows the server gives, event rows (view=events) and index
// rows (view=index), and fetches no entry: the joins are those of
// docs/events.md (tab, frame, page, req), which a server with the events
// feature puts on index rows.
//
// Attribution is read here, when a capture is read, and is not a recorded
// fact. A request is listed under the latest trigger of its tab and its page
// whose window [from, min(next trigger, t + 10 s)) contains its start. A
// trigger's page is the HAR page shown when it happened, as a request's is
// its pageref: a navigation's is the page it loaded, which the tab's
// requests are filed under from its commit on, after the document's
// response. So an action on a page still shown while a slow server answers
// takes none of the next page's requests, and the page's last requests,
// sent before the commit, are not the navigation's. A trigger is an
// action (TRIGGERS), whose window opens 20 ms before it, for the skew
// between the page's clock and the network's; a scroll takes XHR and fetch
// only, and none when it is a text field's, which typing scrolls as its
// caret moves. Or it is a navigation that loaded a document, whose window
// opens at its document request, on the network's own clock, and which ends
// the window of the action before it on that page, so that the requests of
// a new page are listed with it. That says a request started after, never
// that it was caused by. Three things are recorded facts, and say so: a
// navigation's document request (its `req`, the last hop of a redirect),
// listed under it as `exact`, the request a browser's message is about
// (a `log` event's `req`), listed under it as `exact` too, and the values a
// request carries (`link` events), which make it `likely`. Otherwise a score only decides whether a
// request is shown, `likely`, or folded into "+N background", `nearby`:
//
//   method other than GET, HEAD or OPTIONS     +3
//   document, XHR, fetch, EventSource, WebSocket   +2
//   same frame as the action                  +2   (an action, not a navigation)
//   initiator script (a live channel's always)  +1
//   started within 100 ms of the action        +1   (an action, not a navigation)
//   image, font, stylesheet, media, ping, manifest -2
//   polling: the same method, URL without its query and operation at
//   least 3 times in the 30 s before, in its tab   -3
//
// A score of 3 is likely, but for a poll that a timer could have sent: one
// is likely by its score only when it started within 100 ms of the action
// it is listed under, in its frame, as a request a person repeats does (a
// "Load more" clicked again); otherwise a page's POST poll, which scores
// 3 + 2 + 1 - 3, would be listed after every action and page load. Only a
// script opens a WebSocket or an EventSource, and Chrome names no initiator
// for a WebSocket, nor a frame: a live channel counts as a script's. A
// service worker's request that carries no value is background, whatever
// its score. A request listed under nothing, before the first action, more
// than 10 s after the last or in a tab without any, is shown with a score of
// 2 (a document, an XHR or a fetch) and has no label. Index rows do not
// carry `_methodOverride` or `_prerender`: a POST with `_method` scores as
// the POST it is, and Chrome prerenders nothing in a tab being recorded
// (docs/extension.md, Limitations).
//
// A live channel's entries, its handshake and segments, are one request in
// the place of its first: the index rows of one tab, request id and type
// WebSocket or EventSource. A socket recorded as one entry, without a request
// id, as release 1.0 and other tools record one, is a channel of its own.
// Its frames come from its entries, which the command fetches for --frames
// on (channelsOf(), withFrames()), and are placed in time when their times
// are times of day: release 1.0.0 recorded Chrome's monotonic clock, seconds
// since the computer started.
//
// Every string here came from a page, a server or another client, and is
// printed as cli/lib/events.mjs prints such strings: quoted, escaped and
// clipped unless it is plain.

import { NAME_CHARS, TEXT_CHARS, ascii, clock, describe, idsOf, plain, quote, token } from './lib/events.mjs';
import { hopOf, linksRecorded } from './lib/fields.mjs';

/** The skew allowed between an event's clock and a request's, and how long after an action its window runs. */
export const SKEW_MS = 20;
export const WINDOW_MS = 10_000;
/** A request started this soon after an action scores for it. */
export const QUICK_MS = 100;
/** How long before its channel began a frame's time can be and be a time of day still: an earlier one is on another clock. */
const FRAME_SLACK_MS = 60_000;
/** How far back polling is looked for, and how many requests before make one a poll. */
export const POLL_MS = 30_000;
export const POLL_COUNT = 3;
/** The lines `timeline` prints unless --limit says otherwise. */
export const DEFAULT_LIMIT = 200;

/** The kinds of event a request is listed under (docs/events.md): the actions. A scroll takes only XHR and fetch. */
export const TRIGGERS = Object.freeze(['click', 'submit', 'key', 'input', 'file', 'drag', 'dialog', 'scroll']);

/** The kinds of event only a capture that recorded page activity holds: the actions, navigations, tabs and marks. */
export const ACTIVITY = Object.freeze([...TRIGGERS, 'navigate', 'tab', 'mark']);

/**
 * Whether a capture recorded page activity, which is what attribution says
 * something of: by its policy (`capture` as view=index gives it), Actions
 * on and not turned off; or, as on a server that keeps events but no
 * policy, by any event of the Actions stream in any tab of `events`
 * (view=events rows), not a session, a gap or a link, which a capture
 * recorded Network only can hold too.
 */
export function activityRecorded(capture, events) {
  return linksRecorded(capture) || (Array.isArray(events) && events.some((row) => isObject(row) && ACTIVITY.includes(row.kind)));
}

// Resource types in lower case, as a request's is compared (newRequest()):
// Chrome's protocol names them WebSocket and XHR, and a HAR DevTools saves,
// which `import` stores as it is, websocket and xhr.
const CHANNEL_TYPES = new Set(['websocket', 'eventsource']);
const API_TYPES = new Set(['document', 'xhr', 'fetch', 'eventsource', 'websocket']);
const STATIC_TYPES = new Set(['image', 'font', 'stylesheet', 'media', 'ping', 'manifest']);
const SCROLL_TYPES = new Set(['xhr', 'fetch']);
/** The roles of fields a person types into, whose own scroll, as the caret moves, is no scroll of the page's content. */
const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
/** Methods that ask for what is there, as a page's loads do: no score for them. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
/** The score from which a request listed under an action is likely, and from which one listed under nothing is shown. */
const LIKELY = 3;
const SHOWN_ALONE = 2;
/** The widest the URL column of a block is padded to, and how many carried values a line names. */
const URL_COLUMN = 48;
const CARRIES_SHOWN = 5;

const str = (v) => typeof v === 'string' && v !== '';
const num = (v) => typeof v === 'number' && Number.isFinite(v);
/** The most a Date holds either side of the epoch, in ms: a time beyond it is no time. */
const DATE_MS = 8.64e15;
/** `v` when it is a time, in ms since the epoch, that a Date can hold; null otherwise, as a number another client wrote out of range. */
const timeOf = (v) => (num(v) && Math.abs(v) <= DATE_MS ? v : null);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A tab, a frame or a request id as a key: as a string, or null for none. */
const key = (v) => (v === undefined || v === null ? null : String(v));
const reqKey = (tab, req) => JSON.stringify([key(tab), req]);
/** When `at` (an ISO time) is, in ms since the epoch, or null. */
const when = (at) => {
  const ms = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Whether the event row `event` and the index row `row` are of one page, as
 * far as they say: a row or an event without a `page` is of any.
 */
const samePage = (event, row) => !str(event.page) || !str(row.page) || event.page === row.page;

/** A navigation that loaded a document, or showed one: what the requests of a new page are listed under. */
const isLoad = (row) => row.kind === 'navigate' && row.how !== 'same-document';

/**
 * Whether the event row `row` is one a request can be listed under, for a
 * request of `type` (in lower case). A scroll takes XHR and fetch only, and none when it is
 * a text field's, which typing in it scrolls as its caret moves.
 */
const takes = (row, type) =>
  row.kind === 'scroll' ? SCROLL_TYPES.has(type) && !TEXT_ROLES.has(row.role) : TRIGGERS.includes(row.kind) || isLoad(row);

/**
 * The index of the last of `sorted` (by t) whose window opens (`from`) at
 * or before `start` and that `ok` takes, or -1. A window opens at most
 * SKEW_MS before its event, so none of those after the last whose t is
 * within SKEW_MS of `start` can.
 */
function lastBefore(sorted, start, ok) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid].t - SKEW_MS <= start) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) if (sorted[i].from <= start && ok(sorted[i])) return i;
  return -1;
}

/** `a` before `b`: by time, a time that is no number last, then by `rank` (events first in a tie), then by n. */
const byTime = (a, b) => (a.t ?? Infinity) - (b.t ?? Infinity) || a.rank - b.rank || a.n - b.n;

/** The request an index row starts, or the channel it joins; `type` its resource type in lower case, or '' for none. */
function newRequest(row) {
  const start = when(row.at);
  const type = str(row.type) ? row.type.toLowerCase() : '';
  return {
    r: row.n,
    rows: [row.n],
    row,
    type,
    start,
    ms: num(row.ms) ? row.ms : 0,
    channel: CHANNEL_TYPES.has(type),
    links: [],
    exact: null,
    anchor: null,
    offset: null,
    score: 0,
    polling: 0,
    label: null,
    background: false,
  };
}

/** A channel's start and time, from the first of its entries to the end of the last. */
function spanChannel(request, rows) {
  let start = null;
  let end = null;
  for (const row of rows) {
    const s = when(row.at);
    if (s === null) continue;
    const e = s + (num(row.ms) ? Math.max(0, row.ms) : 0);
    if (start === null || s < start) start = s;
    if (end === null || e > end) end = e;
  }
  request.start = start;
  request.ms = start === null ? 0 : end - start;
}

/**
 * The requests of `rows` (view=index rows), a live channel's entries as one
 * in the place of its first, with { r, rows, row, start, ms, ... }: r is the
 * n of its first row, rows the n of every row joined. A channel's entries
 * share a request id; one without is a channel of one entry.
 */
function requestsOf(rows) {
  const list = [];
  const channels = new Map();
  for (const row of rows) {
    if (!isObject(row) || !Number.isSafeInteger(row.n)) continue;
    const request = newRequest(row);
    if (request.channel && str(row.req)) {
      const id = JSON.stringify([key(row.tab), row.req, request.type]);
      const known = channels.get(id);
      if (known) {
        known.rows.push(row.n);
        known.joined.push(row);
        continue;
      }
      request.joined = [row];
      channels.set(id, request);
    }
    list.push(request);
  }
  for (const request of channels.values()) {
    spanChannel(request, request.joined);
    delete request.joined;
  }
  return list;
}

/** For each request, how many of its tab's with the same method, URL without its query and operation began in the POLL_MS before it. */
function countPolls(requests) {
  const seen = new Map();
  const sorted = requests.filter((q) => q.start !== null && !q.channel).sort((a, b) => a.start - b.start || a.r - b.r);
  for (const request of sorted) {
    const { row } = request;
    const url = typeof row.url === 'string' ? row.url.split(/[?#]/)[0] : '';
    const id = JSON.stringify([key(row.tab), String(row.method ?? ''), url, key(row.op)]);
    const starts = seen.get(id) ?? [];
    while (starts.length && starts[0] < request.start - POLL_MS) starts.shift();
    request.polling = starts.length;
    starts.push(request.start);
    seen.set(id, starts);
  }
}

/** What a request scores for itself, and with `action`, the event row of the action it is listed under, for that. */
function scoreOf(request, action) {
  const { row } = request;
  const method = String(row.method ?? '').toUpperCase();
  let score = 0;
  if (method && !READ_METHODS.has(method)) score += 3;
  if (API_TYPES.has(request.type)) score += 2;
  // Only a script opens a live channel, though Chrome names no initiator for a WebSocket.
  if (row.initiator === 'script' || request.channel) score += 1;
  if (STATIC_TYPES.has(request.type)) score -= 2;
  if (request.polling >= POLL_COUNT) score -= 3;
  if (action) {
    if (str(row.frame) && row.frame === action.frame) score += 2;
    if (request.offset !== null && request.offset <= QUICK_MS) score += 1;
  }
  return score;
}

/**
 * The timeline of a capture: its event rows (view=events) and index rows
 * (view=index), with `tab` only those of one tab. Returns { items,
 * requests, byRow, ids, events, first }: `items` in time, each
 * { type: 'event', t, e, row, requests } with the requests listed under it,
 * or { type: 'request', t, request } for one listed under nothing; `byRow`
 * maps every row's n to its request, a channel's segments to the channel;
 * `ids` event ids to their n; `first` the earliest time in it.
 */
export function buildTimeline(events, rows, { tab = null } = {}) {
  const inTab = (v) => tab === null || key(v) === String(tab);
  const eventRows = (Array.isArray(events) ? events : []).filter((r) => isObject(r) && str(r.kind) && Number.isSafeInteger(r.n) && inTab(r.tab));
  const ids = idsOf(eventRows);
  const requests = requestsOf((Array.isArray(rows) ? rows : []).filter((r) => isObject(r) && inTab(r.tab)));
  const byRow = new Map();
  for (const request of requests) for (const n of request.rows) byRow.set(n, request);

  // The requests of each request id, by tab, in time: a redirect's hops share one.
  const byReq = new Map();
  const byReqAnyTab = new Map();
  for (const request of requests) {
    if (!str(request.row.req)) continue;
    for (const [map, k] of [[byReq, reqKey(request.row.tab, request.row.req)], [byReqAnyTab, request.row.req]]) {
      if (map.has(k)) map.get(k).push(request);
      else map.set(k, [request]);
    }
  }
  for (const map of [byReq, byReqAnyTab]) for (const hops of map.values()) hops.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) || a.r - b.r);

  const items = [];
  const anchors = new Map();
  for (const row of eventRows) {
    if (row.kind === 'link') continue;
    const t = timeOf(row.t);
    const item = { type: 'event', t, from: t === null ? null : t - SKEW_MS, rank: 0, n: row.n, e: row.n, row, requests: [] };
    items.push(item);
    if (key(row.tab) !== null && item.t !== null && (TRIGGERS.includes(row.kind) || isLoad(row))) {
      const list = anchors.get(key(row.tab)) ?? [];
      list.push(item);
      anchors.set(key(row.tab), list);
    }
  }
  for (const list of anchors.values()) list.sort(byTime);

  // Recorded facts: the values a request carries, on the hop each went in,
  // and the document request of each navigation, from its start on.
  for (const link of eventRows) {
    if (link.kind !== 'link' || !str(link.req) || !str(link.at)) continue;
    const hops = key(link.tab) === null ? byReqAnyTab.get(link.req) : byReq.get(reqKey(link.tab, link.req));
    if (!hops?.length) continue;
    const hop = hopOf(hops.map((q) => q.row), link.at);
    const request = hops.find((q) => q.row === hop) ?? hops[0];
    request.links.push({ link, e: str(link.e) && ids.has(link.e) ? ids.get(link.e) : null });
  }
  // A navigation names its document by its request id, which the hops of a
  // redirect share; the document is the last of them, which the navigation
  // is placed at (docs/events.md). Its window opens there, on the network's
  // own clock, with no skew before it: an earlier hop, as a form's POST that
  // was redirected, is listed under what it started after.
  for (const item of items) {
    const nav = item.row;
    if (nav.kind !== 'navigate' || !str(nav.req) || item.t === null) continue;
    const document = (byReq.get(reqKey(nav.tab, nav.req)) ?? []).filter((q) => q.start !== null).at(-1);
    if (!document || document.exact) continue;
    document.exact = 'navigation';
    document.anchor = item;
    item.from = Math.min(document.start, item.t);
  }
  // A browser's message names the request it is about by its id too (a
  // failure, a block): the last hop of it, listed under the message, unless
  // it is a navigation's document already.
  for (const item of items) {
    const log = item.row;
    if (log.kind !== 'log' || !str(log.req) || item.t === null) continue;
    const request = (byReq.get(reqKey(log.tab, log.req)) ?? []).filter((q) => q.start !== null).at(-1);
    if (!request || request.exact) continue;
    request.exact = 'log';
    request.anchor = item;
  }

  countPolls(requests);
  for (const request of requests) {
    const { row } = request;
    if (!request.anchor && request.start !== null) {
      const list = anchors.get(key(row.tab)) ?? [];
      const i = lastBefore(list, request.start, (item) => takes(item.row, request.type) && samePage(item.row, row));
      if (i !== -1 && request.start < list[i].t + WINDOW_MS) request.anchor = list[i];
    }
    const anchor = request.anchor;
    // In whole milliseconds, as an entry's start is kept: an event's time
    // has Chrome's fraction, which the lines' clock leaves out too.
    if (anchor && request.start !== null) request.offset = Math.round(request.start - Math.floor(anchor.t)) || 0;
    const action = anchor && TRIGGERS.includes(anchor.row.kind) ? anchor.row : null;
    request.score = scoreOf(request, action);
    request.background = row.target === 'service_worker' && !request.links.length;
    const polled = request.polling >= POLL_COUNT;
    // A poll that follows an action closely, in its frame, as a person's repeated request does.
    const prompt = action !== null && str(row.frame) && row.frame === action.frame && request.offset !== null && request.offset <= QUICK_MS;
    if (request.exact) request.label = 'exact';
    else if (request.background) request.label = 'background';
    else if (anchor) request.label = request.links.length || (request.score >= LIKELY && (!polled || prompt)) ? 'likely' : 'nearby';
    else request.label = null;
    request.shown =
      request.label === 'exact' || request.label === 'likely' || (!anchor && !request.background && (request.links.length > 0 || (request.score >= SHOWN_ALONE && !polled)));
    if (anchor) anchor.requests.push(request);
    else items.push({ type: 'request', t: request.start, rank: 1, n: request.r, request });
  }
  for (const item of items) if (item.type === 'event') item.requests.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity) || a.r - b.r);
  items.sort(byTime);
  // The earliest time, by a loop: a capture can hold more items than a call takes arguments.
  let first = null;
  for (const item of items) if (item.t !== null && (first === null || item.t < first)) first = item.t;
  return { items, requests, byRow, ids, events: eventRows, first };
}

/** The live channels of a timeline, each { request, rows }: the n of its entries, for the command to fetch and join for --frames on. */
export function channelsOf(timeline) {
  return timeline.requests.filter((q) => q.channel).map((request) => ({ request, rows: [...request.rows] }));
}

/**
 * `timeline` with the frames of its live channels as items of their own, in
 * time: `joined` maps a channel's r to its entry, its entries joined
 * (cli/lib/normalise.mjs joinChannel()) or the one entry it is. A frame is
 * numbered by its place among the channel's, as value links count them
 * (`ws:<i>`), a frame an upload left out included. A frame is placed by its
 * time when that is a time of day, from FRAME_SLACK_MS before its channel
 * began; those that are not, as release 1.0.0 recorded them, are counted on
 * one item of the channel's, { type: 'untimed', count }, in its place.
 */
export function withFrames(timeline, joined) {
  const items = [...timeline.items];
  for (const [r, entry] of joined) {
    const request = timeline.byRow.get(r);
    if (!request || !isObject(entry)) continue;
    const ws = Array.isArray(entry._webSocketMessages);
    const frames = ws ? entry._webSocketMessages : Array.isArray(entry._eventSourceMessages) ? entry._eventSourceMessages : [];
    const channel = ws ? 'ws' : 'sse';
    let untimed = 0;
    frames.forEach((frame, i) => {
      if (!isObject(frame) || frame._dropped) return;
      const t = num(frame.time) ? timeOf(frame.time * 1000) : null;
      if (t === null || request.start === null || t < request.start - FRAME_SLACK_MS) {
        untimed += 1;
        return;
      }
      items.push({ type: 'frame', t, rank: 2, n: request.r, i, request, frame, channel });
    });
    if (untimed) items.push({ type: 'untimed', t: request.start, rank: 2, n: request.r, i: -1, request, count: untimed, channel });
  }
  items.sort((a, b) => byTime(a, b) || (a.i ?? 0) - (b.i ?? 0));
  return { ...timeline, items };
}

// --- lines ----------------------------------------------------------------------

/** The origin of a page's URL, for a request of the same origin to be printed by its path; null for one that is not http(s). */
function originOf(url) {
  if (!str(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * A request's URL, by its path when it is of `origin`, and its operation. A
 * path that begins with `//` is the page's to choose, and would read as a URL
 * of the host after it: such a URL is printed whole.
 */
function urlText(row, origin) {
  const url = typeof row.url === 'string' ? row.url : '';
  const shown = origin && url.startsWith(`${origin}/`) && !url.startsWith(`${origin}//`) ? url.slice(origin.length) : url;
  const op = str(row.op) ? `  ${plain(row.op, NAME_CHARS)}` : '';
  return `${url ? plain(shown, TEXT_CHARS) : '""'}${op}`;
}

/** The values a request carries, as facts: the event each was entered in, where it went and how. */
function carriesText(links) {
  if (!links.length) return null;
  const said = links.slice(0, CARRIES_SHOWN).map(({ link, e }) => {
    const how = str(link.match) && link.match !== 'exact' ? ` (${token(link.match)})` : '';
    const masked = str(link.masked) ? ` <masked ${token(link.masked)}>` : '';
    return `${e !== null ? `e${e}` : 'e?'} ${plain(link.at)}${how}${masked}`;
  });
  const more = links.length > CARRIES_SHOWN ? `, +${links.length - CARRIES_SHOWN} more` : '';
  return `carries ${said.join(', ')}${more}`;
}

/** What a request line says after its URL: its type, label, whether it polls, what it carries, how many entries it joins, its error. */
function notesOf(request) {
  const notes = [request.type ? token(request.type) : null];
  notes.push(request.label === 'exact' ? `exact: ${request.exact}` : request.label);
  if (request.polling >= POLL_COUNT && request.label !== 'exact') notes.push('polling');
  notes.push(carriesText(request.links));
  if (request.rows.length > 1) notes.push(`${request.rows.length} entries`);
  const text = notes.filter(Boolean).join(' · ');
  const error = str(request.row.error) ? `✗ ${ascii(request.row.error, TEXT_CHARS, { spaces: true })}` : '';
  return [text, error].filter(Boolean).join('  ');
}

/** The types of folded requests, most first: "2 fetch, 1 image". */
function typesOf(requests) {
  const counts = new Map();
  for (const request of requests) {
    const name = request.type || 'other';
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Which way a frame went: sent by the page, received, or an error Chrome reported on the socket (Network.webSocketFrameError). */
const dirOf = (frame) => (frame.type === 'send' ? 'send' : frame.type === 'error' ? 'error' : 'recv');

/** What a frame says: a text frame quoted, a binary one by its size, an event stream's message with its event's name. */
function frameText(item) {
  const { frame } = item;
  const parts = [];
  if (item.channel === 'sse' && str(frame.eventName)) parts.push(`event ${quote(frame.eventName)}`);
  if (frame.opcode === 2) {
    const bytes = num(frame._bytes) ? frame._bytes : typeof frame.data === 'string' ? Math.floor((frame.data.replace(/=+$/, '').length * 3) / 4) : 0;
    parts.push(`<binary ${bytes} bytes>`);
  } else {
    parts.push(quote(frame.data ?? '', TEXT_CHARS));
  }
  if (frame._truncated) parts.push(`(truncated${num(frame._bytes) ? `, ${frame._bytes} bytes` : ''})`);
  return parts.join('  ');
}

/**
 * The lines of `timeline`: each { text, type, depth, block, bt, t, item }
 * and, for a line of a request, `request`, of the folded ones `folded`.
 * `type` is event, request, background, frame or untimed (the frames of a
 * channel that have no time of day); `depth` 1 for a line listed under the
 * event of its block (`block`, whose time is `bt`).
 *
 * `requests` is api (the default: requests shown, the others folded into
 * "+N background"), all (every request, with its label) or none. `force`
 * holds the r of requests shown whatever their score. `from` and `to`, as
 * selectLines() takes them, close a run of folded requests listed under
 * nothing where it crosses one, so that each run began, as each of its
 * requests did, within them or without, and selectLines() keeps every
 * request listed under nothing that began between them.
 */
export function timelineLines(timeline, { requests = 'api', force = null, from = null, to = null } = {}) {
  const tabs = new Set();
  let widest = 4;
  for (const item of timeline.items) {
    if (item.type === 'event') {
      if (key(item.row.tab) !== null) tabs.add(key(item.row.tab));
      widest = Math.max(widest, `e${item.e}`.length);
    }
  }
  for (const request of timeline.requests) {
    if (key(request.row.tab) !== null) tabs.add(key(request.row.tab));
    widest = Math.max(widest, `r${request.r}`.length);
  }
  const tabbed = tabs.size > 1;
  const tabLabel = (tab) => (key(tab) === null ? '' : `tab ${token(tab, 20)}`);
  const tabWidth = tabbed ? [...tabs].reduce((most, tab) => Math.max(most, tabLabel(tab).length), 0) + 2 : 0;
  const tabColumn = (tab) => (tabbed ? tabLabel(tab).padEnd(tabWidth) : '');
  const indent = ' '.repeat(12 + 2 + widest + 2 + tabWidth);
  const head = (t, ref, tab) => `${clock(t)}  ${ref.padEnd(widest)}  ${tabColumn(tab)}`;
  const shown = (request) => requests === 'all' || (requests === 'api' && (request.shown || force?.has(request.r)));
  const status = (row) => token(row.status ?? '---', 16).padEnd(3);
  const method = (row) => token(row.method ?? '?', 16).padEnd(6);

  const lines = [];
  let block = -1;
  let bt = null;
  const push = (line) => lines.push({ block, bt, ...line });
  const fold = (folded, t, tab, depth, item) => {
    if (!folded.length) return;
    const types = typesOf(folded)
      .map(([name, count]) => `${count} ${token(name)}`)
      .join(', ');
    const text = `+${folded.length} background (${types})`;
    push({ text: depth ? `${indent}${text}` : `${head(t, '', tab)}${text}`, type: 'background', depth, t, item, folded });
  };

  // Requests listed under nothing that fold, one line for each run of them,
  // a run of one tab and of one side of `from` and of `to`.
  const sideOf = (t) => (t === null ? -1 : from !== null && t < from ? 0 : to !== null && t >= to ? 2 : 1);
  let alone = [];
  const flush = () => {
    if (!alone.length) return;
    block += 1;
    bt = alone[0].start;
    fold(alone, alone[0].start, alone[0].row.tab, 0, null);
    alone = [];
  };

  for (const item of timeline.items) {
    if (item.type === 'request') {
      const { request } = item;
      if (requests === 'none') continue;
      if (!shown(request)) {
        if (alone.length && (key(alone[0].row.tab) !== key(request.row.tab) || sideOf(alone[0].start) !== sideOf(request.start))) flush();
        alone.push(request);
        continue;
      }
      flush();
      block += 1;
      bt = item.t;
      const notes = notesOf(request);
      const text = `${head(item.t, `r${request.r}`, request.row.tab)}${status(request.row)} ${method(request.row)} ${urlText(request.row, null)}${notes ? `  ${notes}` : ''}`;
      push({ text: text.trimEnd(), type: 'request', depth: 0, t: item.t, item, request });
      continue;
    }
    flush();
    block += 1;
    bt = item.t;
    if (item.type === 'frame') {
      const kind = `${item.channel} ${dirOf(item.frame)}`;
      push({ text: `${head(item.t, `r${item.request.r}#${item.i}`, item.request.row.tab)}${kind.padEnd(9)} ${frameText(item)}`.trimEnd(), type: 'frame', depth: 0, t: item.t, item });
      continue;
    }
    if (item.type === 'untimed') {
      const said = `${item.count} ${item.count === 1 ? 'frame' : 'frames'} with no wall-clock time, not placed`;
      push({ text: `${head(item.t, `r${item.request.r}`, item.request.row.tab)}${item.channel.padEnd(9)} ${said}`, type: 'untimed', depth: 0, t: item.t, item });
      continue;
    }
    const said = describe(item.row, timeline.ids);
    const kind = token(item.row.kind);
    push({ text: `${head(item.t, `e${item.e}`, item.row.tab)}${kind.padEnd(9)}${said ? ` ${said}` : ''}`.trimEnd(), type: 'event', depth: 0, t: item.t, item });
    if (requests === 'none') continue;
    const listed = item.requests.filter(shown);
    const folded = item.requests.filter((q) => !shown(q));
    const origin = originOf(item.row.url);
    const urls = listed.map((q) => urlText(q.row, origin));
    const width = Math.min(URL_COLUMN, urls.reduce((most, u) => Math.max(most, u.length), 0));
    const offsets = listed.map((q) => (q.offset === null ? '' : `${q.offset < 0 ? '-' : '+'}${Math.abs(q.offset)}ms`));
    listed.forEach((request, i) => {
      const notes = notesOf(request);
      const text = `${indent}${`r${request.r}`.padEnd(widest)}  ${status(request.row)} ${method(request.row)} ${urls[i].padEnd(width)}  ${offsets[i].padStart(7)}  ${notes}`;
      push({ text: text.trimEnd(), type: 'request', depth: 1, t: request.start, item, request });
    });
    fold(folded, folded[0]?.start ?? null, item.row.tab, 1, item);
  }
  flush();
  return lines;
}

// --- choosing lines -------------------------------------------------------------

/** Whether `pool[i]` is the first line of its block. */
const begins = (pool, i) => i === 0 || pool[i].block !== pool[i - 1].block;

/** The latest time a line's block began a request at: a run of requests listed under nothing, its last; any other block, its own time. */
function lastOf(line) {
  if (!line) return null;
  if (line.depth !== 0 || !line.folded) return line.bt;
  let last = line.bt;
  for (const q of line.folded) if (q.start !== null && (last === null || q.start > last)) last = q.start;
  return last;
}

/** The reference --around takes for a line that begins a block: e<n>, r<n>, the first of a run's r<n>, or a frame's r<n>#<i>. */
function refOf(line) {
  if (line.type === 'event') return `e${line.item.e}`;
  if (line.type === 'frame') return `r${line.item.request.r}#${line.item.i}`;
  if (line.type === 'background') return `r${line.folded[0].r}`;
  return `r${line.request.r}`;
}

/**
 * Where a page of `pool` that runs from `start` to `end` ends, and how to
 * read on from it, so that the next page begins where it ended: { end,
 * next, around }. `next` is the time --from takes to go on, when every line
 * printed began before its millisecond; `around` otherwise the reference
 * --around takes, at the first line left out. A page ends at a block's first
 * line: without --around (`target` null), it ends before a block that it
 * would cut and that the next page holds whole, and before a millisecond of
 * blocks that it would cut; a block's last line, a fold, or a channel's
 * line of frames not placed, is taken in beyond the limit.
 */
function readOn(pool, start, end, target, limit) {
  const floor = Math.max(start, target ?? start);
  let at = end;
  for (;;) {
    if (at >= pool.length) return { end: at, next: null, around: null };
    const line = pool[at];
    if (!begins(pool, at)) {
      let first = at;
      while (!begins(pool, first)) first -= 1;
      let last = at;
      while (last + 1 < pool.length && !begins(pool, last + 1)) last += 1;
      if (target === null && first > floor && last - first < limit) {
        at = first;
        continue;
      }
      if (at === last && line.type === 'background') {
        at += 1;
        continue;
      }
      return { end: at, next: null, around: `r${line.request.r}` };
    }
    if (line.type === 'untimed') {
      at += 1;
      continue;
    }
    // --from takes a time to the millisecond, and keeps every block that began in it.
    const ms = line.bt === null ? null : Math.floor(line.bt);
    const exact = (i) => i === 0 || (lastOf(pool[i - 1]) !== null && lastOf(pool[i - 1]) < Math.floor(pool[i].bt));
    if (ms !== null && exact(at)) return { end: at, next: line.bt, around: null };
    if (ms !== null) {
      let j = at;
      for (;;) {
        let p = j - 1;
        while (p > 0 && !begins(pool, p)) p -= 1;
        if (p <= floor || pool[p].bt === null || pool[p].bt < ms) break;
        j = p;
      }
      if (j < at && exact(j)) return { end: j, next: pool[j].bt, around: null };
    }
    return { end: at, next: null, around: refOf(line) };
  }
}

/**
 * The lines `timeline` prints of `lines` (timelineLines()): those of the
 * blocks that began between `from` and `to` (ms, `to` exclusive), those
 * `grep` (a case-insensitive regular expression) finds, with the line each
 * is listed under, or all of a block whose first line it finds; then
 * `limit` of them (0 for all), from the first, or with `around`
 * (findRef()) from a quarter of the limit before its line, or the first
 * line at or after its time. A request line is never given without the
 * line it is listed under, which comes first, beyond the limit when it must.
 * Returns { lines, total, next, around, span }: `total` the lines there
 * were to choose from; `next` the time --from takes to read on, or `around`
 * the reference --around takes, when lines are left out after (readOn());
 * `span` { from, to } the time such a page shows when lines placed in time
 * are put among these, as frames are, which the frames of a page are all
 * within: from the block before the one it begins in (or the `from` asked
 * for), as a frame after that block can come first, to the first block it
 * would not reach (null for none).
 */
export function selectLines(lines, { from = null, to = null, grep = null, around = null, limit = DEFAULT_LIMIT } = {}) {
  let pool = lines.filter((line) => (from === null || (line.bt !== null && line.bt >= from)) && (to === null || (line.bt !== null && line.bt < to)));
  if (grep) {
    const re = grep instanceof RegExp ? grep : new RegExp(grep, 'i');
    const blocks = new Map();
    for (const line of pool) {
      if (!blocks.has(line.block)) blocks.set(line.block, []);
      blocks.get(line.block).push(line);
    }
    pool = [];
    for (const block of blocks.values()) {
      if (re.test(block[0].text)) pool.push(...block);
      else {
        const found = block.slice(1).filter((line) => re.test(line.text));
        if (found.length) pool.push(block[0], ...found);
      }
    }
  }
  const total = pool.length;
  let start = 0;
  let target = null;
  if (around && limit > 0) {
    const matches = (line) => {
      if (around.kind === 'e') return line.type === 'event' && line.item.e === around.n;
      if (around.i !== undefined) return line.type === 'frame' && line.item.request.rows.includes(around.n) && line.item.i === around.i;
      return line.request?.rows.includes(around.n) || line.folded?.some((q) => q.rows.includes(around.n));
    };
    let at = pool.findIndex(matches);
    if (at === -1 && around.t !== null) at = pool.findIndex((line) => line.t !== null && line.t >= around.t);
    if (at === -1) at = pool.length - 1;
    target = Math.max(0, at);
    start = Math.max(0, at - Math.floor(limit / 4));
    if (start + limit > pool.length) start = Math.max(0, pool.length - limit);
  }
  const reach = limit > 0 ? Math.min(pool.length, start + limit) : pool.length;
  const { end, next, around: on } = limit > 0 ? readOn(pool, start, reach, target, limit) : { end: pool.length, next: null, around: null };
  const out = pool.slice(start, end);
  if (out[0]?.depth === 1) {
    const anchor = pool.slice(0, start).findLast((line) => line.block === out[0].block && line.depth === 0);
    if (anchor) out.unshift(anchor);
  }
  // Lines put among these by their times come after the block they fall in:
  // a page that took in fewer of these reaches no further than its last.
  let beyond = reach;
  while (beyond < pool.length && !begins(pool, beyond)) beyond += 1;
  const span = { from: start === 0 ? from : pool[start - 1].bt, to: beyond < pool.length ? pool[beyond].bt : null };
  return { lines: out, total, next, around: on, span };
}

/** A reference as the command line gives it: e<n> for an event, r<n> for a request, r<n>#<i> for a frame of a channel; null for anything else. */
export function parseRef(text) {
  const m = /^(?:(e)(\d+)|(r)(\d+)(?:#(\d+))?)$/.exec(String(text ?? '').trim());
  if (!m) return null;
  if (m[1]) return { kind: 'e', n: Number(m[2]) };
  return m[5] === undefined ? { kind: 'r', n: Number(m[4]) } : { kind: 'r', n: Number(m[4]), i: Number(m[5]) };
}

/**
 * What `ref` (parseRef()) names in `timeline`: { kind, n, t }, for a request
 * with `request`, and `force` the r to show though it would fold; an event
 * that is no line, as a link, by its time; a frame (with `i`), of a
 * timeline withFrames() read, by its place. Null when there is none.
 */
export function findRef(timeline, ref) {
  if (!ref) return null;
  if (ref.kind === 'e') {
    const row = timeline.events.find((r) => r.n === ref.n);
    return row ? { kind: 'e', n: ref.n, t: timeOf(row.t) } : null;
  }
  const request = timeline.byRow.get(ref.n);
  if (!request) return null;
  if (ref.i !== undefined) {
    const frame = timeline.items.find((item) => item.type === 'frame' && item.request === request && item.i === ref.i);
    return frame ? { kind: 'r', n: ref.n, i: ref.i, t: frame.t, request } : null;
  }
  return { kind: 'r', n: ref.n, t: request.start, request, force: new Set([request.r]) };
}

/** A day, in ms. */
const DAY_MS = 86_400_000;

/**
 * When a capture's events and requests began and ended, { first, last } in
 * ms, of every tab's (view=events rows and view=index rows, as given): the
 * day a time of --from and --to is read on. Null for each when it has none.
 */
export function spanOf(events, rows) {
  let first = null;
  let last = null;
  const see = (t) => {
    if (t === null) return;
    if (first === null || t < first) first = t;
    if (last === null || t > last) last = t;
  };
  for (const row of Array.isArray(events) ? events : []) if (isObject(row)) see(timeOf(row.t));
  for (const row of Array.isArray(rows) ? rows : []) {
    const start = isObject(row) ? when(row.at) : null;
    if (start === null) continue;
    see(start);
    see(timeOf(start + (num(row.ms) ? Math.max(0, row.ms) : 0)));
  }
  return { first, last };
}

/**
 * A time of day as --from and --to take it, in UTC as the lines print it:
 * hh:mm, hh:mm:ss or hh:mm:ss.mmm, on the day of `first` (ms), the
 * capture's start (spanOf()). When the capture ran past midnight, its
 * `last` time on a later day, a time of day before `first`'s is on the day
 * after when that is nearer to the capture. Returns { start, end }, `end`
 * the end of the unit given (a minute, a second, a millisecond); null for
 * anything else.
 */
export function parseClock(text, first, last = null) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  const [h, min, s] = [Number(m[1]), Number(m[2]), m[3] === undefined ? 0 : Number(m[3])];
  if (h > 23 || min > 59 || s > 59) return null;
  const ms = m[4] === undefined ? 0 : Number(m[4].padEnd(3, '0'));
  const unit = m[3] === undefined ? 60_000 : m[4] === undefined ? 1000 : 10 ** (3 - m[4].length);
  const from = timeOf(first);
  const to = timeOf(last);
  const day = new Date(from ?? 0);
  let start = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, min, s, ms);
  if (from !== null && to !== null && Math.floor(to / DAY_MS) > Math.floor(from / DAY_MS) && start < from) {
    // How far a time is from the capture's.
    const away = (t) => (t < from ? from - t : t > to ? t - to : 0);
    if (away(start + DAY_MS) < away(start)) start += DAY_MS;
  }
  return { start, end: start + unit };
}

// --- what is printed around the lines -------------------------------------------

/**
 * The lines `timeline` prints before its own: the capture and its policy
 * line (extension/policy.js policyLine()), what was read and what is shown,
 * with `qualifiers` (the filters), where to read on (`next`, a time for
 * --from, or `around`, a reference for --around), and what the listing
 * does and does not say. `recorded` is whether the capture recorded page
 * activity.
 */
export function summaryLines({ capture, project, policy, events, requests, shown, total, next = null, around = null, qualifiers = [], recorded = true }) {
  const more = next !== null ? `; more with --from ${clock(next)}` : around !== null ? `; more with --around ${around}` : '';
  const filters = qualifiers.length ? ` · ${qualifiers.join(' · ')}` : '';
  return [
    `${token(capture, 120)} [${token(project, 120)}]  policy: ${policy}`,
    `${events} events · ${requests} requests · ${shown} of ${total} lines${filters}${more}`,
    recorded
      ? 'a request is listed under the last action or page load in its tab that it started after, which is not to say that it caused it; "exact" and "carries" are recorded facts'
      : 'page activity was not recorded: requests are listed by when they started',
  ];
}

/**
 * A line as --format json gives it: the event row, the request with its
 * index row (a channel's first), its time (a channel's, to the end of its
 * last entry), what it is listed under (`under`, an e), its label, score,
 * polling count and the values it carries, the folded requests' count,
 * types and r, the frame, or how many frames of a channel have no time of
 * day.
 */
export function lineJson(line) {
  const under = line.depth === 1 ? line.item.e : null;
  const tabOf = (row) => row?.tab ?? null;
  if (line.type === 'event') {
    const { row } = line.item;
    return { type: 'event', e: line.item.e, id: row.id ?? null, t: line.t, tab: tabOf(row), kind: row.kind, event: row };
  }
  if (line.type === 'request') {
    const q = line.request;
    return {
      type: 'request',
      r: q.r,
      rows: [...q.rows],
      t: q.start,
      ms: q.ms,
      tab: tabOf(q.row),
      under,
      offset: q.offset,
      label: q.label,
      score: q.score,
      polling: q.polling,
      exact: q.exact,
      carries: q.links.map(({ link, e }) => ({ e, id: link.e ?? null, at: link.at, match: link.match ?? null, masked: link.masked ?? null })),
      entry: q.row,
    };
  }
  if (line.type === 'background') {
    return {
      type: 'background',
      t: line.t,
      tab: tabOf(line.folded[0]?.row),
      under,
      count: line.folded.length,
      types: Object.fromEntries(typesOf(line.folded)),
      requests: line.folded.map((q) => q.r),
    };
  }
  if (line.type === 'untimed') {
    return { type: 'untimed', t: line.t, tab: tabOf(line.item.request.row), r: line.item.request.r, channel: line.item.channel, count: line.item.count };
  }
  const { frame } = line.item;
  return {
    type: 'frame',
    t: line.t,
    tab: tabOf(line.item.request.row),
    r: line.item.request.r,
    i: line.item.i,
    channel: line.item.channel,
    dir: dirOf(frame),
    opcode: frame.opcode ?? null,
    event: frame.eventName ?? null,
    data: frame.data ?? null,
    truncated: frame._truncated === true,
  };
}
