// What goes into one upload: batch.js, measured as a server measures a chunk.
//
//   node extension/tests/batch.test.mjs

import assert from 'node:assert/strict';

import { MAX_BATCH_EVENTS, byteSize, selectBatch, utf8Length } from '../batch.js';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const encoded = (text) => new TextEncoder().encode(text).length;

check('utf8Length counts what TextEncoder writes', () => {
  const samples = [
    '',
    'plain ascii',
    'café crème',
    '中文 日本語',
    'emoji \u{1f600}\u{1f680}',
    'mixed é中\u{1f600}x',
    'lone \ud800 high, lone \udc00 low, swapped \udc00\ud800',
    'high at the end \ud83d',
    '߿ࠀ￿\u{10000}\u{10ffff}',
  ];
  for (const text of samples) assert.equal(utf8Length(text), encoded(text), JSON.stringify(text));
});

check('byteSize is the UTF-8 length of the JSON, as a server counts a chunk', () => {
  const value = { url: 'https://example.com/café', text: '中\u{1f600}', n: 1 };
  assert.equal(byteSize(value), encoded(JSON.stringify(value)));
});

check('an empty queue gives an empty batch', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [], budget: 1000 }), { entries: 0, pages: 0, events: 0, bytes: 0 }));

check('entries are taken oldest first while they fit, a comma between each', () => {
  // 300 + 1 + 300 + 1 + 300 = 902; a fourth would make 1203.
  assert.deepEqual(selectBatch({ entries: [300, 300, 300, 300], pages: [], budget: 1000 }), { entries: 3, pages: 0, events: 0, bytes: 902 });
  // Exactly at the budget is in.
  assert.deepEqual(selectBatch({ entries: [499, 500], pages: [], budget: 1000 }), { entries: 2, pages: 0, events: 0, bytes: 1000 });
});

check('the oldest entry goes even when it alone is over the budget', () => {
  // So that the server's 413 says it is too large on its own, and it is cut down.
  assert.deepEqual(selectBatch({ entries: [5000, 10], pages: [], budget: 1000 }), { entries: 1, pages: 0, events: 0, bytes: 5000 });
});

check('no more entries than maxEntries', () =>
  assert.deepEqual(selectBatch({ entries: [1, 1, 1, 1], pages: [], budget: 1000, maxEntries: 2 }), { entries: 2, pages: 0, events: 0, bytes: 3 }));

check('pages count against the budget, and take at most half of it while entries wait', () => {
  // Pages 200 + 201 = 401 fit in half of 1000; a third (602) would not.
  const batch = selectBatch({ entries: [300, 300], pages: [200, 200, 200], budget: 1000 });
  assert.deepEqual(batch, { entries: 1, pages: 2, events: 0, bytes: 701 });
});

check('pages that do not fit beside the oldest entry wait, and the entry goes', () => {
  assert.deepEqual(selectBatch({ entries: [900], pages: [400], budget: 1000 }), { entries: 1, pages: 0, events: 0, bytes: 900 });
  // What the entry leaves, 100, takes the first page and not the second (100 + 1 + 60).
  assert.deepEqual(selectBatch({ entries: [900], pages: [60, 60], budget: 1000 }), { entries: 1, pages: 1, events: 0, bytes: 960 });
});

check('pages take the whole budget when no entry waits', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [300, 300, 300, 300], budget: 1000 }), { entries: 0, pages: 3, events: 0, bytes: 902 }));

check('a page larger than the budget still goes, alone, when nothing else waits', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [5000, 10], budget: 1000 }), { entries: 0, pages: 1, events: 0, bytes: 5000 }));

