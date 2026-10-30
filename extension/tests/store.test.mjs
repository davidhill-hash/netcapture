// The upload queue in store.js, against an in-memory IndexedDB that logs every
// commit, so a crash can be simulated after any one of them, and that can be
// seeded with what an older release left.
//
//   node extension/tests/store.test.mjs

import assert from 'node:assert/strict';

import { installFakeIndexedDB } from './fake-indexeddb.mjs';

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
const page = (n) => ({ id: `page_x_${n}`, title: `https://example.com/${n}` });
const batchOf = (entries, seq) => ({ seq, keys: entries, pageKeys: [] });

/** A fresh database, seeded as `seed` says, and a store module of its own to open it. */
let instances = 0;
async function fresh(seed = null) {
  const idb = installFakeIndexedDB();
  if (seed) idb.seed(seed.version, seed.stores);
  const store = await import(`../store.js?instance=${++instances}`);
  return { idb, store };
}

// --- the seq a restarted worker numbers its next chunk from -----------------
{
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'c1', project: 'acme-shop', settings: {}, uploadEnabled: true }));
  await store.appendEntry('c1', entry(1));
  await store.appendEntry('c1', entry(2));
  // Uploaded as chunk 1, then what the upload does once the server has
  // acknowledged that chunk.
  const acknowledged = idb.commits.length;
  await store.commitBatch('c1', batchOf([1, 2], 1));

  const crashes = [];
  for (let n = acknowledged; n <= idb.commits.length; n++) {
    const db = idb.replay(n);
    crashes.push({ n, dropped: !db.get('entries').has(1), seq: db.get('captures').get('c1')?.seq ?? 0 });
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
  const record = await store.getCapture('c1');
  check('and the entries a chunk carried are counted as uploaded with it', () => assert.equal(record.uploaded, 2));
}

// --- several captures queued at once ------------------------------------------
{
  const { store } = await fresh();
  for (const id of ['first', 'second']) {
    await store.putCapture(store.newCapture({ captureId: id, project: 'acme-shop', settings: {}, uploadEnabled: true }));
  }
  // Interleaved, as when the second records while the first still uploads.
  for (const n of [1, 2, 3]) {
    await store.appendEntry('first', entry(`first-${n}`));
    await store.appendEntry('second', entry(`second-${n}`));
  }
  await store.appendPage('second', page(1));
  const first = await store.pinBatch('first', { maxEntries: 150, maxBytes: 1_000_000 });
  const second = await store.pinBatch('second', { maxEntries: 150, maxBytes: 1_000_000 });
  const countsBefore = [await store.counts('first'), await store.counts('second')];
  await store.discardCapture('first');
  const countsAfter = [await store.counts('first'), await store.counts('second')];
  const saved = await store.readAll('second');
  const records = (await store.listCaptures()).map((r) => r.captureId);

  check("a capture's batch holds its own entries and pages, oldest first", () => {
    assert.deepEqual(first.entries.map((e) => e.request.url.split('/').pop()), ['first-1', 'first-2', 'first-3']);
    assert.deepEqual(first.pages, []);
    assert.deepEqual(second.entries.map((e) => e.request.url.split('/').pop()), ['second-1', 'second-2', 'second-3']);
    assert.deepEqual(second.pages.map((p) => p.id), ['page_x_1']);
  });
  check('and is counted on its own', () =>
    assert.deepEqual(countsBefore, [{ entries: 3, pages: 0, events: 0 }, { entries: 3, pages: 1, events: 0 }]));
  check('discarding one capture leaves the other untouched', () => {
    assert.deepEqual(countsAfter, [{ entries: 0, pages: 0, events: 0 }, { entries: 3, pages: 1, events: 0 }]);
    assert.deepEqual(records, ['second']);
    assert.equal(saved.entries.length, 3);
    assert.deepEqual(saved.pages.map((p) => p.id), ['page_x_1']);
  });
  // No capture yet, as on a fresh install: IndexedDB refuses null as a key.
  const none = await store.readAll(null).catch((err) => err);
  const noneCounted = await store.counts(null).catch((err) => err);
  check('no capture holds nothing, rather than failing on a key IndexedDB refuses', () => {
    assert.deepEqual(none, { entries: [], pages: [], events: [] });
    assert.deepEqual(noneCounted, { entries: 0, pages: 0, events: 0 });
  });
}

// --- what a capture takes back ------------------------------------------------
{
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'p', project: 'acme-shop', settings: {}, uploadEnabled: true }));
  await store.putCapture(store.newCapture({ captureId: 'q', project: 'acme-shop', settings: {}, uploadEnabled: true }));
  for (const n of [1, 2, 3]) await store.appendEntry('p', entry(n));
  await store.appendEntry('q', entry(2));
  await store.appendPage('p', page(1));
  await store.appendPage('p', page(2));
  await store.appendEvent('p', { id: 'e1', kind: 'click', url: 'https://example.com/1' });
  await store.appendEvent('p', { id: 'e2', kind: 'click', url: 'https://example.com/2' });
  const pinned = await store.pinBatch('p', { maxEntries: 150, maxBytes: 1_000_000, events: true });
  const went = await store.dropQueued('p', { entry: (e) => e.request.url.endsWith('/2'), page: (p) => p.id === page(2).id, event: (e) => e.id === 'e2' });
  const left = await store.counts('p');
  const other = await store.counts('q');
  const again = await store.pinBatch('p', { maxEntries: 150, maxBytes: 1_000_000, events: true });
  check('what is taken back leaves the queue of its capture alone, and a batch pinned with it is picked again under its seq, without it', () => {
    assert.equal(went, 1);
    assert.deepEqual([left.entries, left.pages, left.events], [2, 1, 1]);
    assert.equal(other.entries, 1);
    assert.equal(again.seq, pinned.seq);
    assert.deepEqual(again.entries.map((e) => e.request.url.split('/').pop()), ['1', '3']);
    assert.deepEqual([again.pages.length, again.events.map((e) => e.id)], [1, ['e1']]);
  });
}

// --- the chunk a seq carries is pinned ---------------------------------------
{
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'p', project: 'acme-shop', settings: {}, uploadEnabled: true }));
  for (const n of [1, 2, 3]) await store.appendEntry('p', entry(n));
  await store.appendPage('p', page(1));
  const first = await store.pinBatch('p', { maxEntries: 150, maxBytes: 1_000_000 });
  // Recorded after the first attempt at seq 1, which was not acknowledged.
  for (const n of [4, 5]) await store.appendEntry('p', entry(n));
  await store.appendPage('p', page(2));
  const again = await store.pinBatch('p', { maxEntries: 150, maxBytes: 1_000_000 });
  const smaller = await store.pinBatch('p', { maxEntries: 1, maxBytes: 10 });
  const pinned = (await store.getCapture('p')).pin;
  await store.commitBatch('p', again);
  const next = await store.pinBatch('p', { maxEntries: 150, maxBytes: 1_000_000 });
  const urls = (b) => b.entries.map((e) => e.request.url.split('/').pop());

  check("a seq's batch is pinned before it is first sent, and is the same on every attempt", () => {
    assert.equal(first.seq, 1);
    assert.deepEqual([again.seq, urls(again), again.pages.map((p) => p.id)], [1, ['1', '2', '3'], ['page_x_1']]);
    assert.deepEqual([smaller.seq, urls(smaller)], [1, ['1', '2', '3']]);
    assert.deepEqual(pinned, { seq: 1, entryKeys: [1, 2, 3], pageKeys: [1], eventKeys: [] });
  });
  check('until the server acknowledges it, and the next seq takes what came after', () => {
    assert.deepEqual([next.seq, urls(next), next.pages.map((p) => p.id)], [2, ['4', '5'], ['page_x_2']]);
  });

  // A 413 for the whole batch: the server kept nothing, so a smaller one is
  // pinned in its place under the same seq.
  await store.unpin('p');
  const cut = await store.pinBatch('p', { maxEntries: 1, maxBytes: 1_000_000 });
  check('a batch refused as too large is unpinned, and a smaller one pinned under the same seq', () =>
    assert.deepEqual([cut.seq, urls(cut)], [2, ['4']]));
}

