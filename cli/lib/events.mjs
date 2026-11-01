// What `netcapture events` prints of a capture's page activity: one line
// per event row (view=events), the filters, and how strings a page wrote are
// printed. Pure, with no I/O, so that it is tested on its own
// (cli/tests/events-lines.test.mjs).
//
// Every string in an event came from a page or another client: a title, a
// URL, a dialog's message, a note, and in an event imported from a HAR or
// uploaded by another client, any member at all. It is data, never
// instructions, and it is printed so that it cannot pass for anything else:
// in double quotes, with control characters, terminal escapes and format
// characters written out, and clipped. A member that names one of a few
// words, such as a kind, a reason or a version, is printed as it is when it
// is such a word, and quoted otherwise. docs/cli.md says so.

/** How long a name, a title or a note is printed, and a URL or a message. */
export const NAME_CHARS = 80;
export const TEXT_CHARS = 120;

/**
 * What printable() writes out: control characters, the line and paragraph
 * separators, format characters (Cf), among them those that reorder a line
 * on screen (U+202A–U+202E, U+2066–U+2069) and those that are invisible, and
 * surrogates that are not paired.
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}\p{Cf}\p{Cs}]/gu;

/** `c` as JSON escapes it, one \u escape for each UTF-16 unit. */
function escaped(c) {
  if (c === '\n') return '\\n';
  if (c === '\r') return '\\r';
  if (c === '\t') return '\\t';
  let out = '';
  for (let i = 0; i < c.length; i++) out += `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return out;
}

/** `value`, clipped to `max` characters, with what UNPRINTABLE names escaped as JSON escapes it. */
export function printable(value, max = TEXT_CHARS) {
  const text = String(value).replace(UNPRINTABLE, escaped);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/** A string a page wrote: printable, in double quotes, its own quotes escaped. */
export function quote(value, max = NAME_CHARS) {
  return `"${printable(String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"'), max)}"`;
}

/**
 * A member that names one of a few words, such as a kind, a reason, a
 * version or a tab: printed as it is when it is one word of letters, digits
 * and `_ . : @ + - [ ]`, and quoted otherwise, so that a made-up one cannot
 * pass for the CLI's own words.
 */
export function token(value, max = 40) {
  const text = String(value);
  return text.length <= max && /^[A-Za-z0-9_.:@+\-[\]]+$/.test(text) ? text : quote(text, max);
}

/** `text` clipped to `max` characters, the last an ellipsis when it was cut. */
const clipped = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/**
 * A string a page wrote that is a place or a URL: as it is, clipped to
 * `max`, when it is printable ASCII with no space, quote, backslash or
 * parenthesis; quoted otherwise. `fields` prints places and URLs so.
 */
