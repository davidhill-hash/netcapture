// What goes into one upload: batch.js, measured as a server measures a chunk.
//
//   node extension/tests/batch.test.mjs

import assert from 'node:assert/strict';

import { byteSize, selectBatch, utf8Length } from '../batch.js';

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
  assert.deepEqual(selectBatch({ entries: [], pages: [], budget: 1000 }), { entries: 0, pages: 0, bytes: 0 }));

check('entries are taken oldest first while they fit, a comma between each', () => {
  // 300 + 1 + 300 + 1 + 300 = 902; a fourth would make 1203.
  assert.deepEqual(selectBatch({ entries: [300, 300, 300, 300], pages: [], budget: 1000 }), { entries: 3, pages: 0, bytes: 902 });
  // Exactly at the budget is in.
  assert.deepEqual(selectBatch({ entries: [499, 500], pages: [], budget: 1000 }), { entries: 2, pages: 0, bytes: 1000 });
});

check('the oldest entry goes even when it alone is over the budget', () => {
  // So that the server's 413 says it is too large on its own, and it is cut down.
  assert.deepEqual(selectBatch({ entries: [5000, 10], pages: [], budget: 1000 }), { entries: 1, pages: 0, bytes: 5000 });
});

check('no more entries than maxEntries', () =>
  assert.deepEqual(selectBatch({ entries: [1, 1, 1, 1], pages: [], budget: 1000, maxEntries: 2 }), { entries: 2, pages: 0, bytes: 3 }));

check('pages count against the budget, and take at most half of it while entries wait', () => {
  // Pages 200 + 201 = 401 fit in half of 1000; a third (602) would not.
  const batch = selectBatch({ entries: [300, 300], pages: [200, 200, 200], budget: 1000 });
  assert.deepEqual(batch, { entries: 1, pages: 2, bytes: 701 });
});

check('the oldest entry goes with the pages even when together they are over the budget', () => {
  assert.deepEqual(selectBatch({ entries: [900], pages: [400], budget: 1000 }), { entries: 1, pages: 1, bytes: 1300 });
});

check('pages take the whole budget when no entry waits', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [300, 300, 300, 300], budget: 1000 }), { entries: 0, pages: 3, bytes: 902 }));

check('a page larger than the budget still goes, alone, when nothing else waits', () =>
  assert.deepEqual(selectBatch({ entries: [], pages: [5000, 10], budget: 1000 }), { entries: 0, pages: 1, bytes: 5000 }));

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