// --- events -------------------------------------------------------------------
const event = (n, kind = 'navigate') => ({ id: `k3f9qa.${n}`, kind, t: 1_789_208_120_000 + n, tab: 3 });
const ids = (list) => list.map((e) => e.id.split('.').pop());
{
  const { store } = await fresh();
  for (const id of ['ev', 'other']) {
    await store.putCapture(store.newCapture({ captureId: id, project: 'blog', settings: {}, uploadEnabled: true }));
  }
  await store.appendEntry('ev', entry(1));
  for (const n of [1, 2, 3]) await store.appendEvent('ev', event(n));
  await store.appendEvent('other', event(9));
  const counted = await store.counts('ev');
  const all = await store.readAll('ev');

  // A server without the events feature: the batch holds none of them.
  const held = await store.pinBatch('ev', { maxEntries: 150, maxBytes: 1_000_000 });
  await store.unpin('ev');
  // One with it: they go with the entry, under the same seq.
  const sent = await store.pinBatch('ev', { maxEntries: 150, maxBytes: 1_000_000, events: true });
  const pin = (await store.getCapture('ev')).pin;
  const again = await store.pinBatch('ev', { maxEntries: 150, maxBytes: 1_000_000 });
  const committed = await store.commitBatch('ev', sent);
  const left = await store.counts('ev');

  check("a capture's events are queued, counted and saved with it, apart from another capture's", () => {
    assert.deepEqual(counted, { entries: 1, pages: 0, events: 3 });
    assert.deepEqual(ids(all.events), ['1', '2', '3']);
  });
  check('a batch takes no event unless asked to, so events are held for a server that does not keep them', () => {
    assert.deepEqual([held.entries.length, held.events, held.eventKeys], [1, [], []]);
  });
  check('asked to, it takes them, oldest first, and pins them with the seq', () => {
    assert.deepEqual(ids(sent.events), ['1', '2', '3']);
    assert.deepEqual(pin, { seq: 1, entryKeys: [1], pageKeys: [], eventKeys: [1, 2, 3] });
  });
  check('a pinned batch that carried events carries them again on every attempt, asked to or not', () =>
    assert.deepEqual([again.seq, ids(again.events)], [1, ['1', '2', '3']]));
  check('acknowledged, its events are deleted and counted as uploaded', () => {
    assert.deepEqual(left, { entries: 0, pages: 0, events: 0 });
    assert.equal(committed.uploadedEvents, 3);
    assert.equal(committed.seq, 1);
  });
  await store.discardCapture('other');
  const discarded = await store.counts('other');
  check('discarding a capture deletes its events', () => assert.deepEqual(discarded, { entries: 0, pages: 0, events: 0 }));
}

{
  // A server that took the chunk but did not count its events: the entries
  // and pages are acknowledged, the events kept here.
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'kept', project: 'blog', settings: {}, uploadEnabled: true }));
  await store.appendEntry('kept', entry(1));
  await store.appendPage('kept', page(1));
  for (const n of [1, 2]) await store.appendEvent('kept', event(n));
  const batch = await store.pinBatch('kept', { maxEntries: 150, maxBytes: 1_000_000, events: true });
  const record = await store.commitBatch('kept', batch, { keepEvents: true });
  const left = await store.counts('kept');
  const saved = await store.readAll('kept');
  check('a batch whose events the server did not count keeps them, and marks the capture', () => {
    assert.deepEqual(left, { entries: 0, pages: 0, events: 2 });
    assert.deepEqual(ids(saved.events), ['1', '2']);
    assert.equal(record.eventsRefused, true);
    assert.equal(record.uploadedEvents, 0);
    assert.equal(record.uploaded, 1);
    assert.equal(record.pin, null);
  });
}

{
  // Events alone: a seq of events only.
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'only', project: 'blog', settings: {}, uploadEnabled: true }));
  for (const n of [1, 2, 3, 4]) await store.appendEvent('only', event(n));
  const first = await store.pinBatch('only', { maxEntries: 150, maxBytes: 1_000_000, events: true, maxEvents: 3 });
  check('a batch may carry events only, at most maxEvents of them', () => {
    assert.deepEqual([first.seq, first.entries, first.pages, ids(first.events)], [1, [], [], ['1', '2', '3']]);
  });
}

{
  // A pin from before events were queued, as the previous version wrote it.
  const { store } = await fresh();
  await store.putCapture({ ...store.newCapture({ captureId: 'old-pin', project: 'blog', settings: {}, uploadEnabled: true }), pin: { seq: 1, entryKeys: [1], pageKeys: [] } });
  await store.appendEntry('old-pin', entry(1));
  await store.appendEvent('old-pin', event(1));
  const batch = await store.pinBatch('old-pin', { maxEntries: 150, maxBytes: 1_000_000, events: true });
  check('a pin without event keys is read as one without events', () => {
    assert.deepEqual([batch.seq, batch.keys, batch.eventKeys, batch.events], [1, [1], [], []]);
  });
}

{
  // What the version before this one left: version 2 of the database.
  // A record as version 2 wrote it: no event fields.
  const record = {
    captureId: '20261016-090000-v2',
    project: 'blog',
    label: '',
    startedAt: 1_760_605_200_000,
    endedAt: null,
    settings: {},
    uploadEnabled: true,
    unsentStart: null,
    stopped: false,
    entries: 9,
    seq: 3,
    uploaded: 8,
    pin: { seq: 4, entryKeys: [5], pageKeys: [] },
    failures: 0,
    retryAt: null,
    lastError: null,
  };
  const { store } = await fresh({
    version: 2,
    stores: {
      entries: { autoIncrement: true, rows: [[5, { captureId: record.captureId, entry: entry(5) }]], indexes: { captureId: 'captureId' } },
      pages: { autoIncrement: true, rows: [[2, { captureId: record.captureId, page: page(2) }]], indexes: { captureId: 'captureId' } },
      meta: { rows: [['state', { recording: false, captureId: record.captureId }]] },
      captures: { keyPath: 'captureId', rows: [[record.captureId, record]] },
    },
  });
  await store.appendEvent(record.captureId, event(1));
  const counted = await store.counts(record.captureId);
  const batch = await store.pinBatch(record.captureId, { maxEntries: 150, maxBytes: 1_000_000, events: true });
  const kept = await store.getCapture(record.captureId);
  check('version 2 is upgraded in place: its queue, records and pins are kept, and an events store is added', () => {
    assert.deepEqual(counted, { entries: 1, pages: 1, events: 1 });
    assert.deepEqual(kept.pin, record.pin);
    // The batch pinned before the upgrade goes out as it was, without the event.
    assert.deepEqual([batch.seq, batch.keys, batch.events], [4, [5], []]);
  });
}

