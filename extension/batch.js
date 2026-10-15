// What goes into one upload. Pure: no chrome.* and no IndexedDB, so the rules
// can be tested on their own.
//
// A server refuses a chunk larger than its maxChunkBytes, counted in bytes of
// the decompressed body, which is UTF-8 JSON (see docs/protocol.md). A batch
// is measured the same way: counted in characters, as 1.0.1 counted it, a
// batch of non-ASCII text is up to three times what the server counts, and
// every such batch was refused and halved before it got through.

/** The UTF-8 length of a string, without encoding it. A lone surrogate counts as U+FFFD, as TextEncoder writes it. */
export function utf8Length(text) {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) {
      bytes += 1;
    } else if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      // A surrogate pair: two code units, four bytes.
      bytes += 2;
      i += 1;
    } else {
      bytes += 2;
    }
  }
  return bytes;
}

/** A value's size in a chunk, as a server counts it: the UTF-8 length of its JSON. */
export function byteSize(value) {
  return utf8Length(JSON.stringify(value));
}

/**
 * How many of the queued entries and pages go into the next chunk.
 *
 * `entries` and `pages` are the byteSize() of the queued items, oldest
 * first; a prefix of the queue is enough, as long as it reaches past the
 * budget. `budget` is what the chunk may hold besides its envelope (the op,
 * ids and seq, and the empty arrays), so that the envelope plus the returned
 * `bytes` is exactly the chunk's size: each item after the first in its
 * array adds a comma.
 *
 * - Pages count against the budget. While an entry waits they take at most
 *   half of it, oldest first, so they neither crowd entries out nor wait
 *   behind them; otherwise they take all of it. 1.0.1 sent every queued page
 *   with every chunk and did not count them, so a capture with many pages
 *   sent chunks the server refused however small the batch of entries got.
 * - The oldest entry always goes, even over the budget, alone with the pages:
 *   an entry the server refuses on its own size is then cut down to the limit
 *   its 413 states (see fitEntry() in capture.js) rather than holding up
 *   every entry behind it. Further entries go while they fit, up to
 *   `maxEntries`.
 * - With no entry waiting, the oldest page always goes.
 *
 * Returns { entries, pages, bytes }: how many of each, and their size.
 */
export function selectBatch({ entries, pages, budget, maxEntries = Infinity }) {
  let bytes = 0;
  let pageCount = 0;
  let entryCount = 0;
  const cost = (size, count) => size + (count ? 1 : 0);

  const pageBudget = entries.length ? budget / 2 : budget;
  while (pageCount < pages.length) {
    const next = cost(pages[pageCount], pageCount);
    if (bytes + next > pageBudget && (pageCount || entries.length)) break;
    bytes += next;
    pageCount += 1;
  }

  while (entryCount < entries.length && entryCount < maxEntries) {
    const next = cost(entries[entryCount], entryCount);
    if (entryCount && bytes + next > budget) break;
    bytes += next;
    entryCount += 1;
  }

  return { entries: entryCount, pages: pageCount, bytes };
}
