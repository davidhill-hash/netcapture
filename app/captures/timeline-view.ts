// What the capture view reads of a capture, apart from how it draws it: the
// tab it opens on, the Timeline's lines and how each looks, what an event's
// panel shows, and the Requests tab's rows. Pure, with no React and no I/O,
// so that it is tested on its own (lib/tests/timeline-view.test.mjs).
//
// The lines are those `netcapture timeline` prints, from cli/timeline.mjs,
// so that the Timeline orders, nests, labels and folds as the CLI does, and
// says what a page wrote as the CLI does: quoted, escaped and clipped. The
// filters choose among the CLI's blocks and never write a line of their own.
// Every string here came from a page, a server or another client; the
// components render it as React text, never as markup.

import { NAME_CHARS, TEXT_CHARS, clock, plain, printable, quote, token, type EventRow } from '../../cli/lib/events.mjs';
import { linkNote } from '../../cli/lib/fields.mjs';
import { pickOutlines } from '../../cli/lib/outline.mjs';
import { activityRecorded, selectLines, timelineLines, type Carried, type Timeline, type TimelineLine, type TimelineRequest } from '../../cli/timeline.mjs';

export type CaptureTab = 'timeline' | 'requests' | 'snapshots';
export type RequestsShown = 'api' | 'all' | 'none';

const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The tab a capture opens on, given its event rows as view=events gave them
 * (`rows`, null on a server without the events views): Timeline when its
 * policy has Actions on, or its finish counted events, or its rows hold
 * page activity, as the Timeline's summary decides (activityRecorded()),
 * which a capture still recording, or kept without its policy, says
 * before its metadata does; a capture recorded without page activity opens
 * on Requests, as before.
 */
export function openingTab(meta: { policy?: unknown; events?: unknown } | null | undefined, rows: readonly unknown[] | null): CaptureTab {
  if (!rows || !meta) return 'requests';
  return activityRecorded(meta, rows) || (num(meta.events) && meta.events > 0) ? 'timeline' : 'requests';
}

/**
 * The kinds of the events of a timeline, by name, each with its count:
 * what the kind filter offers. `label` names it as the CLI does: a kind is
 * what an event says it is, and another recorder's can be any string.
 */
export function eventKinds(timeline: Timeline): { kind: string; label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const item of timeline.items) {
    if (item.type !== 'event') continue;
    const kind = String(item.row.kind);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([kind, count]) => ({ kind, label: token(kind), count }));
}

/** `text` as a regular expression that finds it as it is, without regard to case. */
const literally = (text: string): RegExp => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

export interface ViewOptions {
  /** As --requests: the requests shown and the rest folded, every request, or none. */
  requests: RequestsShown;
  /** The kinds of event whose blocks are kept, or null for every block. */
  kinds: ReadonlySet<string> | null;
  /** Text a line must hold, as --grep finds a regular expression; '' for any. */
  text: string;
  /** The most lines drawn. */
  limit: number;
}

/** The Timeline's lines, how many there were to choose from, whether some were left out, and where to read on (selectLines()). */
export interface ViewLines {
  lines: TimelineLine[];
  total: number;
  cut: boolean;
  /** The time --from takes to read on, or the reference --around takes; both null when nothing was left out. */
  next: number | null;
  around: string | null;
}

/**
 * The Timeline's lines: those of timelineLines(), as `netcapture timeline
 * --requests <requests>` prints them, then only the blocks of the events of
 * `kinds`, each whole, then those `text` finds as --grep finds its
 * expression, and a page of about `limit` of them, ended where `--limit`
 * ends one, so that `next` or `around` reads on from where it ended.
 * `total` is how many there were to choose from, `cut` whether the page
 * left any out.
 */
export function viewLines(timeline: Timeline, { requests, kinds, text, limit }: ViewOptions): ViewLines {
  let pool = timelineLines(timeline, { requests });
  if (kinds) {
    const keep = new Set<number>();
    for (const line of pool) {
      if (line.depth === 0 && line.type === 'event' && line.item?.type === 'event' && kinds.has(String(line.item.row.kind))) keep.add(line.block);
    }
    pool = pool.filter((line) => keep.has(line.block));
  }
  const chosen = selectLines(pool, { grep: text.trim() ? literally(text.trim()) : null, limit });
  return { lines: chosen.lines, total: chosen.total, cut: chosen.lines.length < chosen.total, next: chosen.next, around: chosen.around };
}