// --- blobs ---------------------------------------------------------------------
const DIGEST = (n) => `sha256:${String(n).repeat(64)}`;
const blob = (n, payload = `body ${n} `.repeat(10)) => ({ digest: DIGEST(n), bytes: payload.length, encoding: 'text', payload });
/** An entry whose response body, and with `post` its request body, refer to these blobs. */
const referring = (n, response, post = null) => ({
  request: { method: post ? 'POST' : 'GET', url: `https://example.com/${n}`, ...(post ? { postData: { mimeType: 'application/json', _blob: { digest: DIGEST(post), bytes: 1 } } } : {}) },
  response: { status: 200, content: { size: 1, mimeType: 'application/json', _blob: { digest: DIGEST(response), bytes: 1 } } },
});
/**
 * What breaks the rule that a payload lives as long as its record counts it:
 * a payload no record counts, which no one would ever delete, and a record
 * that counts one it does not have. Empty when the rule holds.
 */
const payloadsAstray = (idb) => {
  const name = (key) => key.join(' ');
  const payloads = [...idb.data.get('payloads').keys()].map(name);
  const counted = [...idb.data.get('blobs')].filter(([, row]) => row.size > 0).map(([key]) => name(key));
  return [...payloads.filter((k) => !counted.includes(k)).map((k) => `no record counts ${k}`), ...counted.filter((k) => !payloads.includes(k)).map((k) => `no payload for ${k}`)];
};
{
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'b', project: 'blog', settings: {}, uploadEnabled: true }));
  await store.appendEntry('b', referring(1, 1), [blob(1)]);
  await store.appendEntry('b', referring(2, 1, 2), [blob(1), blob(2)]);
  await store.dropQueued('b', { entry: (e) => e.request.url.endsWith('/2'), page: () => false, event: () => false });
  const [one, two] = await store.blobRows('b', [DIGEST(1), DIGEST(2)]);
  check('an entry taken back no longer uses its blobs: one nothing else names goes, and one another entry names stays', () => {
    assert.equal(one.uses, 1);
    assert.equal(two, undefined);
  });
}
{
  const { idb, store } = await fresh();
  const astray = [];
  const step = (what) => astray.push(...payloadsAstray(idb).map((problem) => `after ${what}: ${problem}`));
  for (const id of ['b1', 'b2']) await store.putCapture(store.newCapture({ captureId: id, project: 'blog', settings: {}, uploadEnabled: true }));
  // Two entries of b1 refer to blob 1, one of them to blob 2 as well; b2's
  // entry refers to blob 1 too, a record of its own.
  await store.appendEntry('b1', referring(1, 1), [blob(1)]);
  await store.appendEntry('b1', referring(2, 1, 2), [blob(1), blob(2)]);
  await store.appendEntry('b2', referring(3, 1), [blob(1)]);
  step('the entries were queued');
  const [one, two] = await store.blobRows('b1', [DIGEST(1), DIGEST(2)]);
  const other = (await store.blobRows('b2', [DIGEST(1)]))[0];
  const text = await store.blobText('b1', DIGEST(1));
  const waiting = await store.blobsWaiting('b1');
  const bytesBefore = await store.localBlobBytes();
  const commitsBefore = idb.commits.length;
  check("an entry's blobs are stored with it, in its transaction, once each, by capture", () => {
    assert.deepEqual(
      [one.uses, one.state, one.have, one.encoding, one.bytes, one.size, two.uses],
      [2, 'pending', true, 'text', blob(1).bytes, Buffer.byteLength(blob(1).payload), 1],
    );
    assert.equal(other.uses, 1);
    assert.equal(text, blob(1).payload);
    assert.deepEqual(waiting, { blobs: 2, bytes: blob(1).bytes + blob(2).bytes });
    // Blob 1 for each capture, and blob 2 once.
    assert.equal(bytesBefore, 2 * Buffer.byteLength(blob(1).payload) + Buffer.byteLength(blob(2).payload));
  });
  check('a crash leaves an entry and its blobs, records and payloads, all or none', () => {
    // Two captures' records, then one commit for each entry: the fourth
    // added the second entry and blob 2 together.
    assert.equal(commitsBefore, 5);
    const hasBlob2 = (db) => ['blobs', 'payloads'].map((name) => [...db.get(name).keys()].some((k) => k[0] === 'b1' && k[1] === DIGEST(2)));
    assert.deepEqual([idb.replay(4).get('entries').has(2), ...hasBlob2(idb.replay(4))], [true, true, true]);
    assert.deepEqual([idb.replay(3).get('entries').has(2), ...hasBlob2(idb.replay(3))], [false, false, false]);
  });

  // A reference this browser did not make, as in an entry cut down or
  // replaced: nothing is held to upload for it, so no record is made.
  await store.appendEntry('b2', referring(5, 9));
  await store.replaceEntry('b2', 3, referring(3, 9));
  step("b2's pending blob lost its last entry");
  const strange = await store.blobRows('b2', [DIGEST(9), DIGEST(1)]);
  check('an entry that refers to a blob this browser did not store adds no record of it', () => {
    assert.equal(strange[0], undefined);
    // b2's entry 3 no longer refers to blob 1, pending: its record goes.
    assert.equal(strange[1], undefined);
  });

  // The server has blob 1; the first entry is acknowledged.
  await store.markPresent('b1', [DIGEST(1)]);
  step('blob 1 was marked present');
  const firstBatch = await store.pinBatch('b1', { maxEntries: 1, maxBytes: 1_000_000 });
  await store.commitBatch('b1', firstBatch);
  step('the first batch was committed');
  const [afterFirst] = await store.blobRows('b1', [DIGEST(1)]);
  const payloadAfterFirst = await store.blobPayload('b1', DIGEST(1));
  // The second entry is sent inline, as to a server that stopped taking
  // blobs: it refers to none any more.
  const [[key2]] = [[2]];
  await store.replaceEntry('b1', key2, entry(2));
  step('the last entry of blobs 1 and 2 was replaced');
  const [oneAfter, twoAfter] = await store.blobRows('b1', [DIGEST(1), DIGEST(2)]);
  const payloadOneAfter = await store.blobPayload('b1', DIGEST(1));
  const bytesAfter = await store.localBlobBytes();
  check('a blob the server has keeps its payload while a queued entry refers to it, and only its record after', () => {
    assert.deepEqual([afterFirst.uses, afterFirst.state, payloadAfterFirst?.blob instanceof Blob], [1, 'present', true]);
    assert.deepEqual([oneAfter.uses, oneAfter.state, payloadOneAfter, oneAfter.size], [0, 'present', null, 0]);
  });
  check('a pending blob no queued entry refers to any more is deleted, and its bytes no longer counted', () => {
    assert.equal(twoAfter, undefined);
    // Nothing queued refers to a blob any more, in either capture.
    assert.equal(bytesAfter, 0);
  });
  // A later entry of b1 refers to blob 1 again: the record says the server
  // has it, and the payload is kept again, for Save .har and a resend inline.
  await store.appendEntry('b1', referring(4, 1), [blob(1)]);
  step('blob 1 was referred to again');
  const [again] = await store.blobRows('b1', [DIGEST(1)]);
  const payloadAgain = await store.blobPayload('b1', DIGEST(1));
  check("a blob referred to again is the server's still, its payload kept again while it is queued", () => {
    assert.deepEqual([again.uses, again.state, payloadAgain?.blob instanceof Blob, again.size], [1, 'present', true, Buffer.byteLength(blob(1).payload)]);
  });
  await store.discardCapture('b1');
  step('the capture was discarded');
  const gone = await store.blobRows('b1', [DIGEST(1)]);
  const kept = await store.blobRows('b2', [DIGEST(1)]);
  const payloadsLeft = idb.data.get('payloads').size;
  check('discarding a capture deletes its blobs', () => {
    assert.deepEqual(gone, [undefined]);
    assert.deepEqual(kept, [undefined]);
  });
  check('a payload lives as long as its record counts it, at every step, and none is left behind', () => {
    assert.deepEqual(astray, []);
    assert.equal(payloadsLeft, 0);
  });
}

