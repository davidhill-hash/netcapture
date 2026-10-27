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

/** The most events one chunk carries, however small they are. */
export const MAX_BATCH_EVENTS = 500;

/**
 * How many of the queued entries, pages and events go into the next chunk.
 *
 * `entries`, `pages` and `events` are the byteSize() of the queued items,
 * oldest first; a prefix of each queue is enough, as long as it reaches past
 * the budget. `budget` is what the chunk may hold besides its envelope (the
 * op, ids and seq, and the empty arrays, `events` among them when the chunk
 * carries any), so that the envelope plus the returned `bytes` is exactly the
 * chunk's size: each item after the first in its array adds a comma.
 *
 * - Pages count against the budget. While an entry or an event waits they
 *   take at most half of it, oldest first, so they neither crowd the others
 *   out nor wait behind them; otherwise they take all of it. 1.0.1 sent every
 *   queued page with every chunk and did not count them, so a capture with
 *   many pages sent chunks the server refused however small the batch of
 *   entries got.
 * - Events (page activity, see page.js) count against it too, at most
 *   `maxEvents` of them. While an entry waits, pages and events together
 *   take at most half of the budget, so a burst of page activity never
 *   holds the requests back; otherwise events take what the pages leave. A
 *   batch may carry events and nothing else.
 * - While an entry waits, pages and events also take no more than the
 *   oldest entry leaves of the budget, so that it goes with them only when
 *   it fits beside them. An entry larger than the budget goes alone: a body
 *   that fits the server's limit on its own is never cut for the pages and
 *   events beside it, which can always go in the next chunk.
 * - The oldest entry always goes, even over the budget: an entry the server
 *   refuses on its own size is then cut down to the limit its 413 states
 *   (see fitEntry() in capture.js) rather than holding up every entry behind
 *   it. Further entries go while they fit, up to `maxEntries`.
 * - With no entry waiting, the oldest event always goes, and pages take no
 *   more than it leaves, so that an event cut down to fit a chunk on its
 *   own (see fitBeforeSend() in background.js) is never refused for the
 *   pages beside it. With neither waiting, the oldest page always goes.
 *
 * Returns { entries, pages, events, bytes }: how many of each, and their size.
 */
export function selectBatch({ entries, pages, events = [], budget, maxEntries = Infinity, maxEvents = MAX_BATCH_EVENTS }) {
  let bytes = 0;
  let pageCount = 0;
  let eventCount = 0;
  let entryCount = 0;
  const cost = (size, count) => size + (count ? 1 : 0);

  // What pages and events may take beside a waiting entry: nothing beside
  // one larger than the budget. With only events waiting, pages take what
  // the oldest of them leaves, as it always goes.
  const beside = entries.length ? Math.min(budget / 2, budget - entries[0]) : budget;
  const pageBudget = entries.length ? beside : events.length ? Math.min(budget / 2, budget - events[0]) : budget;
  while (pageCount < pages.length) {
    const next = cost(pages[pageCount], pageCount);
    if (bytes + next > pageBudget && (pageCount || entries.length || events.length)) break;
    bytes += next;
    pageCount += 1;
  }

  const eventBudget = beside;
  while (eventCount < events.length && eventCount < maxEvents) {
    const next = cost(events[eventCount], eventCount);
    if (bytes + next > eventBudget && (eventCount || entries.length)) break;
    bytes += next;
    eventCount += 1;
  }

  while (entryCount < entries.length && entryCount < maxEntries) {
    const next = cost(entries[entryCount], entryCount);
    if (entryCount && bytes + next > budget) break;
    bytes += next;
    entryCount += 1;
  }

  return { entries: entryCount, pages: pageCount, events: eventCount, bytes };
}