/** An argument as a shell takes it: as it is when it is plain, in single quotes otherwise. */
const shellWord = (word: string): string => (/^[A-Za-z0-9._:@%+=/,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/**
 * The command that reads on from where the Timeline's lines were cut, as
 * `netcapture timeline` says to: the capture and its project, `--from` the
 * time `next` or `--around` the reference `around` (viewLines()), and the
 * requests shown when they are not the API's. Null when nothing was cut.
 * The other filters are the web UI's own, and are not passed on.
 */
export function readOnCommand({ id, project, requests, next, around }: { id: string; project: string; requests: RequestsShown; next: number | null; around: string | null }): string | null {
  const place = next !== null ? ['--from', clock(next)] : around !== null ? ['--around', around] : null;
  if (!place) return null;
  return ['netcapture', 'timeline', id, '--project', project, ...place, ...(requests !== 'api' ? ['--requests', requests] : [])].map(shellWord).join(' ');
}

/**
 * A line's key among the Timeline's: what it shows, e<n> for an event, r<n>
 * for a request, a fold by the first request it folds, a channel's frames
 * by the channel, never its place, which the filters move. React keeps
 * what is open below a line, and what it has read, while its key stays.
 */
export function lineKey(line: TimelineLine): string {
  if (line.type === 'event' && line.item?.type === 'event') return `e${line.item.e}`;
  if (line.type === 'request' && line.request) return `r${line.request.r}`;
  if (line.type === 'background' && line.folded?.length) return `b${line.folded[0]!.r}`;
  if (line.type === 'frame' && line.item?.type === 'frame') return `f${line.item.request.r}#${line.item.i}`;
  if (line.type === 'untimed' && line.item?.type === 'untimed') return `u${line.item.request.r}`;
  return `${line.type}:${line.block}`;
}

export type LineLook = 'divider' | 'mark' | 'gap' | 'event' | 'request' | 'background' | 'frame';

/** How a line looks: a navigation divides the Timeline, a mark is highlighted, a gap is a warning. */
export function lookOf(line: TimelineLine): LineLook {
  if (line.type === 'event' && line.item?.type === 'event') {
    const kind = line.item.row.kind;
    if (kind === 'navigate') return 'divider';
    if (kind === 'mark') return 'mark';
    if (kind === 'gap') return 'gap';
    return 'event';
  }
  if (line.type === 'untimed') return 'frame';
  return line.type;
}

/** The event item of `n`, the requests listed under it in time; none for an event that is no item. */
export function listedUnder(timeline: Timeline, n: number): TimelineRequest[] {
  for (const item of timeline.items) if (item.type === 'event' && item.e === n) return item.requests;
  return [];
}

/** A value sent in a request: the request, the link that says so, and what the link says beyond its place. */
export interface SentIn {
  request: TimelineRequest;
  link: Carried['link'];
  note: string;
}

/** Where the value entered in event `n` was sent: each request that carries it, by its links, in index order. */
export function sentIn(timeline: Timeline, n: number): SentIn[] {
  const entered = timeline.events.find((row) => row.n === n) ?? null;
  const out: SentIn[] = [];
  for (const request of timeline.requests) {
    for (const { link, e } of request.links) if (e === n) out.push({ request, link, note: linkNote(link, entered) });
  }
  return out;
}

/**
 * A request as a panel names it, as the timeline's lines name one: its r,
 * status, method, URL and operation, how long after what it is listed
 * under it began, and its label; what a page or server wrote quoted and
 * escaped unless it is plain.
 */
export function requestText(request: TimelineRequest): string {
  const { row } = request;
  const url = str(row.url) ? plain(row.url, TEXT_CHARS) : '""';
  const op = str(row.op) ? `  ${plain(row.op, NAME_CHARS)}` : '';
  const offset = request.offset === null ? '' : `  ${request.offset < 0 ? '-' : '+'}${Math.abs(request.offset)}ms`;
  const label = request.label === 'exact' ? `  exact: ${request.exact}` : request.label ? `  ${request.label}` : '';
  return `r${request.r}  ${token(row.status ?? '---', 16)} ${token(row.method ?? '?', 16)} ${url}${op}${offset}${label}`;
}

/** Where a value was sent, as a line: the request, the place in it, and how it matched. */
export function sentText({ request, link, note }: SentIn): string {
  const { row } = request;
  const url = str(row.url) ? plain(row.url, TEXT_CHARS) : '""';
  return `r${request.r}  ${token(row.method ?? '?', 16)} ${url}  ${plain(link.at)}${note ? `  ${note}` : ''}`;
}

/**
 * The outline nearest an event (`row`, of `events`, the capture's rows): the
 * one taken after it, which names it as `of`, when there is one, `after`
 * true; otherwise the page at its time, in its tab (§5.7 of the design: the
 * latest outline of the tab's top frame taken at or before it). An outline
 * is its own. Null when there is none.
 */
export function outlineFor(events: readonly EventRow[], row: EventRow): { row: EventRow; after: boolean } | null {
  if (row.kind === 'outline') return { row, after: false };
  if (str(row.id)) {
    const after = events.find((r) => r.kind === 'outline' && r.of === row.id && r.top === true && !str(r.skipped));
    if (after) return { row: after, after: true };
  }
  const { top } = pickOutlines(events, { at: num(row.t) ? row.t : null, tab: row.tab ?? null });
  return top ? { row: top, after: false } : null;
}

/** An event's value as `events` prints it: quoted, `<masked reason>`, or `(typing)` for typing that has no value yet; null for none. */
export function valueText(row: EventRow): string | null {
  if (row.kind === 'input' && row.state === 'start') return '(typing)';
  if (!('value' in row)) return null;
  const value = row.value;
  if (isObject(value) && str(value.masked)) return `<masked ${token(value.masked)}>`;
  return quote(value, 1000);
}

/** A member's value as a cell shows it: printable, a list joined, an object as its JSON. */
function cell(value: unknown, join = ', '): string {
  if (Array.isArray(value)) return value.map((v) => cell(v)).join(join);
  if (isObject(value)) return printable(JSON.stringify(value), 500);
  return printable(String(value), 500);
}

/**
 * A target descriptor (docs/events.md, `detail.target`) as rows of a
 * table: each field and its value, printable, so that a control character
 * or one that reorders a line is written out; a list joined, a form by its
 * members, a rect as its box. Members that are null or false are left out,
 * as an event leaves them out.
 */
export function descriptorRows(target: unknown): [string, string][] {
  if (!isObject(target)) return [];
  const rows: [string, string][] = [];
  for (const [key, value] of Object.entries(target)) {
    if (value === null || value === undefined || value === false) continue;
    const name = printable(key, 40);
    if (key === 'context' && Array.isArray(value)) rows.push([name, cell(value, ' › ')]);
    else if (key === 'rect' && Array.isArray(value) && value.length === 4 && value.every(num)) rows.push([name, `${value[0]}, ${value[1]} · ${value[2]} × ${value[3]}`]);
    else if (key === 'form' && isObject(value) && Object.values(value).every((v) => typeof v !== 'object' || v === null)) {
      rows.push([name, Object.entries(value).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${printable(k, 40)} ${printable(String(v), 200)}`).join(' · ')]);
    } else rows.push([name, cell(value)]);
  }
  return rows;
}

/** The members of a row the table above a descriptor leaves out: its numbering, its value (shown on its own) and its detail. */
const NOT_SHOWN = new Set(['n', 'seq', 'value', 'detail']);
const ENVELOPE = ['kind', 't', 'tab', 'frame', 'top', 'url', 'page', 'id'];

/** An event row's members as rows of a table: its envelope first, its time as the lines print it, then its kind's fields as recorded. */
export function eventRows(row: EventRow): [string, string][] {
  const rows: [string, string][] = [];
  for (const key of ENVELOPE) {
    if (!(key in row) || row[key] === undefined || row[key] === null || row[key] === false) continue;
    rows.push(key === 't' ? ['time', clock(row.t)] : [key, cell(row[key])]);
  }
  for (const [key, value] of Object.entries(row)) {
    if (ENVELOPE.includes(key) || NOT_SHOWN.has(key) || value === undefined || value === null || value === false) continue;
    rows.push([printable(key, 40), cell(value)]);
  }
  return rows;
}

/** The Requests tab's rows: every request of the capture once, in the index's order, a live channel's entries as one, in the place of its first. */
export function requestRows(timeline: Timeline): TimelineRequest[] {
  return timeline.requests;
}

/** Whether the Requests tab's filter finds a request: in its method, status, URL or operation, without regard to case. */
export function requestMatches(request: TimelineRequest, needle: string): boolean {
  const wanted = needle.trim().toLowerCase();
  if (!wanted) return true;
  const { row } = request;
  return `${row.method ?? ''} ${row.status ?? ''} ${row.url ?? ''} ${row.op ?? ''}`.toLowerCase().includes(wanted);
}

/** The n of the last of `rows`, or null for none: Refresh asks for the rows after it. */
export function lastEvent(rows: readonly EventRow[]): number | null {
  let last: number | null = null;
  for (const row of rows) if (Number.isSafeInteger(row.n) && (last === null || (row.n as number) > last)) last = row.n as number;
  return last;
}

/** `rows` with those of `more` after its last, as view=events&after gives them, and none twice. */
export function mergeEvents(rows: readonly EventRow[], more: readonly EventRow[]): EventRow[] {
  const last = lastEvent(rows);
  return [...rows, ...more.filter((row) => Number.isSafeInteger(row.n) && (last === null || (row.n as number) > last))];
}