check("a batch's bytes plus its envelope are exactly the chunk's size", () => {
  const envelope = { op: 'chunk', captureId: '20261015-120000-café', project: 'acme-shop', seq: 12 };
  const overhead = byteSize({ ...envelope, entries: [], pages: [] });
  const entries = [
    { request: { url: 'https://example.com/é' }, response: { content: { text: '中'.repeat(50) } } },
    { request: { url: 'https://example.com/\u{1f600}' }, response: { content: { text: 'x'.repeat(80) } } },
    { request: { url: 'https://example.com/3' }, response: { content: { text: 'é'.repeat(400) } } },
  ];
  const pages = [
    { id: 'page_a_1', title: 'https://blog.example.com/café' },
    { id: 'page_a_2', title: 'https://blog.example.com/' },
  ];
  const batch = selectBatch({ entries: entries.map(byteSize), pages: pages.map(byteSize), budget: 10_000 });
  assert.deepEqual([batch.entries, batch.pages], [3, 2]);
  assert.equal(overhead + batch.bytes, byteSize({ ...envelope, entries, pages }));
  const one = selectBatch({ entries: entries.map(byteSize), pages: [], budget: byteSize(entries[0]) });
  assert.equal(overhead + one.bytes, byteSize({ ...envelope, entries: entries.slice(0, 1), pages: [] }));
});

// --- events -------------------------------------------------------------------

check('a batch takes at most 500 events', () => assert.equal(MAX_BATCH_EVENTS, 500));

check('events count against the budget, and take at most half of it while entries wait', () => {
  // Events 100 + 101 + 101 + 101 = 403 fit in half of 1000; a fifth (504) would not.
  // The entry then goes: 403 + 300 = 703, and a second would make 1004.
  assert.deepEqual(selectBatch({ entries: [300, 300], pages: [], events: [100, 100, 100, 100, 100], budget: 1000 }), {
    entries: 1,
    pages: 0,
    events: 4,
    bytes: 703,
  });
});

check('pages and events share that half, pages first', () => {
  // Pages 200; events 100 + 101 = 201 more make 401, a third 502.
  assert.deepEqual(selectBatch({ entries: [300], pages: [200], events: [100, 100, 100], budget: 1000 }), {
    entries: 1,
    pages: 1,
    events: 2,
    bytes: 701,
  });
});

check('pages take at most half while only events wait, so events are not held up behind them', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [300, 300, 300], events: [100], budget: 1000 }), {
    entries: 0,
    pages: 1,
    events: 1,
    bytes: 400,
  }));

check('a batch may hold events only, and they take the whole budget when no entry waits', () => {
  assert.deepEqual(selectBatch({ entries: [], pages: [], events: [100], budget: 1000 }), { entries: 0, pages: 0, events: 1, bytes: 100 });
  // 300 + 301 + 301 = 902; a fourth would make 1203.
  assert.deepEqual(selectBatch({ entries: [], pages: [], events: [300, 300, 300, 300], budget: 1000 }), {
    entries: 0,
    pages: 0,
    events: 3,
    bytes: 902,
  });
});

check('no more than 500 events in one batch, however small', () => {
  const batch = selectBatch({ entries: [], pages: [], events: Array(600).fill(1), budget: 100_000 });
  assert.deepEqual(batch, { entries: 0, pages: 0, events: 500, bytes: 999 });
  assert.equal(selectBatch({ entries: [], pages: [], events: Array(9).fill(1), budget: 100_000, maxEvents: 4 }).events, 4);
});

check('the oldest event goes even when it alone is over the budget, when no entry waits', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [], events: [5000, 10], budget: 1000 }), { entries: 0, pages: 0, events: 1, bytes: 5000 }));

check('an event that does not fit beside waiting entries waits, and the oldest entry goes', () =>
  assert.deepEqual(selectBatch({ entries: [300], pages: [], events: [600], budget: 1000 }), { entries: 1, pages: 0, events: 0, bytes: 300 }));

check('an entry larger than the budget goes alone, without the pages and events waiting', () => {
  // As a 3.9 MB body on Vercel, which takes 4,000,000 bytes a chunk: with
  // 120 KB of events beside it the chunk would be over, and the body cut.
  assert.deepEqual(selectBatch({ entries: [3_900_000, 10], pages: [500], events: Array(300).fill(400), budget: 1_500_000 }), {
    entries: 1,
    pages: 0,
    events: 0,
    bytes: 3_900_000,
  });
});

check('events beside an entry take no more than it leaves of the budget', () => {
  // The entry leaves 200: 100 + 1 + 100 would be 201.
  assert.deepEqual(selectBatch({ entries: [800], pages: [], events: [100, 100, 100], budget: 1000 }), { entries: 1, pages: 0, events: 1, bytes: 900 });
});

