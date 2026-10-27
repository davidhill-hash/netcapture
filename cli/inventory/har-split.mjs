// The incremental HAR splitter: a HAR read a piece at a time, as it arrives
// from a server's download or from a file, gives each element of its
// `log.entries`, `log.pages` and `log._events` as soon as it is complete,
// parsed on its own, and every other member of `log` (`version`, `creator`,
// `_capture`, ...) parsed whole. A capture of hundreds of megabytes is so
// read without ever holding more than one entry of it (docs/export.md,
// Reading).
//
// It tracks only what it must: the depth of what is open, whether it is
// inside a string, and after a backslash. Text is cut anywhere, in the
// middle of a string, an escape or a number included. Pure, with no I/O;
// harItems() reads a stream of bytes through it.
//
// What is not a HAR is said by where it is, never by quoting it: JSON.parse's
// message quotes the text it could not read, and a HAR is a page's and a
// server's bytes, which a terminal would run as escapes.

import { quote } from '../lib/events.mjs';

const WHITESPACE = new Set([32, 9, 10, 13]);
const ITEMS = Object.freeze({ entries: 'entry', pages: 'page', _events: 'event' });

/**
 * A splitter: write(text) gives the items the text completes, end() those
 * left and checks that the HAR ended. Each item is { kind, n, value }, kind
 * `entry`, `page` or `event`, `n` its place in its array from 0, or
 * { kind: 'member', name, value } for another member of `log`. A member
 * whose text is over `memberMax` characters is { kind: 'member', name,
 * value: undefined, skipped: true }. With `items: false`, an element of
 * those arrays is read past, neither kept nor parsed, as { kind, n,
 * skipped: true }: a reader of the other members only, as of a
 * `_capture` that follows the entries, goes through a HAR so at less
 * cost. What is not a HAR throws.
 */
export function createHarSplitter({ memberMax = 4_000_000, items = true } = {}) {
  // The containers open outside an item: { array, role, expectKey }. `role`
  // is 'root', 'log', or an item kind for the arrays that are split.
  const stack = [];
  let inString = false;
  let escaped = false;
  let key = null;
  let lastKey = null;
  let rootSeen = false;
  let closed = false;
  // How many characters were written before the text being read.
  let before = 0;
  // The item being read: { kind, name, at, depth, primitive, parts, size }.
  let item = null;
  const counts = { entry: 0, page: 0, event: 0 };

  const notHar = (why) => {
    throw new Error(`not a HAR: ${why}`);
  };

  /** The item the text so far completes, parsed, onto `out`. */
  function finish(out, last) {
    const { kind, name, at, parts, size } = item;
    item = null;
    if (kind === 'member' && size + last.length > memberMax) return out.push({ kind, name, value: undefined, skipped: true });
    if (kind !== 'member' && !items) return out.push({ kind, n: counts[kind]++, skipped: true });
    let value;
    try {
      value = JSON.parse(parts.length ? parts.join('') + last : last);
    } catch {
      notHar(`${kind === 'member' ? `its member ${quote(name, 80)}` : `${kind} ${counts[kind]}`}, at character ${at}, is not JSON`);
    }
    if (kind === 'member') out.push({ kind, name, value });
    else out.push({ kind, n: counts[kind]++, value });
  }

  function keep(text) {
    if (!text) return;
    item.size += text.length;
    // A member over its limit is counted, and not kept, nor an element read past.
    if (item.kind === 'member' ? item.size <= memberMax : items) item.parts.push(text);
  }

  function write(text) {
    const out = [];
    let from = item ? 0 : -1;
    let keyFrom = key === null ? -1 : 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) {
          inString = false;
          if (key !== null) {
            key += text.slice(keyFrom, i + 1);
            try {
              lastKey = JSON.parse(key);
            } catch {
              notHar(`a key ending at character ${before + i} is not JSON`);
            }
            key = null;
            keyFrom = -1;
          }
        }
        continue;
      }
      if (item) {
        if (item.primitive) {
          if (c === 34) {
            inString = true;
            continue;
          }
          if (c !== 44 && c !== 93 && c !== 125 && !WHITESPACE.has(c)) continue;
          finish(out, text.slice(from, i));
          from = -1;
          // The character that ended it is read as any other, below.
        } else {
          if (c === 34) inString = true;
          else if (c === 123 || c === 91) item.depth += 1;
          else if ((c === 125 || c === 93) && --item.depth === 0) {
            finish(out, text.slice(from, i + 1));
            from = -1;
          }
          continue;
        }
      }
      if (WHITESPACE.has(c)) continue;
      if (closed) notHar('something follows its end');
      const top = stack.at(-1);
      if (top && !top.array && top.expectKey) {
        if (c === 125) {
          stack.pop();
          if (!stack.length) closed = true;
          continue;
        }
        if (c !== 34) notHar(`a key expected at character ${before + i}, not ${quote(text[i], 8)}`);
        top.expectKey = false;
        inString = true;
        key = '';
        keyFrom = i;
        continue;
      }
      if (c === 58) continue;
      if (c === 44) {
        if (top && !top.array) top.expectKey = true;
        continue;
      }
      if (c === 125 || c === 93) {
        stack.pop();
        if (!stack.length) closed = true;
        continue;
      }
      // A value begins.
      const open = c === 123 || c === 91;
      if (!top) {
        if (c !== 123 || rootSeen) notHar('it is not an object');
        rootSeen = true;
        stack.push({ array: false, role: 'root', expectKey: true });
        continue;
      }
      const splits = top.role === 'log' && c === 91 && Object.hasOwn(ITEMS, lastKey);
      const kind = top.role === 'log' && !splits ? 'member' : top.array && top.role ? top.role : null;
      if (kind) {
        item = { kind, name: kind === 'member' ? lastKey : null, at: before + i, depth: open ? 1 : 0, primitive: !open, parts: [], size: 0 };
        from = i;
        if (c === 34) inString = true;
        continue;
      }
      if (open) {
        const role = top.role === 'root' && lastKey === 'log' && c === 123 ? 'log' : splits ? ITEMS[lastKey] : null;
        stack.push({ array: c === 91, role, expectKey: c === 123 });
        continue;
      }
      if (c === 34) inString = true;
      // A number, true, false or null outside what is kept: nothing to do.
    }
    if (item && from !== -1) keep(text.slice(from));
    if (key !== null && keyFrom !== -1) key += text.slice(keyFrom);
    before += text.length;
    return out;
  }

  function end() {
    const out = [];
    // A number at the very end of the text is complete only now.
    if (item?.primitive && !inString) finish(out, '');
    if (!rootSeen) notHar('it is empty');
    if (!closed || item || inString) throw new Error('the HAR ends before it is complete');
    return out;
  }

  return { write, end };
}

/**
 * The items of the HAR `stream` gives as bytes (a Node.js readable or a web
 * ReadableStream read with for await), in order: see createHarSplitter().
 */
export async function* harItems(stream, options) {
  const splitter = createHarSplitter(options);
  const decoder = new TextDecoder('utf-8', { fatal: false });
  for await (const piece of stream) {
    yield* splitter.write(typeof piece === 'string' ? piece : decoder.decode(piece, { stream: true }));
  }
  yield* splitter.write(decoder.decode());
  yield* splitter.end();
}