{
  // A blob refused keeps its record, once its last entry has gone, with no
  // payload: told the server has it after all, there is nothing to let go.
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'n1', project: 'blog', settings: {}, uploadEnabled: true }));
  await store.appendEntry('n1', referring(1, 1), [blob(1)]);
  await store.markRejected('n1', new Map([[DIGEST(1), 'blob-rejected']]));
  const astrayRefused = payloadsAstray(idb);
  await store.commitBatch('n1', await store.pinBatch('n1', { maxEntries: 1, maxBytes: 1_000_000 }));
  const [refused] = await store.blobRows('n1', [DIGEST(1)]);
  await store.markPresent('n1', [DIGEST(1)]);
  const [present] = await store.blobRows('n1', [DIGEST(1)]);
  const bytes = await store.localBlobBytes();
  check('a blob refused gives up its payload at once, while an entry still refers to it', () => assert.deepEqual(astrayRefused, []));
  check('a blob with no uses marked present keeps its record, and has no payload to let go', () => {
    assert.deepEqual([refused.uses, refused.state, refused.size], [0, 'rejected', 0]);
    assert.deepEqual([present.uses, present.state, present.size], [0, 'present', 0]);
    assert.deepEqual(payloadsAstray(idb), []);
    assert.equal(bytes, 0);
  });
}

{
  // A blob's payload is written once, when it is first kept, and every
  // change of its record after (uses counted up and down, present,
  // refused) writes the record alone. Chrome's SQLite backend for
  // IndexedDB copies a Blob put into a record at the commit, and a Blob
  // read back from the database fails to copy when the page's hold on it
  // is collected meanwhile: DataError "Failed to write blobs", and the
  // whole transaction aborted, the entry whose queueing changed the record
  // with it (test/e2e/scenarios/blob-writes.mjs).
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'w1', project: 'blog', settings: {}, uploadEnabled: true }));
  const from = idb.commits.length;
  await store.appendEntry('w1', referring(1, 1), [blob(1)]);
  await store.appendEntry('w1', referring(2, 1), [blob(1)]);
  await store.appendEntry('w1', referring(3, 2), [blob(2)]);
  await store.markPresent('w1', [DIGEST(1)]);
  await store.commitBatch('w1', await store.pinBatch('w1', { maxEntries: 1, maxBytes: 1_000_000 }));
  await store.replaceEntry('w1', 3, referring(3, 2));
  await store.markRejected('w1', new Map([[DIGEST(2), 'blob-rejected']]));
  const holdsBlob = (value) => value instanceof Blob || (value !== null && typeof value === 'object' && Object.values(value).some(holdsBlob));
  const astray = payloadsAstray(idb);
  const blobWrites = idb.commits.slice(from).flatMap((ops) => ops.filter(([, op, , value]) => op === 'put' && holdsBlob(value)));
  const [row] = await store.blobRows('w1', [DIGEST(1)]);
  const text = await store.blobText('w1', DIGEST(1));
  check("a blob's payload is written once, when it is first kept: the changes of its record after it write no Blob", () => {
    assert.equal(blobWrites.length, 2, `${blobWrites.length} writes of a Blob, for two payloads: ${JSON.stringify(blobWrites.map(([name, op, key]) => [name, op, key]))}`);
    assert.deepEqual([row.uses, row.state, holdsBlob(row)], [1, 'present', false]);
    assert.equal(text, blob(1).payload);
    assert.deepEqual(astray, []);
  });
}

{
  // A write whose transaction IndexedDB aborted, as Chrome aborts one whose
  // blobs it failed to write, wrote nothing: it is tried again, whole, from
  // its reads, and kept once.
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'r1', project: 'blog', settings: {}, uploadEnabled: true }));
  idb.abort((ops) => ops.some(([name]) => name === 'entries'));
  const appended = await store.appendEntry('r1', referring(1, 1), [blob(1)]).then(() => null, (err) => err);
  const queued = await store.counts('r1');
  const [row] = await store.blobRows('r1', [DIGEST(1)]);
  const text = await store.blobText('r1', DIGEST(1));
  check('a write whose transaction was aborted is tried again, whole, and kept once', () => {
    assert.equal(appended, null, String(appended));
    assert.equal(queued.entries, 1);
    assert.deepEqual([row?.uses, text], [1, blob(1).payload]);
  });

  // A request that fails, as when the disk is full, fails its transaction
  // too: so is the record's change, read again on the next try.
  idb.fail((name, method) => name === 'captures' && method === 'put');
  const updated = await store.updateCapture('r1', (r) => ({ ...r, failures: r.failures + 1 })).then((r) => r?.failures, (err) => err);
  check('a write whose request failed is tried again too, its change applied once', () => assert.equal(updated, 1));

  // Every try aborted: the write gives up, and passes the failure on.
  for (let i = 0; i < (store.WRITE_ATTEMPTS ?? 1); i++) idb.abort((ops) => ops.some(([name]) => name === 'pages'));
  const started = Date.now();
  const failure = await store.appendPage('r1', page(1)).then(() => null, (err) => err);
  const pages = (await store.counts('r1')).pages;
  check('a write is tried 3 times at most (WRITE_ATTEMPTS), then fails with what failed it, nothing of it written', () => {
    assert.equal(store.WRITE_ATTEMPTS, 3);
    assert.equal(failure?.name, 'DataError');
    assert.equal(pages, 0);
    // A short wait between tries, not a long one.
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });
}

{
  // A failure that lasts, as a disk that stays full: every write waits on
  // the one before it, so a wait per write would hold up the whole queue,
  // and what is recorded meanwhile would pile up in the worker. The write
  // that finds it has its three tries; those after it have one each, with
  // no wait, until a write commits.
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'l1', project: 'blog', settings: {}, uploadEnabled: true }));
  const adding = (name, method) => name === 'pages' && method === 'add';
  const waits = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms > 0) waits.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  };
  const full = idb.failEvery(adding);
  const WRITES = 20;
  const lost = [];
  for (let i = 0; i < WRITES; i++) await store.appendPage('l1', page(i)).catch((err) => lost.push(err.message));
  const tries = full.tries;
  const waited = waits.splice(0);
  full.stop();
  check('a failure that lasts costs the write that finds it its three tries, and each write after it one try, with no wait', () => {
    assert.equal(lost.length, WRITES);
    assert.equal(tries, store.WRITE_ATTEMPTS + WRITES - 1);
    assert.deepEqual(waited, [50, 100]);
  });

  await store.appendPage('l1', page(100));
  idb.fail(adding);
  const again = await store.appendPage('l1', page(101)).then(() => null, (err) => err);
  const waitedAfter = waits.splice(0);
  globalThis.setTimeout = realSetTimeout;
  const queued = (await store.counts('l1')).pages;
  check('a write that commits ends it: the next failure is tried again', () => {
    assert.equal(again, null, String(again));
    assert.equal(queued, 2);
    assert.deepEqual(waitedAfter, [50]);
  });
}

