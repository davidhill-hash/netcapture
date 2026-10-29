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
import { RESOURCE_REASONS } from './coverage.mjs';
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

// --- screens and coverage ---------------------------------------------------------

/** A screen's path and routing query, relative to `origin` when it is on it. */
function screenPath(s, origin = s.origin) {
  return `${where(s.origin, s.path, origin)}${s.routing ? plain(`?${s.routing}`, 60) : ''}`;
}

/** A target's method, path (relative to `origin` when it is on it) and query names: GET /admin/posts ?page. */
function targetText(t, origin) {
  // The query that routes the screen it leads to, with its values, then the names of the rest.
  const routes = new Set(t.routing ? new URLSearchParams(t.routing).keys() : []);
  const names = (t.query ?? []).filter((n) => !routes.has(n)).map((n) => plain(n, 40));
  return `${token(t.method, 10)} ${where(t.origin, t.path, origin)}${t.routing ? plain(`?${t.routing}`, 60) : ''}${names.length ? ` ?${names.join('&')}` : ''}`;
}

/** A form, in a few words: its name, where it goes when that is not its own screen, the method _method asks for, its fields. */
function formText(f, s, { fields = 4 } = {}) {
  const method = f.override ?? f.method;
  const elsewhere = method !== 'GET' || f.action.origin !== s.origin || f.action.path !== s.path.split('#')[0];
  const names = f.fields.slice(0, fields).map((field) => `${plain(field.name, 40)}${field.type === 'file' ? ':file' : ''}`);
  const more = f.fields.length > fields ? ', …' : '';
  return [
    'form',
    f.name ? quote(f.name, 40) : null,
    elsewhere ? `→ ${token(method, 10)} ${where(f.action.origin, f.action.path, s.origin)}` : null,
    f.override ? 'via _method' : null,
    names.length ? `(${names.join(', ')}${more})` : null,
  ]
    .filter(Boolean)
    .join(' ');
}

/** How many links a screen's page holds: of each target, the most one page held. */
const linkCount = (s) => s.links.filter((l) => !l.scheme).reduce((n, l) => n + (l.most || 1), 0);

/**
 * `netcapture screens`: the project's summary, then one line per screen
 * under its origin: method, path, title, visits, its first form and how
 * many links and buttons it offers. `coverage` is buildCoverage()'s, for
 * how many targets were linked and never visited, or null.
 */
export function screensLines(project, captures, screens, coverage = null) {
  const html = screens.filter((s) => s.from.html > 0).length;
  const snapshots = screens.filter((s) => !(s.from.html > 0) && s.from.snapshots > 0).length;
  const rest = screens.length - html - snapshots;
  const sources = [html && `${html} from page HTML`, snapshots && `${snapshots} from snapshots`, rest && `${rest} from page activity`].filter(Boolean).join(', ');
  const unvisited = coverage ? ` · ${coverage.neverVisited.length.toLocaleString('en-US')} more linked but never visited` : '';
  const out = [`${plain(project, 80)} · ${plural(captures.length, 'capture')}${spanOf(captures)} · ${plural(screens.length, 'screen')}${sources ? ` (${sources})` : ''}${unvisited}`];
  const widest = Math.max(1, ...screens.map((s) => s.visits.toLocaleString('en-US').length));
  let origin = null;
  for (const s of screens) {
    if (s.origin !== origin) {
      origin = s.origin;
      out.push(plain(origin, 120));
    }
    const titles = s.titles.length;
    const title = s.title === null ? '' : `${quote(s.title, 40)}${titles > 1 ? ` (${titles})` : ''}`;
    const parts = [`${s.visits.toLocaleString('en-US').padStart(widest)} ${s.visits === 1 ? 'visit' : 'visits'}`];
    if (s.forms.length) parts.push(`${formText(s.forms[0], s)}${s.forms.length > 1 ? ` +${s.forms.length - 1}` : ''}`);
    if (linkCount(s)) parts.push(plural(linkCount(s), 'link'));
    if (s.controls.length) parts.push(plural(s.controls.length, 'button'));
    out.push(`  ${token(s.method, 10).padEnd(4)} ${screenPath(s).padEnd(30)} ${title.padEnd(26)} ${parts.join('  ')}`);
  }
  return out;
}

/** What made a control one, in a few words. */
function controlVia(c) {
  const from = Object.keys(c.from ?? {});
  if (c.via === 'anchor') return 'clickable anchor';
  if (c.via === 'outline' || (from.length === 1 && from[0] === 'outline')) return 'outline';
  if (c.via === 'role') return 'role=button';
  // A snapshot is the page's HTML as it stood: said so when nothing else showed the control.
  if (from.length && from.every((f) => f === 'snapshot')) return 'snapshot';
  if (c.via === 'button') return from.includes('outline') ? 'page HTML and outline' : 'page HTML';
  return token(c.via ?? 'page HTML', 40);
}

