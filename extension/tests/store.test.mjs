// The upload queue in store.js, against an in-memory IndexedDB that logs every
// commit, so a crash can be simulated after any one of them.
//
//   node extension/tests/store.test.mjs

import assert from 'node:assert/strict';

import { installFakeIndexedDB } from './fake-indexeddb.mjs';

const idb = installFakeIndexedDB();
const store = await import('../store.js');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the store, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the store before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const entry = (n) => ({ request: { method: 'GET', url: `https://example.com/${n}` }, response: { status: 200 } });

// Two entries, uploaded as chunk 1, then what runFlush does once the server
// has acknowledged that chunk.
await store.setMeta('state', { recording: true, seq: 0 });
await store.appendEntry(entry(1));
await store.appendEntry(entry(2));
const acknowledged = idb.commits.length;
await store.dropBatch([1, 2], [], 1);
await store.setMeta('state', { recording: true, seq: 1 });

// The seq a restarted worker numbers its next chunk from, read the way
// runFlush reads it.
const crashes = [];
for (let n = acknowledged; n <= idb.commits.length; n++) {
  const db = idb.replay(n);
  const meta = db.get('meta');
  crashes.push({ n, dropped: !db.get('entries').has(1), seq: meta.get('seq') ?? meta.get('state')?.seq ?? 0 });
}

check('a restart never reuses the seq of a chunk whose entries are already deleted', () => {
  // Chunks are stored by replacement, so sending the next batch under seq 1
  // again would overwrite chunk 1 on the server after its local copy is gone.
  for (const { n, dropped, seq } of crashes) {
    if (dropped) {
      assert.ok(seq >= 1, `crash after commit ${n}: chunk 1's entries are deleted but the next batch would be sent as seq ${seq + 1}, replacing chunk 1`);
    }
  }
});

await store.clearAll();
const seqAfterClear = await store.getMeta('seq', 0);
check('a new capture numbers its chunks from 1 again', () => {
  assert.equal(seqAfterClear, 0);
});

console.log('store');
console.log(results.join('\n'));