{
  // The recorder state is a snapshot of the whole state, and its writes are
  // not serialised: the one a timer starts can fail just as Stop writes the
  // state that ends the capture. Tried again, it would land over Stop's,
  // and the next worker would resume a capture the person stopped.
  const { idb, store } = await fresh();
  let reached;
  const failed = new Promise((resolve) => (reached = resolve));
  idb.abort((ops) => {
    if (!ops.some(([name, , , value]) => name === 'meta' && value.recording)) return false;
    reached();
    return true;
  });
  const older = store.setMeta('state', { recording: true }).then(() => null, (err) => err);
  await failed;
  await store.setMeta('state', { recording: false });
  const failure = await older;
  await new Promise((resolve) => setTimeout(resolve, 200));
  const state = await store.getMeta('state');
  check('a state write that fails is not tried again: it would land over a newer state', () => {
    assert.equal(failure?.name, 'DataError');
    assert.deepEqual(state, { recording: false });
  });
}

{
  // Each write of the queue, its first try aborted as Chrome aborts one
  // whose blobs it could not write: run again, whole, from its reads, so
  // that what it does is done exactly once. Each `done` reads what it left.
  const seeded = async () => {
    const { idb, store } = await fresh();
    await store.putCapture(store.newCapture({ captureId: 't1', project: 'blog', settings: {}, uploadEnabled: true }));
    await store.appendEntry('t1', referring(1, 1), [blob(1)]);
    await store.appendEntry('t1', referring(2, 1), [blob(1)]);
    await store.appendEntry('t1', referring(3, 2), [blob(2)]);
    await store.appendEvent('t1', event(1));
    return { idb, store };
  };
  const uses = async (store, n) => (await store.blobRows('t1', [DIGEST(n)]))[0]?.uses;
  const writers = {
    putCapture: {
      write: (store) => store.putCapture(store.newCapture({ captureId: 't2', project: 'blog', settings: {}, uploadEnabled: true })),
      done: async (store) => (await store.getCapture('t2'))?.project,
      expected: 'blog',
    },
    updateCapture: {
      write: (store) => store.updateCapture('t1', (r) => ({ ...r, failures: r.failures + 1 })),
      done: async (store) => (await store.getCapture('t1')).failures,
      expected: 1,
    },
    discardCapture: {
      write: (store) => store.discardCapture('t1'),
      done: async (store) => [await store.getCapture('t1'), await store.counts('t1'), await store.blobPayload('t1', DIGEST(1))],
      expected: [null, { entries: 0, pages: 0, events: 0 }, null],
    },
    appendEntry: {
      write: (store) => store.appendEntry('t1', referring(4, 1), [blob(1)]),
      done: async (store) => [(await store.counts('t1')).entries, await uses(store, 1)],
      expected: [4, 3],
    },
    appendPage: {
      write: (store) => store.appendPage('t1', page(1)),
      done: async (store) => (await store.counts('t1')).pages,
      expected: 1,
    },
    appendEvent: {
      write: (store) => store.appendEvent('t1', event(2)),
      done: async (store) => (await store.counts('t1')).events,
      expected: 2,
    },
    replaceEntry: {
      write: (store) => store.replaceEntry('t1', 3, referring(3, 1)),
      done: async (store) => [await uses(store, 1), await uses(store, 2)],
      expected: [3, undefined],
    },
    replaceEvent: {
      write: (store) => store.replaceEvent('t1', 1, event(9)),
      done: async (store) => (await store.readAll('t1', ['events'])).events.map((e) => e.id),
      expected: [event(9).id],
    },
    commitBatch: {
      before: (store) => store.pinBatch('t1', { maxEntries: 1, maxBytes: 1_000_000 }),
      write: (store, batch) => store.commitBatch('t1', batch),
      done: async (store) => {
        const { seq, uploaded } = await store.getCapture('t1');
        return [seq, uploaded, (await store.counts('t1')).entries, await uses(store, 1)];
      },
      expected: [1, 1, 2, 1],
    },
    dropQueued: {
      write: (store) => store.dropQueued('t1', { entry: (e) => e.request.url.endsWith('/1'), page: () => false, event: () => true }),
      done: async (store) => [await store.counts('t1'), await uses(store, 1)],
      expected: [{ entries: 2, pages: 0, events: 0 }, 1],
    },
    markPresent: {
      write: (store) => store.markPresent('t1', [DIGEST(1)]),
      done: async (store) => (await store.blobRows('t1', [DIGEST(1)]))[0].state,
      expected: 'present',
    },
    markRejected: {
      write: (store) => store.markRejected('t1', new Map([[DIGEST(1), 'blob-rejected']])),
      done: async (store) => {
        const [row] = await store.blobRows('t1', [DIGEST(1)]);
        return [row.state, row.reason, await store.blobPayload('t1', DIGEST(1))];
      },
      expected: ['rejected', 'blob-rejected', null],
    },
  };
  for (const [name, { before, write, done, expected }] of Object.entries(writers)) {
    const { idb, store } = await seeded();
    const prepared = await before?.(store);
    let aborted = 0;
    idb.abort(() => {
      aborted += 1;
      return true;
    });
    const failure = await write(store, prepared).then(() => null, (err) => err);
    const left = await done(store);
    check(`${name} whose transaction was aborted is tried again, and what it does is done once`, () => {
      assert.equal(aborted, 1);
      assert.equal(failure, null, String(failure));
      assert.deepEqual(left, expected);
    });
  }
}

{
  // A request that fails, awaited inside a write, reaches the write before
  // the abort that follows it does.
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'q1', project: 'blog', settings: {}, uploadEnabled: true }));
  idb.fail((name, method) => name === 'captures' && method === 'get');
  const updated = await store.updateCapture('q1', (r) => ({ ...r, failures: r.failures + 1 })).then((r) => r?.failures, (err) => err);
  check('a write whose read failed is tried again, its change applied once', () => assert.equal(updated, 1));
}

{
  // A value IndexedDB cannot store is thrown as it is put, and what was put
  // before it in that transaction may still commit: trying again would
  // repeat that, and the value would be refused again.
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'v1', project: 'blog', settings: {}, uploadEnabled: true }));
  let tries = 0;
  const failure = await store.updateCapture('v1', (r) => {
    tries += 1;
    return { ...r, unstorable: () => {} };
  }).then(() => null, (err) => err);
  check('a value IndexedDB cannot store is not tried again: the write fails at once, with what refused it', () => {
    assert.equal(failure?.name, 'DataCloneError');
    assert.equal(tries, 1);
  });
}

