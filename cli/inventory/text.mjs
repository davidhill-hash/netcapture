// What `netcapture endpoints`, `endpoint` and `channels` print of an
// inventory (merge.mjs). Pure: an inventory in, lines out.
//
// Paths, parameter names, operations, discriminators and examples were all
// written by pages and the servers they talked to. They are printed as
// cli/lib/events.mjs prints such text: as they are when they are printable
// ASCII with no space, quote, backslash or parenthesis, and quoted, escaped
// and clipped otherwise, an example always quoted (docs/cli.md, Text a page
// wrote).

import { fmtBytes } from '../lib/format.mjs';
import { plain, printable, quote, token } from '../lib/events.mjs';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** How many leaves of a body `endpoint` prints, and how many sources of a parameter. */
export const LEAVES_SHOWN = 40;
const SOURCES_SHOWN = 2;

/** A day as "Oct 27", in UTC, as `list` prints times in UTC. */
function day(iso) {
  const d = new Date(iso ?? NaN);
  return Number.isNaN(d.getTime()) ? null : `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** The days a project's captures span: "(Oct 27)" or "(Sep 1 – Sep 14)". */
function spanOf(captures) {
  const days = captures.map((c) => c.startedAt).filter(Boolean).sort();
  if (!days.length) return '';
  const [first, last] = [day(days[0]), day(days.at(-1))];
  return first === last ? ` (${first})` : ` (${first} – ${last})`;
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** A path, relative to `origin` when it is on it, as the tables print it. */
function where(origin, path, base) {
  return origin === base ? plain(path, 80) : plain(`${origin}${path}`, 120);
}

/** A screen's path, relative to the endpoint's origin when it is on it. */
function screenText(screen, origin) {
  return screen.startsWith(`${origin}/`) || screen === origin ? plain(screen.slice(origin.length) || '/', 80) : plain(screen, 120);
}

/** An operation as a line names it: graphql:SearchPosts is SearchPosts. */
const opText = (op) => (op ? plain(String(op).replace(/^(?:graphql|jsonrpc):/, ''), 60) : '');

/** Statuses, most first: "200·209 304·3", or "200" alone; 0 is "failed". */
function statusText(statuses) {
  const list = Object.entries(statuses).sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]));
  const name = (code) => (code === '0' ? 'failed' : token(code, 8));
  return list.length === 1 ? name(list[0][0]) : list.map(([code, n]) => `${name(code)}·${n}`).join(' ');
}

/** What a request carries, or a response, in a word: json, form, text, html, ... */
function kindText(e) {
  const reqs = Object.entries(e.requestBody?.kinds ?? {}).filter(([k]) => k !== 'none');
  if (reqs.length) return reqs.sort((a, b) => b[1] - a[1])[0][0];
  const mimes = Object.entries(e.mimes ?? {}).filter(([m]) => m !== 'none').sort((a, b) => b[1] - a[1]);
  const mime = mimes[0]?.[0] ?? '';
  if (/json/.test(mime)) return 'json';
  if (/html/.test(mime)) return 'html';
  if (/xml/.test(mime)) return 'xml';
  if (/javascript|ecmascript/.test(mime)) return 'js';
  if (mime === 'text/css') return 'css';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('font/')) return 'font';
  if (mime.startsWith('text/')) return 'text';
  return mime ? 'binary' : '—';
}

/** Where an endpoint was called from: its one screen, how many, or background. */
function fromText(e) {
  if (e.screens.length === 1) return screenText(e.screens[0].screen, e.origin);
  if (e.screens.length > 1) return plural(e.screens.length, 'screen');
  return Object.keys(e.types).every((t) => t === 'ping') ? 'background (beacon)' : 'background';
}

/** The query names every call sent: " ?email" after a path. */
function requiredQuery(e) {
  const names = (e.parameters ?? []).filter((p) => p.in === 'query' && p.seen >= p.of).map((p) => plain(p.name, 40));
  return names.length ? ` ?${names.join('&')}` : '';
}

/** A template that changed since the last run (merge.mjs templateNotes()), as a line. */
function changedLine({ method, origin, was, now }) {
  return `template changed: ${token(method, 10)} ${plain(`${origin}${was}`, 120)} is now ${token(method, 10)} ${plain(`${origin}${now}`, 120)}`;
}

/**
 * `netcapture endpoints`: the project's summary, where it was read from,
 * and one line per endpoint under its origin. `read` is { cached, read,
 * chunks, bytes } or { file }; `changed` the templates that changed since
 * the last run (merge.mjs templateNotes()).
 */
export function endpointsLines(inventory, { read = null, changed = [], types = 'api' } = {}) {
  const api = inventory.endpoints.filter((e) => e.kind === 'api');
  const apiOrigins = new Set(api.map((e) => e.origin));
  const out = [
    `${plain(inventory.project, 80)} · ${plural(inventory.captures.length, 'capture')}${spanOf(inventory.captures)} · ${plural(inventory.requests, 'request')} · ${plural(api.length, 'API endpoint')} on ${plural(apiOrigins.size, 'origin')}`,
  ];
  const t = inventory.templates;
  const made = [t.values && `${t.values} from values`, t.siblings && `${t.siblings} from siblings`, t.rules && `${t.rules} from rules`].filter(Boolean).join(', ');
  const readText = read?.file
    ? `read from ${plain(read.file, 120)}`
    : read
      ? `cache: ${read.cached} ${read.cached === 1 ? 'capture' : 'captures'} cached, ${read.read} read${read.chunks ? ` (${plural(read.chunks, 'chunk')}, ${fmtBytes(read.bytes)})` : ''}`
      : null;
  const second = [readText, made && `templates: ${made}`].filter(Boolean).join(' · ');
  if (second) out.push(second);
  out.push(...changed.map(changedLine));
  const byOrigin = new Map();
  for (const e of inventory.endpoints) {
    if (!byOrigin.has(e.origin)) byOrigin.set(e.origin, []);
    byOrigin.get(e.origin).push(e);
  }
  for (const [origin, list] of byOrigin) {
    const info = inventory.origins.find((o) => o.origin === origin);
    out.push(`${plain(origin, 120)}${info && !info.servesPages ? '  (serves no pages)' : ''}`);
    for (const e of list) {
      const path = `${plain(e.path, 80)}${requiredQuery(e)}${e.operation ? `  ${opText(e.operation)}` : ''}${e.via ? `  (${token(e.via, 10)} override)` : ''}`;
      out.push(
        `  ${token(e.method, 10).padEnd(6)} ${path.padEnd(30)} ${`${e.calls}×`.padStart(5)}  ${statusText(e.statuses).padEnd(16)} ${kindText(e).padEnd(5)} ${plural(e.captures, 'capture').padStart(10)}  ${fromText(e)}`,
      );
    }
  }
  if (types !== 'all') {
    const staticOnly = inventory.origins.filter((o) => !o.api && o.other).length;
    if (staticOnly) out.push(`${plural(staticOnly, 'origin')} with static files only (--types all)`);
  }
  return out;
}

/** Where in a response a value was: a JSON path, a header, a cookie's name, an HTML meta tag's or hidden field's name. */
function atText(at) {
  const m = /^(html meta |html input |cookie:|header:)([\s\S]*)$/.exec(at);
  return m ? `${m[1]}${plain(m[2], 60)}` : plain(at, 80);
}

/** A flow's source, as `endpoint` names it: ← POST /api/orders 201 $.order.id (9/14). */
function flowText(flow, origin) {
  const { from } = flow;
  return `← ${token(from.method, 10)} ${where(from.origin, from.path, origin)}${from.operation ? ` ${opText(from.operation)}` : ''} ${from.status} ${atText(from.at)} (${flow.count}/${flow.of})`;
}

const flowsText = (flows, origin) => (flows.length ? `  ${flows.slice(0, SOURCES_SHOWN).map((f) => flowText(f, origin)).join(' · ')}` : '');

/** A parameter's line: its name, types, presence, examples and sources. */
function paramLine(p, origin, name = plain(p.name, 60)) {
  const types = [...(p.types ?? []), p.format].filter(Boolean).join(' ') || (p.file ? `file${p.contentTypes?.length ? ` ${p.contentTypes.map((t) => plain(t, 40)).join('|')}` : ''}` : '');
  const values = p.enum ? ` (${p.enum.length === 1 ? '1 value' : `${p.enum.length} values`})` : '';
  const examples = p.examples?.length ? `  e.g. ${p.examples.map((x) => (typeof x === 'string' ? quote(x, 40) : String(x))).join(', ')}` : '';
  return `  ${name}  ${types}${values}  ${p.seen}/${p.of}${examples}${flowsText(p.flows ?? [], origin)}`;
}

/** The leaves of a body: at most LEAVES_SHOWN, then how many more. */
function leavesOf(leaves) {
  const shown = leaves.slice(0, LEAVES_SHOWN).map((l) => `  ${printableLeaf(l)}`);
  if (leaves.length > LEAVES_SHOWN) shown.push(`  … ${leaves.length - LEAVES_SHOWN} more (--format json)`);
  return shown;
}

/**
 * A leaf line of shapes.mjs, whose path holds keys a page wrote: shapes.mjs
 * writes one that is not a plain name as a JSON string, and what is left
 * that could reach the terminal, such as a character that reverses the
 * line, is escaped here.
 */
const printableLeaf = (line) => printable(line, 200);

/** `netcapture endpoint "<METHOD> <path>"`: one endpoint, whole. */
export function endpointLines(e) {
  const screens = e.screens.map((s) => `${screenText(s.screen, e.origin)}${e.screens.length > 1 ? ` (${s.calls})` : ''}`);
  const from = screens.length ? ` · from ${screens.join(', ')}` : e.background ? ' · background' : '';
  const out = [
    `${token(e.method, 10)} ${plain(`${e.origin}${e.path}`, 160)}${e.operation ? ` ${opText(e.operation)}` : ''} · ${plural(e.calls, 'call')} in ${plural(e.captures, 'capture')}${from}`,
  ];
  if (e.via) out.push(`sent as ${token(e.via, 10)}, with the method in a _method field or an X-HTTP-Method-Override header`);
  if (e.kind !== 'api') {
    out.push(`statuses ${statusText(e.statuses)}`);
  } else {
    for (const [section, filter] of [
      ['path', (p) => p.in === 'path'],
      ['query', (p) => p.in === 'query'],
      ['headers', (p) => p.in === 'header'],
    ]) {
      const params = e.parameters.filter(filter);
      if (!params.length) continue;
      out.push(section);
      for (const p of params) out.push(paramLine(p, e.origin, p.in === 'path' ? `{${plain(p.name, 60)}}` : plain(p.name, 60)));
    }
    const cookies = e.parameters.filter((p) => p.in === 'cookie');
    if (cookies.length) out.push(`cookies  ${cookies.map((c) => `${plain(c.name, 60)} ${c.seen}/${c.of}`).join(' · ')}  (names only)`);
    const auth = Object.entries(e.auth ?? {});
    if (auth.length) out.push(`authorization  ${auth.map(([scheme, n]) => `${token(scheme, 20)} ${n}/${e.calls}`).join(' · ')}  (schemes only)`);
    const body = e.requestBody;
    const kinds = Object.entries(body.kinds).filter(([k]) => k !== 'none');
    if (kinds.length) {
      out.push(`request body  ${kinds.map(([k, n]) => `${token(k, 20)} ${n}/${e.calls}`).join(' · ')}`);
      for (const field of body.fields) out.push(paramLine(field, e.origin));
      out.push(...leavesOf(body.leaves));
      for (const flow of body.flows.slice(0, 10)) out.push(`  ${plain(flow.at, 80)}  ${flowText(flow, e.origin)}`);
    }
    for (const r of e.responses) {
      const notes = [r.bodiesNotSeen ? `${r.bodiesNotSeen} ${r.bodiesNotSeen === 1 ? 'body' : 'bodies'} not seen` : null, r.location ? `Location ${r.location}/${r.count}` : null].filter(Boolean);
      out.push(`${r.status || 'failed'}${r.mime === 'none' ? '' : ` ${plain(r.mime, 60)}`} (${r.count})${notes.length ? `  ${notes.join(' · ')}` : ''}`);
      out.push(...leavesOf(r.leaves));
    }
  }
  const evidence = new Map();
  for (const { capture, n } of e.evidence) {
    if (!evidence.has(capture)) evidence.set(capture, []);
    evidence.get(capture).push(`r${n}`);
  }
  out.push(`evidence ${[...evidence].map(([capture, refs]) => `${plain(capture, 120)} ${refs.join(' ')}`).join(' · ')}`);
  return out;
}

/** A channel's messages' leaves, short: "$.cart.id integer · $.cart.total number". */
function shortLeaves(leaves) {
  const parts = leaves.map((l) => printableLeaf(l.replace(/ \d+\/\d+(?: \(optional\))?$/, '')));
  return parts.length > 4 ? `${parts.slice(0, 4).join(' · ')} · …` : parts.join(' · ');
}

/** `netcapture channels`: the project's live channels and their messages. */
export function channelsLines(inventory) {
  const out = [];
  for (const c of inventory.channels) {
    const kind = c.kind === 'eventsource' ? ' (SSE)' : '';
    const screens = c.screens.map((s) => screenText(s.screen, c.origin.replace(/^ws/, 'http')));
    out.push(`${plain(`${c.origin}${c.path}`, 120)}${kind}  ${plural(c.opened, 'opened', 'opened')} in ${plural(c.captures, 'capture')}${screens.length ? `  opened by ${screens.join(', ')}` : '  background'}`);
    for (const m of c.messages) out.push(`  ${m.direction.padEnd(4)}  ${plain(m.discriminator, 60).padEnd(24)} ${`${m.count}×`.padStart(6)}${m.leaves.length ? `  ${shortLeaves(m.leaves)}` : ''}`);
  }
  return [`${plain(inventory.project, 80)} · ${plural(inventory.channels.length, 'channel')} in ${plural(inventory.capturesWithChannels, 'capture')}`, ...out];
}