export function plain(value, max = TEXT_CHARS) {
  const text = String(value);
  if (!/^[\x21-\x7e]+$/.test(text) || /[()"\\]/.test(text)) return quote(text, max);
  return clipped(text, max);
}

/**
 * A string in the last columns of a table, a URL, or with `spaces` an
 * error: as it is, clipped to `max`, when it is printable ASCII, with no
 * space unless `spaces`; quoted otherwise. `index` and `search` print a
 * request's URL and error so, as release 1.0 printed what Chrome and the
 * extension write, which is such text, and escape anything else an entry
 * can hold, as a server's bytes in a WebSocket's error or an imported HAR.
 */
export function ascii(value, max = TEXT_CHARS, { spaces = false } = {}) {
  const text = String(value);
  if (!(spaces ? /^[\x20-\x7e]+$/ : /^[\x21-\x7e]+$/).test(text)) return quote(text, max);
  return clipped(text, max);
}

/** The numbers of event rows by their ids, as describe() takes them: the first row of each id. */
export function idsOf(rows) {
  const ids = new Map();
  for (const row of Array.isArray(rows) ? rows : []) if (row && typeof row.id === 'string' && num(row.n) && !ids.has(row.id)) ids.set(row.id, row.n);
  return ids;
}

/**
 * An event's time, as hh:mm:ss.mmm in UTC, as `list` prints a capture's start
 * in UTC; dashes for no time: what is not a number, or a number no Date
 * holds, as another client can write (beyond ±8.64e15 ms).
 */
export function clock(t) {
  const date = new Date(typeof t === 'number' ? t : NaN);
  if (Number.isNaN(date.getTime())) return '--:--:--.---';
  return date.toISOString().slice(11, 23);
}

/**
 * The nearest event of `kind` (snapshot or screenshot) taken at or after
 * `moment`: of the tab `tab` unless it is null, of a top frame, and not one
 * that was skipped. What `netcapture snapshot` and `screenshot` open for an
 * event or a request, and the web UI's event panel shows. Null for none.
 */
export function nearestTaken(rows, kind, moment, tab = null) {
  let best = null;
  for (const row of rows) {
    if (row?.kind !== kind || typeof row.skipped === 'string' || row.top === false || typeof row.t !== 'number' || !(row.t >= moment)) continue;
    if (tab != null && row.tab !== tab) continue;
    if (best === null || row.t < best.t || (row.t === best.t && row.n < best.n)) best = row;
  }
  return best;
}

/** A typed value as recorded: a string, or { masked: reason }, which is printed as such. */
function value(v) {
  if (v && typeof v === 'object' && typeof v.masked === 'string') return `<masked ${token(v.masked)}>`;
  return quote(v, TEXT_CHARS);
}

const str = (v) => typeof v === 'string' && v !== '';
const num = (v) => typeof v === 'number' && Number.isFinite(v);

/** An action's target as its row names it: its role and its name, and for some its field. */
function target(row, { field = false } = {}) {
  const parts = [];
  const named = [str(row.role) ? token(row.role) : '', str(row.name) ? quote(row.name) : ''].filter(Boolean).join(' ');
  if (named) parts.push(named);
  if (field && str(row.field)) parts.push(`[field=${token(row.field, NAME_CHARS)}]`);
  return parts;
}

/** A path a page wrote, as a submit's action: as it is when it is plain, quoted otherwise. */
const path = (value) => (/^[\x21-\x7e]+$/.test(value) && !/[()"\\]/.test(value) && value.length <= TEXT_CHARS ? value : quote(value, TEXT_CHARS));

const KEY_MODS = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta' };

/** A size in bytes as `list` prints sizes: 12B, 47.1K, 3.2M. */
function size(n) {
  if (!num(n) || n < 0) return '';
  if (n < 1) return '0B';
  const units = ['B', 'K', 'M', 'G'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)}${units[i]}`;
}

/** A media type, as a file's: as it is when it reads as one, quoted otherwise. */
const mime = (v) => (v.length <= 80 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(v) ? v : quote(v));

/** A signed whole number, as a drag's distance: +12, -80. */
const signed = (n) => (n < 0 ? `-${token(-n, 12)}` : `+${token(n, 12)}`);

/** Why an outline, a snapshot or a screenshot was taken, what it was taken after (e<n>), and what cut it short. */
function whyTaken(row, ids, kind) {
  const why = [str(row.reason) ? token(row.reason) : kind];
  const n = str(row.of) ? ids?.get(row.of) : undefined;
  if (n != null) why.push(`after e${token(n, 12)}`);
  else if (str(row.of)) why.push(`after ${token(row.of, 64)}`);
  if (str(row.truncated)) why.push(`cut short (${token(row.truncated)})`);
  return why;
}

/**
 * What a row says about itself, after its kind: per kind, and in general
 * for kinds of later versions. `ids` maps event ids to their numbers, for a
 * link to name the event it links as e<n>.
 */
export function describe(row, ids = null) {
  const parts = [];
  switch (row.kind) {
    case 'navigate': {
      if (str(row.url)) parts.push(quote(row.url, TEXT_CHARS));
      if (str(row.title)) parts.push(quote(row.title));
      const how = [str(row.how) ? token(row.how) : 'load'];
      // A link or a form: Chrome's navigation type says nothing more.
      if (str(row.type) && row.type !== 'differentDocument') how.push(token(row.type));
      if (str(row.cause)) how.push(`cause ${token(row.cause)}`);
      parts.push(`(${how.join(', ')})`);
      break;
    }
    case 'tab': {
      const what = str(row.what) ? token(row.what) : '?';
      parts.push(row.what === 'opened' && row.opener != null ? `${what} from tab ${token(row.opener, 20)}` : what);
      if (str(row.url)) parts.push(quote(row.url, TEXT_CHARS));
      if (row.what === 'opened') parts.push(row.recorded ? '(recorded)' : '(not recorded)');
      break;
    }
    case 'dialog': {
      parts.push(str(row.dialog) ? token(row.dialog) : 'dialog');
      if (str(row.message)) parts.push(quote(row.message, TEXT_CHARS));
      if (row.open) parts.push('(still open at Stop)');
      else if (row.dialog === 'prompt') parts.push(row.result ? `= ${'value' in row ? value(row.value) : '""'}` : '(cancelled)');
      else if (row.dialog !== 'alert') parts.push(row.result ? '→ OK' : '→ cancel');
      break;
    }
    case 'session': {
      parts.push(row.resumed ? 'resumed' : 'started');
      if (str(row.extension)) parts.push(`extension ${token(row.extension)}`);
      if (row.chrome != null) parts.push(`Chrome ${token(row.chrome, 20)}`);
      break;
    }
    case 'gap': {
      parts.push(str(row.reason) ? token(row.reason) : 'not recorded');
      if (typeof row.since === 'number') parts.push(`since ${clock(row.since)}`);
      if (Array.isArray(row.kinds) && row.kinds.length) parts.push(`(${row.kinds.map((k) => token(k)).join(', ')})`);
      if (typeof row.dropped === 'number') parts.push(`${row.dropped} dropped`);
      break;
    }
    case 'mark':
      if (str(row.text)) parts.push(quote(row.text, TEXT_CHARS));
      break;
    case 'click': {
      parts.push(...target(row, { field: true }));
      // A target never described says nothing: where it was, then.
      if (!parts.length && num(row.x) && num(row.y)) parts.push(`at ${token(row.x, 12)},${token(row.y, 12)}`);
      const how = row.button === 2 ? 'right' : row.button === 1 ? 'middle' : row.count === 2 ? 'double' : row.count === 0 ? 'keyboard' : null;
      if (how) parts.push(`(${how})`);
      break;
    }
    case 'submit': {
      parts.push(str(row.name) ? `form ${quote(row.name)}` : 'form');
      const how = [[str(row.method) ? token(row.method) : '', str(row.action) ? path(row.action) : ''].filter(Boolean).join(' ')];
      if (str(row.override)) how.push(`override ${token(row.override)}`);
      if (how[0] || how.length > 1) parts.push(`(${how.filter(Boolean).join(', ')})`);
      break;
    }
    case 'key': {
      const mods = Array.isArray(row.mods) ? row.mods.filter((m) => Object.hasOwn(KEY_MODS, m)).map((m) => KEY_MODS[m]) : [];
      const key = str(row.key) ? token(row.key) : '?';
      parts.push(mods.length ? `${mods.join('+')}+${key}` : key);
      const where = target(row);
      if (where.length) parts.push(`in ${where.join(' ')}`);
      break;
    }
    case 'scroll': {
      parts.push(...target(row));
      if (num(row.x) && num(row.y)) parts.push(`to ${token(row.x, 12)},${token(row.y, 12)}${num(row.maxY) ? ` of ${token(row.maxY, 12)}` : ''}`);
      break;
    }
    case 'input': {
      parts.push(...target(row, { field: true }));
      if (row.state === 'start') {
        parts.push('(typing)');
        break;
      }
      if ('value' in row) parts.push(`= ${value(row.value)}`);
      const how = [];
      if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(row.role)) how.push(row.checked ? 'checked' : 'unchecked');
      if (row.via === 'option') how.push(str(row.optionValue) ? `option, value ${quote(row.optionValue)}` : 'option');
      else if (str(row.via)) how.push(token(row.via));
      if (Array.isArray(row.selected) && row.selected.length) how.push(`option ${row.selected.map((s) => quote(s)).join(', ')}`);
      if (row.truncated) how.push('truncated');
      if (how.length) parts.push(`(${how.join(', ')})`);
      break;
    }
    case 'file': {
      parts.push(...target(row, { field: true }));
      const files = Array.isArray(row.files) ? row.files.filter((f) => f && typeof f === 'object') : [];
      if (files.length) parts.push(files.map((f) => [quote(f.name ?? ''), size(f.size), str(f.type) ? mime(f.type) : ''].filter(Boolean).join(' ')).join(', '));
      if (num(row.more) && row.more > 0) parts.push(`+${token(row.more, 12)} more`);
      if (str(row.via)) parts.push(`(${token(row.via)})`);
      break;
    }
    case 'drag': {
      if (str(row.via)) parts.push(`(${token(row.via)})`);
      if (num(row.dx) && num(row.dy)) parts.push(`by ${signed(row.dx)},${signed(row.dy)}`);
      break;
    }
    case 'outline': {
      // What the page showed: its title and how much of it, why, and what it was taken after.
      if (str(row.title)) parts.push(quote(row.title));
      if (str(row.skipped)) {
        parts.push(`skipped (${token(row.skipped)})`);
      } else if (num(row.nodes)) {
        parts.push(`${token(row.nodes, 12)} node${row.nodes === 1 ? '' : 's'}${num(row.total) ? ` of ${token(row.total, 12)}` : ''}`);
      }
      parts.push(`(${whyTaken(row, ids, 'outline').join(', ')})`);
      break;
    }
    case 'snapshot': {
      // Which page, how much of it, or that it was not taken; why, and what it was taken after.
      if (str(row.title)) parts.push(quote(row.title));
      else if (str(row.url)) parts.push(quote(row.url, TEXT_CHARS));
      if (str(row.skipped)) {
        parts.push(`skipped (${token(row.skipped)})`);
      } else {
        if (num(row.nodes)) parts.push(`${token(row.nodes, 12)} node${row.nodes === 1 ? '' : 's'}`);
        if (num(row.bytes)) parts.push(size(row.bytes));
      }
      const why = whyTaken(row, ids, 'snapshot');
      if (num(row.missing) && row.missing > 0) why.push(`${token(row.missing, 12)} missing`);
      parts.push(`(${why.join(', ')})`);
      break;
    }
    case 'screenshot': {
      if (str(row.skipped)) parts.push(`skipped (${token(row.skipped)})`);
      else if (num(row.w) && num(row.h)) parts.push(`${token(row.w, 12)}x${token(row.h, 12)}`);
      parts.push(`(${whyTaken(row, ids, 'screenshot').join(', ')})`);
      break;
    }
    case 'log': {
      // What the browser logged: its level and source, its text, the URL and line it names, and its request.
      parts.push([str(row.level) ? token(row.level) : 'log', str(row.source) ? token(row.source) : ''].filter(Boolean).join(' '));
      if (str(row.text)) parts.push(quote(row.text, TEXT_CHARS));
      if (str(row.url)) parts.push(`${quote(row.url, TEXT_CHARS)}${num(row.line) ? ` line ${token(row.line, 12)}` : ''}`);
      if (row.worker) parts.push('(worker)');
      // The request it is about, as a link names it: its _requestId.
      if (str(row.req)) parts.push(`req ${token(row.req, 64)}`);
      break;
    }
    case 'storage': {
      // An area of an origin's storage: what changed, the key and its value, as recorded.
      parts.push([str(row.area) ? token(row.area) : 'storage', str(row.op) ? token(row.op) : ''].filter(Boolean).join(' '));
      if (row.op === 'baseline') {
        if (num(row.items)) {
          const of = num(row.total) && row.total !== row.items ? ` of ${token(row.total, 12)}` : '';
          const part = num(row.part) && num(row.parts) ? ` (part ${token(row.part, 12)} of ${token(row.parts, 12)})` : '';
          parts.push(`${token(row.items, 12)} key${row.items === 1 ? '' : 's'}${of}${part}`);
        }
      } else if (str(row.key)) {
        let said = quote(row.key);
        if ('value' in row) said += ` = ${value(row.value)}${row.truncated ? ' (truncated)' : ''}`;
        else if (num(row.bytes)) said += ` = <${size(row.bytes)}>`;
        else if (num(row.chars)) said += ` = <${token(row.chars, 12)} characters, not read>`;
        parts.push(said);
      }
      if (str(row.origin)) parts.push(plain(row.origin));
      break;
    }
    case 'idb': {
      // A database's schema, by its name and version, or that it is gone.
      parts.push(`${str(row.op) ? token(row.op) : 'idb'}${str(row.db) ? ` ${quote(row.db)}` : ''}${num(row.version) ? ` v${token(row.version, 12)}` : ''}`);
      if (num(row.stores)) {
        const counts = [`${token(row.stores, 12)} store${row.stores === 1 ? '' : 's'}`];
        // A store the agent stopped counting holds more records than it says.
        if (num(row.records)) counts.push(`${row.recordsOver ? 'over ' : ''}${token(row.records, 12)} record${row.records === 1 && !row.recordsOver ? '' : 's'}`);
        parts.push(`${counts.join(', ')}${num(row.more) && row.more > 0 ? ` (+${token(row.more, 12)} not recorded)` : ''}`);
      }
      if (str(row.origin)) parts.push(plain(row.origin));
      break;
    }
    case 'link': {
      // What was entered (e<n>), where a request sent it, and how they compare.
      const n = str(row.e) ? ids?.get(row.e) : undefined;
      parts.push(n != null ? `e${token(n, 12)}` : str(row.e) ? `event ${token(row.e, 64)}` : 'e?');
      if (str(row.at)) parts.push(/^[\x21-\x7e]+$/.test(row.at) && !/[()"\\]/.test(row.at) && row.at.length <= TEXT_CHARS ? row.at : quote(row.at, TEXT_CHARS));
      if (str(row.req)) parts.push(`req ${token(row.req, 64)}`);
      if (str(row.match) && row.match !== 'exact') parts.push(`(${token(row.match)})`);
      if (str(row.masked)) parts.push(`<masked ${token(row.masked)}>`);
      break;
    }
    default: {
      // A kind of a later version, or of another recorder: what most kinds carry.
      if (str(row.role) || str(row.name)) parts.push([str(row.role) ? token(row.role) : '', str(row.name) ? quote(row.name) : ''].filter(Boolean).join(' '));
      if (str(row.field)) parts.push(`[field=${token(row.field, NAME_CHARS)}]`);
      if ('value' in row) parts.push(`= ${value(row.value)}`);
      if (!parts.length && str(row.url)) parts.push(quote(row.url, TEXT_CHARS));
    }
  }
  return parts.join('  ');
}

/** One event row as `events` prints it: its reference, time, tab, kind and what it says. `ids` as describe() takes them. */
export function eventLine(row, ids = null) {
  const ref = `e${token(row.n, 12)}`.padStart(6);
  const tab = row.tab != null ? `tab ${token(row.tab, 12)}` : '';
  const kind = row.kind != null ? token(row.kind) : '?';
  const said = describe(row, ids);
  return `${ref}  ${clock(row.t)}  ${tab.padEnd(7)}  ${kind.padEnd(9)}${said ? ` ${said}` : ''}`.trimEnd();
}

/** A comma-separated list, as --kind takes it: its names, or null for none. */
export function listOf(text) {
  if (text == null) return null;
  const names = String(text)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length ? names : null;
}

/**
 * The rows `events` prints: those of the kinds asked for, in the tab asked
 * for, whose line `grep` (a case-insensitive regular expression) finds,
 * the first `limit` of them. `ids` as describe() takes them.
 */
export function filterRows(rows, { kinds = null, tab = null, grep = null, limit = 0, ids = null } = {}) {
  const re = grep ? new RegExp(grep, 'i') : null;
  const out = rows.filter(
    (row) => (!kinds || kinds.includes(row.kind)) && (tab == null || String(row.tab) === String(tab)) && (!re || re.test(eventLine(row, ids))),
  );
  return limit > 0 ? out.slice(0, limit) : out;
}

/** The n an event reference names: `e12` or `12`. Null for anything else. */
export function eventRef(ref) {
  const m = /^e?(\d+)$/.exec(String(ref ?? '').trim());
  return m ? Number(m[1]) : null;
}