{
  // Chrome closes a connection on an error of its own: a transaction asked
  // for after that throws, before the close event comes. The write is tried
  // again, on a new connection, as is every write after it.
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 'c1', project: 'blog', settings: {}, uploadEnabled: true }));
  idb.closeConnections();
  const failure = await store.appendPage('c1', page(1)).then(() => null, (err) => err);
  const after = await store.appendPage('c1', page(2)).then(() => null, (err) => err);
  const { pages } = await store.counts('c1');
  check('a write on a connection Chrome closed is tried again on a new one', () => {
    assert.equal(failure, null, String(failure));
    assert.equal(after, null, String(after));
    assert.equal(pages, 2);
  });
}

{
  // An open that failed is not kept: the next try opens it again.
  const { idb, store } = await fresh();
  idb.failOpen();
  const failure = await store.putCapture(store.newCapture({ captureId: 'o1', project: 'blog', settings: {}, uploadEnabled: true })).then(() => null, (err) => err);
  const record = await store.getCapture('o1');
  check('a write whose open failed is tried again, and opens the database', () => {
    assert.equal(failure, null, String(failure));
    assert.equal(record?.captureId, 'o1');
  });
}

{
  // Another capture's blobs are not touched by a discard.
  const { idb, store } = await fresh();
  for (const id of ['d1', 'd2']) await store.putCapture(store.newCapture({ captureId: id, project: 'blog', settings: {}, uploadEnabled: true }));
  await store.appendEntry('d1', referring(1, 1), [blob(1)]);
  await store.appendEntry('d2', referring(2, 1), [blob(1)]);
  await store.discardCapture('d1');
  const [mine] = await store.blobRows('d1', [DIGEST(1)]);
  const [theirs] = await store.blobRows('d2', [DIGEST(1)]);
  const left = [...idb.data.get('payloads').keys()].map(([captureId]) => captureId);
  check("discarding a capture leaves another capture's blobs, the same ones included", () => {
    assert.equal(mine, undefined);
    assert.equal(theirs.uses, 1);
  });
  check('and takes the payloads of those still waiting to upload with it', () => assert.deepEqual(left, ['d2']));
}

{
  // What the version before this one left: version 3 of the database, with
  // no blobs store.
  const record = { ...(await fresh()).store.newCapture({ captureId: '20261028-090000-v3', project: 'blog', settings: {}, uploadEnabled: true }) };
  const { store } = await fresh({
    version: 3,
    stores: {
      entries: { autoIncrement: true, rows: [[1, { captureId: record.captureId, entry: entry(1) }]], indexes: { captureId: 'captureId' } },
      pages: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      events: { autoIncrement: true, rows: [[1, { captureId: record.captureId, event: event(1) }]], indexes: { captureId: 'captureId' } },
      meta: { rows: [] },
      captures: { keyPath: 'captureId', rows: [[record.captureId, record]] },
    },
  });
  const counted = await store.counts(record.captureId);
  await store.appendEntry(record.captureId, referring(2, 7), [blob(7)]);
  const [row] = await store.blobRows(record.captureId, [DIGEST(7)]);
  const text = await store.blobText(record.captureId, DIGEST(7));
  check('version 3 is upgraded in place: its queue is kept, and the blobs and payloads stores are added', () => {
    assert.deepEqual(counted, { entries: 1, pages: 0, events: 1 });
    assert.equal(row.uses, 1);
    assert.equal(text, blob(7).payload);
  });
}

