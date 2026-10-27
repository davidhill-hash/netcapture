// What `netcapture outline` prints of a capture: which outline is the page at
// a moment, and an outline as an indented list of what the page showed
// (docs/events.md#outline). Pure, with no I/O, so that it is tested on its
// own (cli/tests/outline-lines.test.mjs).
//
// "The page at time T in tab X" is the latest outline of the tab's top frame
// taken at or before T; with --frames all, also the latest of each frame
// inside it, in that document. An outline that is the same as an earlier one names it
// (`detail.same`), and is printed as that one. Every string in an outline
// came from a page, and is printed as cli/lib/events.mjs prints such
// strings: quoted, escaped and clipped unless it is plain.

import { NAME_CHARS, TEXT_CHARS, clock, describe, plain, quote, token } from './events.mjs';

const str = (v) => typeof v === 'string' && v !== '';
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A tab as a key: as a string, or null for none. */
const tabKey = (v) => (v === undefined || v === null ? null : String(v));

/** Whether an event row is an outline that has nodes, or names one that has: not one skipped. */
const usable = (row) => isObject(row) && row.kind === 'outline' && !str(row.skipped) && Number.isSafeInteger(row.n);

/**
 * The outlines that show the page at `at` (ms), in tab `tab` (any, when
 * null): { top, frames }, `top` the event row of the latest outline of a
 * top frame taken at or before it, of that tab, and with `frames` true the
 * rows of the latest outline of each other frame of the same tab, taken at
 * or before it too, in the document `top` is of: of its HAR page, when
 * both name one, and taken after the tab's top frame last loaded a
 * document before `top`. A frame outlined in a page the tab showed before
 * is not in this one. Without `at`, the latest of all. Null for `top` when
 * there is none.
 */
export function pickOutlines(rows, { at = null, tab = null, frames = false } = {}) {
  const before = (row) => at === null || (num(row.t) && row.t <= at);
  const inTab = (row) => tab === null || tabKey(row.tab) === String(tab);
  let top = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!usable(row) || row.top !== true || !before(row) || !inTab(row)) continue;
    if (!top || row.t > top.t || (row.t === top.t && row.n > top.n)) top = row;
  }
  if (!frames || !top) return { top, frames: [] };
  // When the tab's top frame loaded the document `top` is of: its last
  // navigation before `top` that was not within a document.
  let loaded = -Infinity;
  for (const row of rows) {
    if (!isObject(row) || row.kind !== 'navigate' || row.top !== true || row.how === 'same-document' || tabKey(row.tab) !== tabKey(top.tab)) continue;
    if (num(row.t) && row.t <= top.t && row.t > loaded) loaded = row.t;
  }
  const ofPage = (row) => !str(top.page) || !str(row.page) || row.page === top.page;
  const latest = new Map();
  for (const row of rows) {
    if (!usable(row) || row.top === true || !before(row) || tabKey(row.tab) !== tabKey(top.tab)) continue;
    if (!ofPage(row) || !(row.t >= loaded)) continue;
    const key = str(row.frame) ? row.frame : `url ${row.url}`;
    const was = latest.get(key);
    if (!was || row.t > was.t || (row.t === was.t && row.n > was.n)) latest.set(key, row);
  }
  return { top, frames: [...latest.values()].sort((a, b) => a.t - b.t || a.n - b.n) };
}

/** A count as `list` prints counts: 1,208. */
const count = (n) => (num(n) ? Math.round(n).toLocaleString('en-US') : '?');

/** A value as an outline holds it: a string, quoted, or { masked: reason }. */
function value(v) {
  if (isObject(v) && str(v.masked)) return `<masked ${token(v.masked)}>`;
  return typeof v === 'string' ? quote(v, TEXT_CHARS) : null;
}