/** A control as coverage and `screen` name it: button "Export CSV", or link "#" "Bulk edit". */
function controlText(c) {
  const name = c.name ? quote(c.name, 60) : '(no name)';
  if (c.via === 'anchor') return `link ${quote(c.href ?? '#', 20)} ${name}`;
  return `${token(c.role === 'link' ? 'link' : 'button', 10)} ${name}`;
}

/** `netcapture screen "<template>"`: one screen, whole: what it offered, what it calls and loads, and evidence. */
export function screenLines(s) {
  const out = [];
  const head = [`${token(s.method, 10)} ${plain(`${s.origin}${s.path}`, 160)}${s.routing ? plain(`?${s.routing}`, 60) : ''}`];
  if (s.title !== null) head.push(quote(s.title, 80));
  head.push(`${plural(s.visits, 'visit')} in ${plural(s.captures, 'capture')}${s.visitsWithActions && s.visitsWithActions < s.visits ? ` (${s.visitsWithActions} with page activity)` : ''}`);
  out.push(head.join(' · '));
  out.push(
    `read from ${[s.from.html && `the HTML of ${plural(s.from.html, 'document')}`, s.from.snapshots && plural(s.from.snapshots, 'snapshot'), s.from.outlines && plural(s.from.outlines, 'outline'), s.navigations && plural(s.navigations, 'navigation')].filter(Boolean).join(', ') || 'nothing but its requests'}`,
  );
  if (s.titles.length > 1) out.push(`titles    ${s.titles.map((t) => `${quote(t.text, 60)} (${t.count})`).join(' · ')}`);
  if (s.headings.length) out.push(`heading   ${s.headings.map((h) => quote(h.text, 60)).join(' · ')}`);
  if (s.forms.length) {
    out.push('forms');
    for (const f of s.forms) {
      const method = f.override ?? f.method;
      const extras = [f.enctype && f.enctype !== 'application/x-www-form-urlencoded' ? plain(f.enctype, 40) : null, f.override ? 'via _method' : null, f.inert ? 'in a <template>' : null].filter(Boolean);
      out.push(`  ${f.name ? `${quote(f.name, 40)}  ` : ''}${targetText({ method, ...f.action }, s.origin)}${extras.length ? `  (${extras.join(', ')})` : ''}`);
      if (f.fields.length) {
        out.push(
          `    fields  ${f.fields
            .map((field) => `${plain(field.name, 40)}${field.type && field.type !== 'text' ? `:${token(field.type, 20)}` : ''}${field.required ? ' required' : ''}${field.options ? ` (${field.options.length}${field.options.length >= 20 ? '+' : ''} options)` : ''}`)
            .join(' · ')}`,
        );
      }
      for (const sub of f.submitters) if (sub.action) out.push(`    button ${quote(sub.text ?? 'Submit', 40)} → ${targetText({ method: sub.method, ...sub.action }, s.origin)}`);
      if (f.tokens.length) out.push(`    tokens  ${f.tokens.map((t) => plain(t, 40)).join(' · ')}  (names only)`);
    }
  }
  const links = s.links.filter((l) => !l.scheme);
  if (links.length) {
    out.push(`links  ${plural(linkCount(s), 'link')} to ${plural(links.length, 'target')}`);
    for (const l of links) {
      const flags = [l.via ? token(l.via, 40) : null, l.download ? 'download' : null, l.rel ? `rel=${plain(l.rel, 40)}` : null, l.inert ? 'in a <template>' : null].filter(Boolean);
      out.push(`  ${targetText(l, s.origin).padEnd(36)} ${plural(l.most || 1, 'link').padStart(8)}  ${l.texts.map((t) => quote(t.text, 40)).join(', ')}${flags.length ? `  (${flags.join(', ')})` : ''}`);
    }
  }
  const schemes = s.links.filter((l) => l.scheme);
  if (schemes.length) out.push(`  ${schemes.map((l) => `${plural(l.count, 'link')} to ${token(`${l.scheme}:`, 20)}`).join(' · ')}  (addresses not kept)`);
  if (s.controls.length) {
    out.push('buttons');
    for (const c of s.controls) out.push(`  ${controlText(c)}  (${controlVia(c)}${c.opens ? `, opens ${plain(c.opens, 40)}` : ''})  ${c.clicks ? `clicked ${c.clicks}×` : c.seenWithActions ? 'never clicked' : 'clicks not recorded'}`);
  }
  if (s.attrs.length) {
    out.push('url attributes');
    for (const a of s.attrs) out.push(`  ${token(a.element, 20)} ${token(a.attr, 40)}  ${where(a.origin, a.path, s.origin)}${a.query.length ? ` ?${a.query.map((n) => plain(n, 40)).join('&')}` : ''}`);
  }
  if (s.submits.length) out.push(`submitted  ${s.submits.map((x) => `${targetText({ ...x, query: [] }, s.origin)} ${x.count}×`).join(' · ')}`);
  if (s.endpoints.length) {
    out.push('calls');
    for (const e of s.endpoints) out.push(`  ${token(e.method, 10).padEnd(6)} ${`${where(e.origin, e.path, s.origin)}${e.operation ? `  ${opText(e.operation)}` : ''}`.padEnd(36)} ${plural(e.calls, 'call').padStart(9)}`);
  }
  if (s.channels.length) out.push(`channels  ${s.channels.map((c) => `${plain(`${c.origin}${c.path}`, 120)}${c.kind === 'eventsource' ? ' (SSE)' : ''} ${c.opened} opened`).join(' · ')}`);
  if (s.resources.length) {
    out.push('loads');
    for (const r of s.resources) out.push(`  ${token(r.type, 20).padEnd(10)} ${where(r.origin, r.path, s.origin)}${r.sourceMaps.length ? `  (source map ${r.sourceMaps.map((m) => (m === 'data:' ? 'inline' : plain(m, 120))).join(', ')})` : ''}`);
  }
  const more = Object.entries(s.more).filter(([, n]) => n);
  if (more.length) out.push(`not all kept  ${more.map(([what, n]) => `${n} more ${token(what, 20)}`).join(' · ')}`);
  for (const kind of ['outline', 'snapshot', 'screenshot']) {
    const latest = s.latest.filter((l) => l.kind === kind);
    if (latest.length) out.push(`${`${kind}s`.padEnd(9)} ${latest.map((l) => `${plain(l.capture, 120)} ${token(l.ref, 20)}`).join(' · ')}  (the latest of each capture)`);
  }
  const evidence = new Map();
  for (const { capture, ref } of s.evidence) {
    if (!evidence.has(capture)) evidence.set(capture, []);
    evidence.get(capture).push(token(ref, 20));
  }
  if (evidence.size) out.push(`evidence ${[...evidence].map(([capture, refs]) => `${plain(capture, 120)} ${refs.join(' ')}`).join(' · ')}`);
  return out;
}

