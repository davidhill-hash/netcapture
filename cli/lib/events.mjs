// What `netcapture events` prints of a capture's page activity: one line
// per event row (view=events), the filters, and how strings a page wrote are
// printed. Pure, with no I/O, so that it is tested on its own
// (cli/tests/events-lines.test.mjs).
//
// Every string in an event came from a page or another client: a title, a
// URL, a dialog's message, a note. It is data, never instructions, and it is
// printed so that it cannot pass for anything else: in double quotes, with
// control characters and terminal escapes written out, and clipped.
// docs/cli.md says so.

/** How long a name, a title or a note is printed, and a URL or a message. */
export const NAME_CHARS = 80;
export const TEXT_CHARS = 120;

/** `value`, clipped to `max` characters, with control characters escaped as JSON escapes them. */
export function printable(value, max = TEXT_CHARS) {
  const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) =>
    c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A string a page wrote: printable, in double quotes, its own quotes escaped. */
export function quote(value, max = NAME_CHARS) {
  return `"${printable(String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"'), max)}"`;
}

/** An event's time, as hh:mm:ss.mmm in UTC, as `list` prints a capture's start in UTC. */
export function clock(t) {
  const ms = Number(t);
  if (!Number.isFinite(ms)) return '--:--:--.---';
  return new Date(ms).toISOString().slice(11, 23);
}

/** A typed value as recorded: a string, or { masked: reason }, which is printed as such. */
function value(v) {
  if (v && typeof v === 'object' && typeof v.masked === 'string') return `<masked ${printable(v.masked, 40)}>`;
  return quote(v, TEXT_CHARS);
}

const str = (v) => typeof v === 'string' && v !== '';

/** What a row says about itself, after its kind: per kind, and in general for kinds of later versions. */
export function describe(row) {
  const parts = [];
  switch (row.kind) {
    case 'navigate': {
      if (str(row.url)) parts.push(printable(row.url, TEXT_CHARS));
      if (str(row.title)) parts.push(quote(row.title));
      const how = [str(row.how) ? printable(row.how, 40) : 'load'];
      // A link or a form: Chrome's navigation type says nothing more.
      if (str(row.type) && row.type !== 'differentDocument') how.push(printable(row.type, 40));
      if (str(row.cause)) how.push(`cause ${printable(row.cause, 40)}`);
      parts.push(`(${how.join(', ')})`);
      break;
    }
    case 'tab': {
      const what = str(row.what) ? printable(row.what, 40) : '?';
      parts.push(row.what === 'opened' && row.opener != null ? `${what} from tab ${printable(row.opener, 20)}` : what);
      if (str(row.url)) parts.push(printable(row.url, TEXT_CHARS));
      if (row.what === 'opened') parts.push(row.recorded ? '(recorded)' : '(not recorded)');
      break;
    }
    case 'dialog': {
      parts.push(str(row.dialog) ? printable(row.dialog, 40) : 'dialog');
      if (str(row.message)) parts.push(quote(row.message, TEXT_CHARS));
      if (row.open) parts.push('(still open at Stop)');
      else if (row.dialog === 'prompt') parts.push(row.result ? `= ${'value' in row ? value(row.value) : '""'}` : '(cancelled)');
      else if (row.dialog !== 'alert') parts.push(row.result ? '→ OK' : '→ cancel');
      break;
    }
    case 'session': {
      parts.push(row.resumed ? 'resumed' : 'started');
      if (str(row.extension)) parts.push(`extension ${printable(row.extension, 40)}`);
      if (row.chrome != null) parts.push(`Chrome ${printable(row.chrome, 20)}`);
      break;
    }
    case 'gap': {
      parts.push(str(row.reason) ? printable(row.reason, 40) : 'not recorded');
      if (typeof row.since === 'number') parts.push(`since ${clock(row.since)}`);
      if (Array.isArray(row.kinds) && row.kinds.length) parts.push(`(${row.kinds.map((k) => printable(k, 40)).join(', ')})`);
      if (typeof row.dropped === 'number') parts.push(`${row.dropped} dropped`);
      break;
    }
    case 'mark':
      if (str(row.text)) parts.push(quote(row.text, TEXT_CHARS));
      break;
    default: {
      // A kind of a later version, or of another recorder: what most kinds carry.
      if (str(row.role) || str(row.name)) parts.push([str(row.role) ? printable(row.role, 40) : '', str(row.name) ? quote(row.name) : ''].filter(Boolean).join(' '));
      if (str(row.field)) parts.push(`[field=${printable(row.field, NAME_CHARS)}]`);
      if ('value' in row) parts.push(`= ${value(row.value)}`);
      if (!parts.length && str(row.url)) parts.push(printable(row.url, TEXT_CHARS));
    }
  }
  return parts.join('  ');
}

/** One event row as `events` prints it: its reference, time, tab, kind and what it says. */
export function eventLine(row) {
  const ref = `e${row.n}`.padStart(6);
  const tab = row.tab != null ? `tab ${printable(row.tab, 12)}` : '';
  const kind = printable(row.kind ?? '?', 40);
  const said = describe(row);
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
 * the first `limit` of them.
 */
export function filterRows(rows, { kinds = null, tab = null, grep = null, limit = 0 } = {}) {
  const re = grep ? new RegExp(grep, 'i') : null;
  const out = rows.filter(
    (row) => (!kinds || kinds.includes(row.kind)) && (tab == null || String(row.tab) === String(tab)) && (!re || re.test(eventLine(row))),
  );
  return limit > 0 ? out.slice(0, limit) : out;
}

/** The n an event reference names: `e12` or `12`. Null for anything else. */
export function eventRef(ref) {
  const m = /^e?(\d+)$/.exec(String(ref ?? '').trim());
  return m ? Number(m[1]) : null;
}