// --- snapshots: events with blobs, and the assets map ---------------------------
/** A snapshot event whose detail refers to these blobs, as its document and a part. */
const snapshotEvent = (n, ...digests) => ({
  id: `boot01.${n}`,
  kind: 'snapshot',
  t: 1_789_000_000_000 + n,
  detail: { doc: { mimeType: 'text/html', _blob: { digest: DIGEST(digests[0]), bytes: 1 } }, parts: digests.slice(1).map((d) => ({ mimeType: 'text/css', _blob: { digest: DIGEST(d), bytes: 1 } })) },
});
{
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 's1', project: 'blog', settings: {}, uploadEnabled: true }));
  await store.appendEvent('s1', snapshotEvent(1, 4, 5), [blob(4), blob(5)]);
  await store.appendEvent('s1', snapshotEvent(2, 6, 5), [blob(6), blob(5)]);
  const asset = { url: 'https://blog.example.com/a.css', item: { digest: DIGEST(5), bytes: 9, mimeType: 'text/css', status: 200 } };
  await store.appendEntry('s1', referring(1, 5), [blob(5)], asset);
  const rows = await store.blobRows('s1', [DIGEST(4), DIGEST(5), DIGEST(6)]);
  const assets = await store.assetRows('s1');
  check("a snapshot's blobs are stored with its event, in its transaction, and counted as an entry's are", () => {
    assert.deepEqual(rows.map((r) => [r.uses, r.state]), [[1, 'pending'], [3, 'pending'], [1, 'pending']]);
    const committed = idb.commits.findIndex((ops) => ops.some(([name]) => name === 'events'));
    assert.ok(idb.commits[committed].some(([name]) => name === 'blobs'));
  });
  check('an asset is kept with its entry, under its capture and URL', () => assert.deepEqual(assets, [{ captureId: 's1', url: asset.url, ...asset.item }]));
  // The first snapshot goes; then the second, its event cut to refer to its document only.
  const batch = await store.pinBatch('s1', { maxEntries: 0, maxBytes: 1_000_000, events: true });
  const first = { ...batch, events: batch.events.slice(0, 1), eventKeys: batch.eventKeys.slice(0, 1) };
  await store.markPresent('s1', [DIGEST(4), DIGEST(5)]);
  await store.commitBatch('s1', first);
  await store.replaceEvent('s1', batch.eventKeys[1], snapshotEvent(2, 6));
  const after = await store.blobRows('s1', [DIGEST(4), DIGEST(5), DIGEST(6)]);
  const held = await Promise.all([4, 5, 6].map((n) => store.blobPayload('s1', DIGEST(n))));
  check("a committed event's blobs are used once less, and an event replaced by one that refers to fewer lets go of the rest", () => {
    assert.deepEqual(after.map((r, i) => [r.uses, r.state, held[i]?.blob instanceof Blob]), [[0, 'present', false], [1, 'present', true], [1, 'pending', true]]);
  });
  const kept = await store.pinBatch('s1', { maxEntries: 0, maxBytes: 1_000_000, events: true });
  await store.commitBatch('s1', kept, { keepEvents: true });
  const stillUsed = await store.blobRows('s1', [DIGEST(6)]);
  check('events a server did not keep keep their blobs, for Save .har', () => assert.equal(stillUsed[0].uses, 1));
  await store.discardCapture('s1');
  const left = await store.assetRows('s1');
  check('discarding a capture deletes its assets too', () => assert.deepEqual(left, []));
}
{
  // A snapshot's blobs are written as an entry's are: each payload once,
  // when it is first kept, and a later snapshot that names a part again
  // changes its record alone (see the entries' case above).
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 's3', project: 'blog', settings: {}, uploadEnabled: true }));
  const from = idb.commits.length;
  await store.appendEvent('s3', snapshotEvent(1, 4, 5), [blob(4), blob(5)]);
  await store.appendEvent('s3', snapshotEvent(2, 6, 5), [blob(6)]);
  await store.markPresent('s3', [DIGEST(4), DIGEST(5)]);
  const batch = await store.pinBatch('s3', { maxEntries: 0, maxBytes: 1_000_000, events: true });
  await store.commitBatch('s3', { ...batch, events: batch.events.slice(0, 1), eventKeys: batch.eventKeys.slice(0, 1) });
  await store.replaceEvent('s3', batch.eventKeys[1], snapshotEvent(2, 6, 5));
  const holdsBlob = (value) => value instanceof Blob || (value !== null && typeof value === 'object' && Object.values(value).some(holdsBlob));
  const writes = idb.commits.slice(from).flatMap((ops) => ops.filter(([, op, , value]) => op === 'put' && holdsBlob(value)));
  const rows = await store.blobRows('s3', [DIGEST(5), DIGEST(6)]);
  const text = await store.blobText('s3', DIGEST(5));
  check("a snapshot's payloads go to the payloads store once each, and the changes of their records write no Blob", () => {
    assert.deepEqual(writes.map(([name, , key]) => `${name} ${key[1]}`).sort(), [`payloads ${DIGEST(4)}`, `payloads ${DIGEST(5)}`, `payloads ${DIGEST(6)}`]);
    assert.deepEqual(rows.map((r) => [r.uses, holdsBlob(r)]), [[1, false], [1, false]]);
    assert.equal(text, blob(5).payload);
  });
}
{
  // A snapshot whose blobs cannot be written, on any try: nothing of it is
  // left, no event that would name them, no record and no payload, and a
  // blob another event holds keeps its uses.
  const { idb, store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 's4', project: 'blog', settings: {}, uploadEnabled: true }));
  await store.appendEvent('s4', snapshotEvent(1, 4), [blob(4)]);
  const bytes = await store.localBlobBytes();
  for (let i = 0; i < store.WRITE_ATTEMPTS; i++) idb.abort((ops) => ops.some(([name]) => name === 'events'));
  const failure = await store.appendEvent('s4', snapshotEvent(2, 4, 5), [blob(4), blob(5)]).then(() => null, (err) => err);
  const queued = await store.readAll('s4', ['events']);
  const [shared, lost] = await store.blobRows('s4', [DIGEST(4), DIGEST(5)]);
  const payload = await store.blobPayload('s4', DIGEST(5));
  const bytesAfter = await store.localBlobBytes();
  check('a snapshot lost with its blobs leaves no event claiming it, and no record or payload of what it alone used', () => {
    assert.equal(failure?.name, 'DataError');
    assert.deepEqual(queued.events.map((e) => e.id), ['boot01.1']);
    assert.deepEqual([shared.uses, lost, payload, bytesAfter], [1, undefined, null, bytes]);
  });
  // And an asset is kept with its entry or not at all.
  const asset = { url: 'https://blog.example.com/lost.css', item: { digest: DIGEST(5), bytes: 9, mimeType: 'text/css', status: 200 } };
  for (let i = 0; i < store.WRITE_ATTEMPTS; i++) idb.abort((ops) => ops.some(([name]) => name === 'assets'));
  await store.appendEntry('s4', referring(1, 5), [blob(5)], asset).catch(() => {});
  const assets = await store.assetRows('s4');
  check('an entry not kept leaves no asset naming its body', () => assert.deepEqual(assets, []));
}
{
  // Blobs of events are bounded in a batch as an entry's are.
  const { store } = await fresh();
  await store.putCapture(store.newCapture({ captureId: 's2', project: 'blog', settings: {}, uploadEnabled: true }));
  const big = (n) => ({ digest: DIGEST(n), bytes: 600, encoding: 'text', payload: 'x'.repeat(600) });
  await store.appendEvent('s2', snapshotEvent(1, 7), [big(7)]);
  await store.appendEvent('s2', snapshotEvent(2, 8), [big(8)]);
  await store.appendEvent('s2', snapshotEvent(3, 7), [big(7)]);
  const batch = await store.pinBatch('s2', { maxEntries: 10, maxBytes: 1_000_000, events: true, maxBlobBytes: 1000 });
  check("a batch's events refer to at most its blob budget of blobs the server may lack, and the first goes whatever its blobs", () =>
    assert.deepEqual(batch.events.map((e) => e.id), ['boot01.1']));
}
{
  // What the version before this one left: version 4, with no assets store.
  const record = { ...(await fresh()).store.newCapture({ captureId: '20261029-090000-v4', project: 'blog', settings: {}, uploadEnabled: true }) };
  const { store } = await fresh({
    version: 4,
    stores: {
      entries: { autoIncrement: true, rows: [[1, { captureId: record.captureId, entry: entry(1) }]], indexes: { captureId: 'captureId' } },
      pages: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      events: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      blobs: { rows: [], indexes: { captureId: 'captureId' } },
      meta: { rows: [] },
      captures: { keyPath: 'captureId', rows: [[record.captureId, record]] },
    },
  });
  await store.appendEntry(record.captureId, entry(2), [], { url: 'https://blog.example.com/i.png', item: { redirect: 'https://cdn.example.com/i.png' } });
  const counted = await store.counts(record.captureId);
  const assets = await store.assetRows(record.captureId);
  check('version 4 is upgraded in place: its queue is kept, and an assets store is added', () => {
    assert.deepEqual(counted, { entries: 2, pages: 0, events: 0 });
    assert.deepEqual(assets.map((a) => a.redirect), ['https://cdn.example.com/i.png']);
  });
}
{
  // Version 4 with its payloads store: the payload it holds stays where it
  // is, untouched, and goes on being read.
  const captureId = '20261029-100000-v4';
  const key = [captureId, DIGEST(3)];
  const record = { ...(await fresh()).store.newCapture({ captureId, project: 'blog', settings: {}, uploadEnabled: true }) };
  const { store } = await fresh({
    version: 4,
    stores: {
      entries: { autoIncrement: true, rows: [[1, { captureId, entry: referring(1, 3) }]], indexes: { captureId: 'captureId' } },
      pages: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      events: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      blobs: { rows: [[key, { captureId, digest: DIGEST(3), bytes: 4, encoding: 'text', size: 4, uses: 1, state: 'pending', have: true }]], indexes: { captureId: 'captureId' } },
      payloads: { rows: [[key, { captureId, digest: DIGEST(3), blob: new Blob(['held']) }]], indexes: { captureId: 'captureId' } },
      meta: { rows: [] },
      captures: { keyPath: 'captureId', rows: [[captureId, record]] },
    },
  });
  const text = await store.blobText(captureId, DIGEST(3));
  const bytes = await store.localBlobBytes();
  check('version 4 with a payloads store keeps it, its payloads and their sizes', () => assert.deepEqual([text, bytes], ['held', 4]));
}
{
  // Version 4 from a build that kept a blob's payload in its record, with
  // no payloads store: the store is added, and the payload is let go of,
  // not moved, a Blob read back never being put again. The record then
  // holds none, as one whose payload went: nothing is claimed of its size,
  // and the next body that refers to it gives it back.
  const captureId = '20261029-110000-v4';
  const key = [captureId, DIGEST(3)];
  const record = { ...(await fresh()).store.newCapture({ captureId, project: 'blog', settings: {}, uploadEnabled: true }) };
  const { idb, store } = await fresh({
    version: 4,
    stores: {
      entries: { autoIncrement: true, rows: [[1, { captureId, entry: referring(1, 3) }]], indexes: { captureId: 'captureId' } },
      pages: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      events: { autoIncrement: true, rows: [], indexes: { captureId: 'captureId' } },
      blobs: { rows: [[key, { captureId, digest: DIGEST(3), bytes: 4, encoding: 'text', size: 4, uses: 1, state: 'pending', have: true, blob: new Blob(['held']) }]], indexes: { captureId: 'captureId' } },
      meta: { rows: [] },
      captures: { keyPath: 'captureId', rows: [[captureId, record]] },
    },
  });
  const [row] = await store.blobRows(captureId, [DIGEST(3)]);
  const payload = await store.blobText(captureId, DIGEST(3));
  const bytes = await store.localBlobBytes();
  const from = idb.commits.length;
  await store.appendEntry(captureId, referring(2, 3), [blob(3)]);
  await store.markPresent(captureId, [DIGEST(3)]);
  const holdsBlob = (value) => value instanceof Blob || (value !== null && typeof value === 'object' && Object.values(value).some(holdsBlob));
  const writes = idb.commits.slice(from).flatMap((ops) => ops.filter(([, op, , value]) => op === 'put' && holdsBlob(value)));
  const [after] = await store.blobRows(captureId, [DIGEST(3)]);
  const given = await store.blobText(captureId, DIGEST(3));
  check('version 4 without a payloads store gets it, and its records let go of the payloads they held', () => {
    assert.deepEqual([holdsBlob(row), row.size, row.uses, row.state, payload, bytes], [false, 0, 1, 'pending', null, 0]);
  });
  check('and nothing that changes such a record puts a Blob back: a body that refers to it gives the payload back, once', () => {
    assert.deepEqual(writes.map(([name]) => name), ['payloads']);
    assert.deepEqual([after.uses, after.state, after.size, given], [2, 'present', Buffer.byteLength(blob(3).payload), blob(3).payload]);
  });
}

