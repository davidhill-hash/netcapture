// What the entry panel (entry.tsx) reads of a request and shows of it, apart
// from how it draws it. Pure, with no React and no I/O, so that it is tested
// on its own (lib/tests/entry-view.test.mjs).
//
// A live channel is recorded as its handshake and a segment of its frames
// every ten seconds or 256 KB, so a socket left open for an hour is hundreds
// of entries; an imported HAR can hold entries that do not join at all. What
// the panel reads, and the text it draws, are bounded whatever the request
// holds, and the panel says what it left out: the whole entry is in the HAR
// file and in `netcapture entry`.

/** Characters of a request or response body shown before truncation. */
export const BODY_LIMIT = 20_000;
/** The most of a live channel's entries read for the panel: its handshake and its first segments. */
export const ENTRIES_READ = 20;
/** The most frames of each of a channel's lists shown, and the characters of each frame's data. */
export const FRAMES_SHOWN = 200;
export const FRAME_LIMIT = 2_000;

/** A channel's lists of frames, as cli/lib/normalise.mjs joins them. */
const FRAME_KEYS = ['_webSocketMessages', '_eventSourceMessages'];

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = (n: number): string => n.toLocaleString('en-US');

/** The rows of a request to read, at most ENTRIES_READ of them, from its first, and how many are left. */
export function entryReads(rows: readonly number[]): { read: number[]; left: number } {
  return { read: rows.slice(0, ENTRIES_READ), left: Math.max(0, rows.length - ENTRIES_READ) };
}

/** What trimEntry() made of an entry: the value to draw, whether a body or a frame's data was cut, and how many frames were left out. */
export interface Trimmed {
  value: unknown;
  truncated: boolean;
  framesLeft: number;
}

/**
 * An entry, or a list of entries that did not join, as the panel draws it:
 * each request and response body cut to BODY_LIMIT characters, each list of
 * frames to its first FRAMES_SHOWN, with a last item that says how many more
 * there were, and each frame's data to FRAME_LIMIT. Copies the objects along
 * the path it edits, so the entry itself is unchanged and re-rendering does
 * not truncate an already truncated value.
 */
export function trimEntry(entry: unknown): Trimmed {
  let truncated = false;
  let framesLeft = 0;
  const cut = (text: unknown, max: number): unknown => {
    if (typeof text !== 'string' || text.length <= max) return text;
    truncated = true;
    return `${text.slice(0, max)}… [${count(text.length - max)} more characters]`;
  };
  /** `holder` with `holder[key]` replaced by what `edit` makes of it, when it is an object. */
  const within = (holder: Record<string, unknown>, key: string, edit: (inner: Record<string, unknown>) => void) => {
    const inner = holder[key];
    if (!isObject(inner)) return;
    const copy = { ...inner };
    edit(copy);
    holder[key] = copy;
  };

  const one = (value: unknown): unknown => {
    if (!isObject(value)) return value;
    const copy = { ...value };
    within(copy, 'request', (req) => within(req, 'postData', (post) => (post.text = cut(post.text, BODY_LIMIT))));
    within(copy, 'response', (res) => within(res, 'content', (body) => (body.text = cut(body.text, BODY_LIMIT))));
    for (const key of FRAME_KEYS) {
      const frames = copy[key];
      if (!Array.isArray(frames)) continue;
      const shown: unknown[] = frames.slice(0, FRAMES_SHOWN).map((frame) => (isObject(frame) && 'data' in frame ? { ...frame, data: cut(frame.data, FRAME_LIMIT) } : frame));
      if (frames.length > FRAMES_SHOWN) {
        framesLeft += frames.length - FRAMES_SHOWN;
        shown.push(`… ${count(frames.length - FRAMES_SHOWN)} more frames`);
      }
      copy[key] = shown;
    }
    return copy;
  };

  const value = Array.isArray(entry) ? entry.map(one) : one(entry);
  return { value, truncated, framesLeft };
}

/**
 * What JSON.stringify leaves as itself in a string and a line must not hold:
 * C1 controls, the line and paragraph separators, format characters (those
 * that reorder a line among them, such as U+202E) and unpaired surrogates.
 * It escapes C0 controls itself, and its own line breaks are the layout.
 */
const RAW = /[\u007f-\u009f\p{Zl}\p{Zp}\p{Cf}\p{Cs}]/gu;

/**
 * `value` as the panel draws it: its JSON, laid out, with what RAW names
 * written as the \u escape JSON reads back, as cli/lib/events.mjs writes
 * what a page wrote, so that a frame or a body cannot reorder what is drawn
 * around it.
 */
export function entryText(value: unknown): string {
  return (JSON.stringify(value, null, 2) ?? String(value)).replace(RAW, (c) => {
    let out = '';
    for (let i = 0; i < c.length; i++) out += `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`;
    return out;
  });
}
