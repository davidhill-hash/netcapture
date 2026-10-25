// What `netcapture fields` prints: the map from the fields on screen to the
// fields of an API, from a capture's link events (docs/events.md, Value
// links) and its index rows, with no entry fetched. For each request that
// carries a value entered on the page, what it was entered in and where the
// request sent it. Pure, with no I/O, so that it is tested on its own
// (cli/tests/fields-lines.test.mjs).
//
// Every string here came from a page: a field's name, a form field's or a
// JSON key's name in `at`, a URL. It is printed as events.mjs prints such
// strings: as it is only when it is plain, quoted and escaped otherwise.

import { NAME_CHARS, TEXT_CHARS, quote, token } from './events.mjs';

const str = (v) => typeof v === 'string' && v !== '';
const num = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * A string a page wrote that is a place or a URL: as it is, clipped to
 * `max`, when it is printable ASCII with no space, quote, backslash or
 * parenthesis; quoted otherwise.
 */
export function plain(value, max = TEXT_CHARS) {
  const text = String(value);
  if (!/^[\x21-\x7e]+$/.test(text) || /[()"\\]/.test(text)) return quote(text, max);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** A typed value's reason for being masked, as `events` prints it. */
const masked = (reason) => `<masked ${token(reason)}>`;

/**
 * The hop of a request that a link's place is in, of its index rows
 * `hops`, in index order: the hops of a redirect share their `req`, and a
 * link names the request only. A place in the URL is in the first hop
 * whose URL has it, a path segment (`path:<i>`) or a query field
 * (`query:<name>`); one in the body, in the first hop that sent a body.
 * The first hop, when none has it.
 */
export function hopOf(hops, at) {
  if (hops.length < 2) return hops[0] ?? null;
  // The place in the request, not what a string there holds (`form:data>$.slug`).
  const place = String(at).split('>')[0];
  const segment = /^path:(\d+)$/.exec(place);
  const query = place.startsWith('query:') ? place.slice('query:'.length) : null;
  const body = /^(?:form|part|body)(?::|$)/.test(place);
  const has = (row) => {
    if (body) return row.posted === true;
    let url;
    try {
      url = new URL(row.url);
    } catch {
      return false;
    }
    if (segment) return Boolean(url.pathname.split('/').slice(1)[Number(segment[1])]);
    if (query !== null) return url.searchParams.has(query);
    return false;
  };
  return hops.find(has) ?? hops[0];
}

/**
 * The map: the requests that carry a value entered on the page, each with
 * the links to it, from the event rows (view=events) and the index rows
 * (view=index) of one capture. Requests are named by their index rows, in
 * index order: of a redirect's hops, the one each link's place is in (see
 * hopOf()); a link to a request the index does not hold comes last.
 * Returns { requests: [{ row, req, links: [{ link, entered }] }] },
 * `entered` being the row of the event the value was entered in, or null.
 */
export function fieldMap(events, entries) {
  const rows = Array.isArray(events) ? events.filter((r) => r && typeof r === 'object') : [];
  const byId = new Map();
  for (const row of rows) if (str(row.id) && !byId.has(row.id)) byId.set(row.id, row);
  const byReq = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !str(entry.req)) continue;
    const hops = byReq.get(entry.req);
    if (hops) hops.push(entry);
    else byReq.set(entry.req, [entry]);
  }
  const requests = new Map();
  for (const link of rows) {
    if (link.kind !== 'link' || !str(link.req) || !str(link.at)) continue;
    const row = hopOf(byReq.get(link.req) ?? [], link.at);
    const key = row ? row : link.req;
    let request = requests.get(key);
    if (!request) {
      request = { row, req: link.req, links: [] };
      requests.set(key, request);
    }
    request.links.push({ link, entered: byId.get(link.e) ?? null });
  }
  const order = (r) => (num(r.row?.n) ? r.row.n : Infinity);
  const list = [...requests.values()].sort((a, b) => order(a) - order(b));
  for (const request of list) {
    request.links.sort((a, b) => (a.entered?.n ?? Infinity) - (b.entered?.n ?? Infinity) || String(a.link.at).localeCompare(String(b.link.at)));
  }
  return { requests: list };
}

/**
 * Whether a capture recorded value links, by the policy it pinned
 * (`capture` as view=index gives it): with page activity on, and not
 * turned off. A capture of release 1.0 has no policy, and recorded none.
 */
export function linksRecorded(capture) {
  const policy = capture?.policy;
  if (!policy || typeof policy !== 'object') return false;
  const off = policy.off && typeof policy.off === 'object' ? policy.off : {};
  return policy.actions === true && !Object.hasOwn(off, 'actions');
}

/** What a value was entered in, as `events` names it: a field's role, name and field name; a file input; a prompt. */
export function enteredIn(row) {
  if (!row) return 'an event not in the capture';
  if (row.kind === 'dialog') return ['prompt', str(row.message) ? quote(row.message) : ''].filter(Boolean).join(' ');
  const parts = [];
  const role = row.kind === 'file' ? 'file' : str(row.role) ? token(row.role) : '';
  if (role) parts.push(role);
  if (str(row.name)) parts.push(quote(row.name));
  if (str(row.field)) parts.push(`[field=${token(row.field, NAME_CHARS)}]`);
  return parts.length ? parts.join(' ') : token(row.kind ?? 'event');
}

const MATCH_WORDS = { case: 'other case', digits: 'digits only', typing: 'while typing', prefix: 'prefix while typing' };

/** What a link says beyond its place: how it matched, a choice's option, a file's name, and a masked value's reason. */
export function linkNote(link, entered) {
  const parts = [];
  if (link.match === 'option') {
    if (entered && !(entered.value && typeof entered.value === 'object')) {
      const name = entered.via === 'option' ? entered.value : Array.isArray(entered.selected) ? entered.selected[0] : undefined;
      const value = entered.via === 'option' ? entered.optionValue : entered.value;
      const said = [str(name) ? quote(name) : '', str(value) && value !== name ? `= ${quote(value)}` : ''].filter(Boolean).join(' ');
      parts.push(said ? `(option ${said})` : '(option)');
    } else {
      parts.push('(option)');
    }
  } else if (Object.hasOwn(MATCH_WORDS, link.match)) {
    parts.push(`(${MATCH_WORDS[link.match]})`);
  } else if (str(link.match) && link.match !== 'exact') {
    parts.push(`(${token(link.match)})`);
  }
  if (entered?.kind === 'file' && Array.isArray(entered.files)) {
    const names = entered.files.filter((f) => f && str(f.name)).map((f) => quote(f.name));
    if (names.length) parts.push(`(${names.slice(0, 3).join(', ')}${names.length > 3 ? `, +${names.length - 3}` : ''})`);
  }
  if (str(link.masked)) parts.push(masked(link.masked));
  return parts.join('  ');
}

/** A request as its line names it: r<n>, its method and its URL, or its request id when the index does not hold it. */
export function requestLine(request) {
  const row = request.row;
  if (!row) return `r?    req ${token(request.req, 64)}  (not in the index)`;
  const method = str(row.method) ? token(row.method, 16) : '?';
  return `r${token(row.n, 12)}  ${method.padEnd(6)}  ${str(row.url) ? plain(row.url, 160) : ''}`.trimEnd();
}

/** The lines of one request's links: the event, what it was entered in, where it went, and the note, in columns. */
function linkLines(request) {
  const items = request.links.map(({ link, entered }) => ({
    ref: entered && num(entered.n) ? `e${token(entered.n, 12)}` : 'e?',
    what: enteredIn(entered),
    at: plain(link.at),
    note: linkNote(link, entered),
  }));
  const refWidth = Math.max(...items.map((i) => i.ref.length));
  const whatWidth = Math.min(60, Math.max(...items.map((i) => i.what.length)));
  return items.map((i) => `        ${i.ref.padEnd(refWidth)}  ${i.what.padEnd(whatWidth)}  ${i.at}${i.note ? `  ${i.note}` : ''}`.trimEnd());
}

/**
 * The lines `fields` prints: a count, then each request and its links.
 * With `grep`, a case-insensitive regular expression, only the links whose
 * line, or whose request's line, it finds.
 */
export function fieldLines(map, { grep = null } = {}) {
  const re = grep ? new RegExp(grep, 'i') : null;
  const blocks = [];
  for (const request of map.requests) {
    const head = requestLine(request);
    const lines = linkLines(request);
    const kept = re && !re.test(head) ? lines.filter((line) => re.test(line)) : lines;
    if (kept.length) blocks.push([head, ...kept]);
  }
  const n = blocks.length;
  const count = n === 0 ? 'no request carries a value entered on the page' : n === 1 ? '1 request carries values entered on the page' : `${n} requests carry values entered on the page`;
  return [count, ...blocks.flat()];
}

/** The map as `--format json` gives it: each request with its index row's number, method and URL, and each link with what it was entered in. */
export function fieldJson(map) {
  return map.requests.map((request) => ({
    n: request.row?.n ?? null,
    req: request.req,
    method: request.row?.method ?? null,
    url: request.row?.url ?? null,
    fields: request.links.map(({ link, entered }) => ({
      e: entered?.n ?? null,
      id: link.e ?? null,
      kind: entered?.kind ?? null,
      role: entered?.role ?? null,
      name: entered?.name ?? null,
      field: entered?.field ?? null,
      at: link.at,
      match: link.match ?? null,
      masked: link.masked ?? null,
    })),
  }));
}