/** Where coverage found something: on the screen it names, and how many more. */
function onText(on, origin) {
  if (!on.length) return '';
  const first = screenPath(on[0], origin);
  return on.length > 1 ? `${first} and ${plural(on.length - 1, 'more screen')}` : first;
}

/**
 * `netcapture coverage`: what the project's screens offered and its
 * captures never did, a section a kind, then what was left out.
 */
export function coverageLines(project, coverage, { origin = null } = {}) {
  // Paths are printed relative to the origin of the first screen named, whichever section names it.
  const base = origin ?? [coverage.neverVisited, coverage.neverSubmitted, coverage.neverClicked, coverage.downloads].map((list) => list[0]?.on[0]?.origin).concat(coverage.partly[0]?.on[0]?.origin).find(Boolean) ?? null;
  const out = [`${plain(project, 80)} · coverage of ${plural(coverage.screens, 'screen')} in ${plural(coverage.captures, 'capture')} · clicks recorded in ${plural(coverage.clicksRecorded, 'capture')}`];
  const section = (label, lines) => {
    lines.forEach((line, i) => out.push(`${(i ? '' : label).padEnd(16)} ${line}`));
  };
  const flags = (x) => [x.destructive ? '⚠ destructive' : null, x.inert ? 'in a <template>' : null].filter(Boolean);
  const flagged = (x) => (flags(x).length ? `  ${flags(x).join(', ')}` : '');
  // The targets of every section, in one column as wide as the widest, at most 48.
  const visited = coverage.neverVisited.map((v) => targetText(v, v.on[0]?.origin ?? base));
  const sent = coverage.neverSubmitted.map((x) => targetText({ ...x, query: [] }, x.on[0]?.origin ?? base));
  const fetched = coverage.downloads.map((d) => targetText(d, d.on[0]?.origin ?? base));
  const width = Math.min(48, Math.max(0, ...[...visited, ...sent, ...fetched].map((t) => t.length)));
  const unvisited = coverage.neverVisited.map((v, i) => {
    const where = onText(v.on, v.origin);
    const what = v.links === 1 ? `link ${v.texts[0] ? quote(v.texts[0].text, 60) : '(no text)'} on ${where} (${plural(v.captures, 'capture')})` : `${plural(v.links, 'link')} on ${where}, none followed`;
    return `${visited[i].padEnd(width)} ${what}${flagged(v)}`;
  });
  if (coverage.routesNotKnown) unvisited.push(`${plural(coverage.routesNotKnown, 'more link')} to the routes of pages visited only without page activity, not known`);
  section('never visited', unvisited);
  section(
    'never submitted',
    coverage.neverSubmitted.map((x, i) => {
      const where = onText(x.on, x.origin);
      let what;
      if (x.kind === 'form') what = `form${x.text ? ` ${quote(x.text, 60)}` : ''} on ${where}${x.via ? ' via _method' : ''}${x.fields.length ? ` (${x.fields.length === 1 ? 'field' : 'fields'}: ${x.fields.slice(0, 6).map((f) => plain(f, 40)).join(', ')}${x.fields.length > 6 ? ', …' : ''})` : ''}`;
      else if (x.kind === 'submitter') what = `button ${quote(x.text || 'Submit', 60)} of form${x.form ? ` ${quote(x.form, 60)}` : ''} on ${where}`;
      else what = `${x.via && /method$/.test(x.via) ? `link ${token(x.via, 40)}=${token(x.method.toLowerCase(), 10)}` : x.via ? token(x.via, 40) : 'link'} ${x.text ? quote(x.text, 60) : '(no text)'} on ${where}`;
      return `${sent[i].padEnd(width)} ${what}${flagged(x)}`;
    }),
  );
  section(
    'partly',
    coverage.partly.map((p) => `form${p.name ? ` ${quote(p.name, 60)}` : ''} on ${onText(p.on, base)}: ${p.fields.length === 1 ? 'field' : 'fields'} ${p.fields.slice(0, 6).map((f) => quote(f, 40)).join(', ')}${p.fields.length > 6 ? ', …' : ''} never sent`),
  );
  const clicked = coverage.neverClicked.map((c) => `${controlText(c)} on ${onText(c.on, base)} (${controlVia(c)}; no click recorded)${flagged(c)}`);
  if (!coverage.clicksRecorded) clicked.push('not known: no capture recorded page activity (Light and Standard record clicks)');
  else if (coverage.controlsNotKnown) clicked.push(`${plural(coverage.controlsNotKnown, 'more button')} on screens visited only without page activity, not known`);
  section('never clicked', clicked);
  section('downloads', coverage.downloads.map((d, i) => `${fetched[i].padEnd(width)} link ${d.texts[0] ? quote(d.texts[0].text, 60) : '(no text)'} on ${onText(d.on, d.origin)}, never fetched`));
  const skipped = [
    coverage.skipped.external && `${coverage.skipped.external} external`,
    ...Object.entries(coverage.skipped.schemes).map(([scheme, n]) => `${n} ${token(`${scheme}:`, 20)}`),
    coverage.skipped.logout && `${coverage.skipped.logout} logout`,
  ].filter(Boolean);
  if (out.length === 1) out.push('every link was followed, every form submitted and every button clicked');
  if (skipped.length) out.push(`skipped ${skipped.join(', ')}`);
  return out;
}