check('a batch whose oldest entry fits the budget fits it, whatever waits beside', () => {
  let seed = 7;
  const random = (n) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return 1 + (seed % n);
  };
  for (let run = 0; run < 2000; run++) {
    const budget = 200 + random(5000);
    const entries = Array.from({ length: random(6) }, () => random(budget));
    const pages = Array.from({ length: random(6) - 1 }, () => random(budget));
    const events = Array.from({ length: random(30) - 1 }, () => random(400));
    const batch = selectBatch({ entries, pages, events, budget });
    assert.ok(batch.bytes <= budget, JSON.stringify({ budget, entries, pages, events, batch }));
    assert.equal(batch.entries >= 1, true);
  }
});

check("a batch's bytes plus its envelope are exactly the chunk's size, events included", () => {
  const envelope = { op: 'chunk', captureId: '20261015-120000-café', project: 'acme-shop', seq: 3 };
  const overhead = byteSize({ ...envelope, entries: [], pages: [], events: [] });
  const entries = [{ request: { url: 'https://example.com/é' }, response: { content: { text: '中'.repeat(50) } } }];
  const pages = [{ id: 'page_a_1', title: 'https://blog.example.com/café' }];
  const events = [
    { id: 'k3f9qa.1', kind: 'navigate', t: 1789208120412.7, tab: 3, url: 'https://blog.example.com/é', title: 'Café' },
    { id: 'k3f9qa.2', kind: 'mark', t: 1789208121004.3, tab: 3, text: '中\u{1f600}' },
  ];
  const batch = selectBatch({ entries: entries.map(byteSize), pages: pages.map(byteSize), events: events.map(byteSize), budget: 10_000 });
  assert.deepEqual([batch.entries, batch.pages, batch.events], [1, 1, 2]);
  assert.equal(overhead + batch.bytes, byteSize({ ...envelope, entries, pages, events }));
});

check('outlines, the largest events at 262,144 bytes, go whole: as many as fit, and at least one, when only events wait', () => {
  const outlines = Array(8).fill(262_144);
  // 5 * 262,144 + 4 commas = 1,310,724; a sixth would make 1,572,869.
  assert.deepEqual(selectBatch({ entries: [], pages: [], events: outlines, budget: 1_500_000 }), { entries: 0, pages: 0, events: 5, bytes: 1_310_724 });
  // A server whose request limit is below one goes on getting one at a time,
  // which fitBeforeSend() in background.js cuts down to fit.
  assert.deepEqual(selectBatch({ entries: [], pages: [], events: outlines, budget: 200_000 }), { entries: 0, pages: 0, events: 1, bytes: 262_144 });
});

check('with only pages and events waiting, pages take no more than the oldest event leaves, so that the two fit together', () => {
  // An outline cut to fit a chunk on its own leaves no room for a page beside it: the page waits.
  assert.deepEqual(selectBatch({ entries: [], pages: [300], events: [199_000], budget: 199_000 }), { entries: 0, pages: 0, events: 1, bytes: 199_000 });
  assert.deepEqual(selectBatch({ entries: [], pages: [300, 300], events: [100_000], budget: 199_000 }), { entries: 0, pages: 2, events: 1, bytes: 100_601 });
  // And with no event waiting, the oldest page always goes.
  assert.deepEqual(selectBatch({ entries: [], pages: [250_000], events: [], budget: 199_000 }), { entries: 0, pages: 1, events: 0, bytes: 250_000 });
});

check('beside waiting entries, outlines take at most half of the budget, and the entries go', () =>
  // 262,144 + 1 + 262,144 = 524,289 fit in 750,000; a third would not.
  assert.deepEqual(selectBatch({ entries: [1000, 1000], pages: [], events: Array(4).fill(262_144), budget: 1_500_000 }), {
    entries: 2,
    pages: 0,
    events: 2,
    bytes: 526_290,
  }));

check('a budget of characters would have let a multi-byte batch through that bytes do not', () => {
  const entry = { response: { content: { text: 'é'.repeat(400) } } };
  const chars = JSON.stringify(entry).length;
  const bytes = byteSize(entry);
  assert.ok(bytes > chars);
  // Two such entries fit in a budget of 2 * chars + 1 characters, not bytes.
  assert.equal(selectBatch({ entries: [bytes, bytes], pages: [], budget: 2 * chars + 1 }).entries, 1);
});

console.log('batch');
console.log(results.join('\n'));