// --- what 1.0.0 and 1.0.1 left ------------------------------------------------
/** A version 1 database: one capture's entries and pages, unlabelled, and its state. */
const version1 = ({ state, seq, entries = [], pages = [] }) => ({
  version: 1,
  stores: {
    entries: { autoIncrement: true, rows: entries.map((e, i) => [i + 1, e]) },
    pages: { autoIncrement: true, rows: pages.map((p, i) => [i + 1, p]) },
    meta: { rows: [['state', state], ...(seq != null ? [['seq', seq]] : [])] },
  },
});
const SETTINGS = { serverBase: 'https://netcapture.example.test', uploadEnabled: true, bodies: 'text', scope: 'all-tabs', flushEntries: 150, flushBytes: 1_500_000 };

{
  // 1.0.1 stopped a capture with three entries and a page it could not upload,
  // after two chunks, with its start never acknowledged.
  const state = {
    recording: false,
    captureId: '20261015-120000-checkout',
    label: 'checkout',
    startedAt: 1_760_529_600_000,
    endedAt: 1_760_529_900_000,
    entries: 9,
    uploaded: 6,
    seq: 1, // a restart left the state a chunk behind; meta's seq is the truth
    uploadEnabled: true,
    project: 'acme-shop',
    settings: SETTINGS,
    unsentStart: { captureId: '20261015-120000-checkout', label: 'checkout' },
    discardOffer: null,
  };
  const { store, idb } = await fresh(version1({ state, seq: 2, entries: [entry(7), entry(8), entry(9)], pages: [page(3)] }));
  const record = await store.getCapture(state.captureId);
  const queued = await store.counts(state.captureId);
  const batch = await store.pinBatch(state.captureId, { maxEntries: 150, maxBytes: 1_000_000 });
  const metaSeq = await store.getMeta('seq');
  const stateAfter = await store.getMeta('state');

  check("1.0.1's queue is the stopped capture's, in its order", () => {
    assert.deepEqual(queued, { entries: 3, pages: 1, events: 0 });
    assert.deepEqual(batch.entries.map((e) => e.request.url.split('/').pop()), ['7', '8', '9']);
    assert.deepEqual(batch.pages.map((p) => p.id), ['page_x_3']);
    assert.deepEqual(batch.keys, [1, 2, 3]);
  });
  check('it gets a record with its project, settings and unacknowledged start', () => {
    assert.equal(record.project, 'acme-shop');
    assert.deepEqual(record.settings, SETTINGS);
    assert.deepEqual(record.unsentStart, state.unsentStart);
    assert.equal(record.uploadEnabled, true);
    assert.equal(record.stopped, true);
    assert.equal(record.label, 'checkout');
    assert.equal(record.endedAt, state.endedAt);
  });
  check('its chunks go on from the seq 1.0.1 committed, not the state', () => {
    assert.equal(record.seq, 2);
    assert.equal(record.uploaded, 6);
    assert.equal(metaSeq, null);
  });
  check('the state is kept as it was', () => assert.deepEqual(stateAfter, state));
  check('in one transaction, so a crash leaves version 1 or the current version whole', () =>
    assert.equal(idb.commits.findIndex((ops) => ops.some(([name]) => name === 'captures')), 0));
  check('and the next chunk it sends is seq 3', () => assert.equal(batch.seq, 3));
}

{
  // 1.0.0 kept the seq only in its state, and saved no settings: the project
  // in its state may be one picked after Stop.
  const state = {
    recording: false,
    captureId: '20261015-130000-legacy',
    label: 'legacy',
    entries: 4,
    uploaded: 3,
    seq: 1,
    uploadEnabled: true,
    project: 'blog',
  };
  const { store } = await fresh(version1({ state, entries: [entry(4)] }));
  const record = await store.getCapture(state.captureId);
  check("1.0.0's queue gets a record with no settings, and the seq of its state", () => {
    assert.equal(record.settings, null);
    assert.equal(record.seq, 1);
    assert.equal(record.stopped, true);
    assert.deepEqual(record.unsentStart, null);
  });
}

{
  // An update while 1.0.1 was recording: the capture resumes under this version.
  const state = { recording: true, captureId: '20261015-140000-live', entries: 2, uploaded: 0, uploadEnabled: true, project: 'acme-shop', settings: SETTINGS };
  const { store } = await fresh(version1({ state, entries: [entry(1), entry(2)] }));
  const record = await store.getCapture(state.captureId);
  const queued = await store.counts(state.captureId);
  check('a capture 1.0.1 was recording gets a record, not stopped', () => {
    assert.equal(record.stopped, false);
    assert.equal(record.seq, 0);
    assert.deepEqual(queued, { entries: 2, pages: 0, events: 0 });
  });
}

{
  // Stopped with everything uploaded: nothing to keep a record for.
  const state = { recording: false, captureId: '20261015-150000-done', entries: 3, uploaded: 3, seq: 1, uploadEnabled: true, project: 'acme-shop', settings: SETTINGS };
  const { store } = await fresh(version1({ state, seq: 1 }));
  const records = await store.listCaptures();
  const metaSeq = await store.getMeta('seq');
  check('a capture 1.0.1 finished uploading gets no record', () => {
    assert.deepEqual(records, []);
    assert.equal(metaSeq, null);
  });
}

console.log('store');
console.log(results.join('\n'));