/** One node as a line, indented by its depth, and its message on a line of its own under it. */
export function nodeLines(node) {
  if (!isObject(node)) return [];
  const d = Number.isSafeInteger(node.d) && node.d >= 0 ? Math.min(node.d, 40) : 0;
  const pad = '  '.repeat(d);
  if (node.ignored === true) return [`${pad}- (never described)`];
  const role = str(node.role) ? token(node.role) : null;
  if (num(node.more)) return [`${pad}- ${count(node.more)} more ${role ?? 'nodes'}`];
  const parts = [role ?? 'text'];
  if (str(node.name)) parts.push(quote(node.name, NAME_CHARS));
  if (num(node.level)) parts.push(`[level=${token(node.level, 4)}]`);
  if (str(node.field)) parts.push(`[field=${token(node.field, NAME_CHARS)}]`);
  if (str(node.type)) parts.push(`[type=${token(node.type)}]`);
  for (const state of Array.isArray(node.state) ? node.state : []) if (str(state)) parts.push(`[${token(state)}]`);
  if (node.implicit === true) parts.push('[implicit]');
  if (str(node.method) || str(node.action)) parts.push(`(${[str(node.method) ? token(node.method) : '', str(node.action) ? plain(node.action) : ''].filter(Boolean).join(' ')})`);
  if (str(node.href)) parts.push(`(${plain(node.href)})`);
  if (str(node.frame)) parts.push(`(${plain(node.frame)})`);
  if ('value' in node) {
    const shown = value(node.value);
    if (shown !== null) parts.push(`= ${shown}`);
  }
  let line = parts.join(' ');
  // A node's own text: after what it is, or alone.
  if (str(node.text)) line += `${role ? ':' : ''} ${quote(node.text, TEXT_CHARS)}`;
  const lines = [`${pad}- ${line}`];
  if (str(node.message)) lines.push(`${pad}  message ${quote(node.message, TEXT_CHARS)}`);
  return lines;
}

/**
 * The line an outline begins with: its event, time, URL, title and tab,
 * what it was taken after (`ofRow`, the row its `of` names, if any), and its
 * viewport. `row` is the outline's own row (with `n`); `event` the event it
 * is printed from, which for one the same as another is that one, whose n
 * is `same`; `ids` maps event ids to their n, as `events` takes them.
 */
export function headLine(row, { event = row, same = null, ofRow = null, ids = null } = {}) {
  const parts = [`e${token(row.n, 12)}`, clock(row.t)];
  if (str(row.url)) parts.push(plain(row.url, TEXT_CHARS));
  if (str(row.title)) parts.push(quote(row.title));
  if (row.tab != null) parts.push(`tab ${token(row.tab, 12)}`);
  const why = [str(row.reason) ? token(row.reason) : 'outline'];
  if (ofRow && Number.isSafeInteger(ofRow.n)) {
    why.push(`after e${token(ofRow.n, 12)} ${str(ofRow.kind) ? token(ofRow.kind) : 'event'}`);
    if (ofRow.kind !== 'navigate') {
      const said = describe(ofRow, ids);
      if (said) why.push(said);
    }
  } else if (str(row.of)) {
    why.push(`after ${token(row.of, 64)}`);
  }
  parts.push(why.join(' '));
  const viewport = event?.detail?.viewport;
  if (isObject(viewport) && num(viewport.w) && num(viewport.h)) parts.push(`${token(viewport.w, 8)}x${token(viewport.h, 8)}`);
  if (Number.isSafeInteger(same)) parts.push(`same as e${token(same, 12)}`);
  return parts.join('  ');
}

/**
 * An outline as `outline` prints it: its head line, its nodes, and how many
 * elements of the frame they are. `row`, `event` and `same` as headLine()
 * takes them: the outline asked for, the event its nodes are printed from,
 * and that event's n when it is another.
 */
export function outlineLines(row, { event = row, same = null, ofRow = null, ids = null } = {}) {
  const lines = [headLine(row, { event, same, ofRow, ids })];
  if (str(row.skipped)) {
    const why = {
      cap: 'the capture had recorded as many outlines as it keeps',
      rate: 'the next trigger came too soon after it, and the outline after that one shows the page',
    };
    lines.push(`(not recorded: ${why[row.skipped] ?? token(row.skipped)})`);
    return lines;
  }
  const nodes = Array.isArray(event?.detail?.nodes) ? event.detail.nodes : [];
  for (const node of nodes) lines.push(...nodeLines(node));
  const shown = num(event?.nodes) ? event.nodes : nodes.length;
  const cut = str(event?.truncated) ? `; walk cut short at its ${token(event.truncated)} budget` : '';
  lines.push(`(${count(shown)} of ${count(event?.total)} elements shown; hidden and decorative elements omitted${cut})`);
  return lines;
}