/** `netcapture coverage --resources`: what the screens' snapshots named that no capture stored, and the source maps never fetched, by screen. */
export function resourcesLines(project, report) {
  const out = [`${plain(project, 80)} · resources never stored, of ${plural(report.screens, 'screen')} in ${plural(report.captures, 'capture')} · ${plural(report.snapshotted, 'screen')} snapshotted`];
  if (!report.snapshotted && !report.resources.length) {
    out.push('not known: no capture recorded a DOM snapshot of a screen (Full site records them)');
    return out;
  }
  if (!report.resources.length) {
    out.push('every resource the snapshots named was stored, and every source map named was fetched');
    return out;
  }
  // The longest URL, up to 72, by a loop: a project's resources are too many to spread as Math.max()'s arguments.
  let width = 0;
  for (const s of report.resources) for (const r of s.resources) width = Math.max(width, Math.min(72, plain(r.url, 120).length));
  for (const s of report.resources) {
    out.push(`${token(s.method, 10)} ${plain(`${s.path}${s.routing ? `?${s.routing}` : ''}`, 160)}${s.origin ? `  ${plain(s.origin, 80)}` : ''}`);
    for (const r of s.resources) {
      const said = RESOURCE_REASONS[r.reason] ?? token(r.reason, 40);
      const extra = r.reason === 'source-map' && r.of ? ` of ${plain(r.of, 120)}` : '';
      out.push(`  ${plain(r.url, 120).padEnd(width)}  ${said}${extra}`);
    }
    if (s.more) out.push(`  ${plural(s.more, 'more')} not kept`);
  }
  const counts = Object.entries(report.byReason).map(([reason, n]) => `${RESOURCE_REASONS[reason] ?? token(reason, 40)} ${n.toLocaleString('en-US')}`);
  out.push(`${plural(report.missing, 'resource')}: ${counts.join(' · ')}`);
  return out;
}
