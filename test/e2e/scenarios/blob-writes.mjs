// Blob writes, as Chrome's IndexedDB takes them: the extension's queue
// (store.js) in real Chrome, on the SQLite backend, while garbage is
// collected under it.
//
//   node test/e2e/scenarios/blob-writes.mjs
//
// Chrome's SQLite backend for IndexedDB copies each Blob a transaction puts
// as it commits, reading it through the Blob's own connection
// (BlobWriter in content/browser/indexed_db/instance/sqlite), and a Blob
// the database gave out is served by the database only while a page holds
// it (ActiveBlobStreamer). A Blob read back from IndexedDB and put into its
// record again fails to copy when the page lets go of it and its garbage is
// collected before the copy ends: the transaction aborts, DataError "Failed
// to write blobs (Error)", and nothing of it is written. A fresh Blob, a
// Blob the page still holds, and a record without a Blob are written every
// time, and LevelDB, the other backend, writes them all. Chrome for
// Testing, which CI runs, puts a new profile's databases on the SQLite
// backend (Chromium's field trial testing config); Google Chrome keeps them
// in LevelDB. A queue that put a blob's payload back into its record with
// every change of the record lost, now and then, the entry whose queueing
// changed it.
//
// Chrome is started with the SQLite backend (--enable-features=
// IdbSqliteBackingStore) and with gc() (--js-flags=--expose-gc), and an
// extension page imports store.js and blobs.js and drives them as the
// worker does while a capture of large bodies records and uploads: a body
// filed twice, as one fetched under two URLs, blobs marked as on the server,
// a batch committed while a later entry still refers to its blob, a blob
// refused, an entry replaced, with garbage collected all the while. Every
// write must land, every payload stay whole, and a discarded capture leave
// no payload behind. Snapshots go through the same queue, stitched by
// snapshots.js: a page's parts, a later snapshot that names one again, its
// record changed while the first is committed. A control first puts a Blob
// read back from IndexedDB into its record again the same way, and reports
// how many of those writes Chrome failed: the condition the queue is built
// to avoid. The scenario checks that the backend is the one it asked for,
// since on the other the queue's writes prove nothing.
//
// Last, the popup's words for what a capture could not keep, from a state
// that says so.

import * as h from '../lib/index.mjs';

const ROUNDS = h.iterations(8);
const CONTROL = 10;

await h.scenario('blob-writes', async (t) => {
  const { browser, ext, profileDir } = await h.launchChrome({ args: ['--enable-features=IdbSqliteBackingStore', '--js-flags=--expose-gc'], protocolTimeout: 180_000 });
  const page = await h.openPage(browser, ext.url('options.html'));

  // On LevelDB every write below lands, the broken store's too: this
  // scenario tests nothing there.
  const backend = await h.extensionIndexedDb(profileDir, ext.id);
  t.check("the extension's IndexedDB is on Chrome's SQLite backend", backend.sqlite, backend.names.join());

  t.section('control');
  const control = await page.evaluate(async (n) => {
    const done = (tx) =>
      new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('blob-writes-control', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('rows');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const text = 'x'.repeat(3_000_000);
    const first = db.transaction('rows', 'readwrite');
    first.objectStore('rows').put({ blob: new Blob([text]), n: 0 }, 1);
    await done(first);
    const failed = {};
    for (let i = 0; i < n; i++) {
      const tx = db.transaction('rows', 'readwrite');
      const finished = done(tx);
      const store = tx.objectStore('rows');
      // The record read back, its Blob put into it again, and let go of.
      await new Promise((resolve, reject) => {
        const get = store.get(1);
        get.onsuccess = () => {
          const put = store.put({ ...get.result, n: get.result.n + 1 }, 1);
          put.onsuccess = () => resolve();
          put.onerror = () => reject(put.error);
        };
        get.onerror = () => reject(get.error);
      });
      let collecting = true;
      const collector = (async () => {
        while (collecting) {
          globalThis.gc();
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      })();
      try {
        await finished;
      } catch (err) {
        const why = `${err?.name}: ${err?.message}`;
        failed[why] = (failed[why] ?? 0) + 1;
      }
      collecting = false;
      await collector;
    }
    db.close();
    return { tries: n, failed };
  }, CONTROL);
  const controlFailed = Object.values(control.failed).reduce((sum, n) => sum + n, 0);
  t.limitation(
    'Chrome fails the write of a Blob read back from IndexedDB and put into its record again, when its garbage is collected while the commit copies it',
    controlFailed > 0,
    `failed ${controlFailed} of ${control.tries} writes ${JSON.stringify(control.failed)}`,
  );

  t.section('queue');
  const queue = await page.evaluate(async (rounds) => {
    const store = await import(chrome.runtime.getURL('store.js'));
    const { toReferences } = await import(chrome.runtime.getURL('blobs.js'));
    const failed = {};
    const wrong = [];
    const attempt = async (what, fn) => {
      try {
        return await fn();
      } catch (err) {
        const why = `${what}: ${err?.name}: ${err?.message}`;
        failed[why] = (failed[why] ?? 0) + 1;
        return null;
      }
    };
    const body = (seed, length) => `${seed}:`.padEnd(length, seed);
    const entryOf = (n, url, text) => ({
      startedDateTime: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
      request: { method: 'GET', url: `https://example.test/${url}`, headers: [] },
      response: { status: 200, headers: [], content: { size: text.length, mimeType: 'application/json', text } },
    });
    let collecting = true;
    const collector = (async () => {
      while (collecting) {
        globalThis.gc();
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    })();
    for (let round = 0; round < rounds; round++) {
      const captureId = `blob-writes-${round}`;
      const texts = { same: body(`a${round}`, 3_000_000), other: body(`b${round}`, 2_000_000), last: body(`c${round}`, 1_000_000) };
      const filed = [];
      // A body fetched twice, as under two URLs, and two others.
      for (const [n, url, text] of [[0, 'text', texts.same], [1, 'text?again=1', texts.same], [2, 'other', texts.other], [3, 'last', texts.last]]) {
        const made = await toReferences(entryOf(n, url, text), { captureId, project: 'blog', maxOpBytes: 60_000_000 });
        filed.push(made);
        await attempt(`appendEntry ${url}`, () => store.appendEntry(captureId, made.entry, made.blobs));
      }
      const digest = (i) => filed[i].blobs[0].digest;
      // Each entry's key, by its URL: an entry that was not queued has none.
      const keyOf = new Map();
      for (const key of await store.entryKeysInOrder(captureId)) keyOf.set((await store.getEntry(key))?.request.url, key);
      const keys = filed.map((made) => keyOf.get(made.entry.request.url));
      // The server has the body filed twice; the first entry's chunk is
      // acknowledged while the second still refers to its blob.
      await attempt('markPresent', () => store.markPresent(captureId, [digest(0)]));
      if (keys[0] !== undefined) await attempt('commitBatch', () => store.commitBatch(captureId, { seq: 1, keys: [keys[0]], entries: [filed[0].entry], pageKeys: [], eventKeys: [] }));
      // The server refuses another, and an entry is put back as it is.
      await attempt('markRejected', () => store.markRejected(captureId, new Map([[digest(2), 'blob-rejected']])));
      if (keys[3] !== undefined) await attempt('replaceEntry', () => store.replaceEntry(captureId, keys[3], filed[3].entry));
      const queued = (await store.readAll(captureId, ['entries'])).entries;
      const rows = await store.blobRows(captureId, [digest(0), digest(2), digest(3)]);
      const [same, , last] = await Promise.all([digest(0), digest(2), digest(3)].map((d) => store.blobText(captureId, d)));
      const facts = {
        round,
        queued: queued.length,
        uses: rows.map((row) => row?.uses ?? null),
        states: rows.map((row) => row?.state ?? null),
        whole: [same === texts.same, last === texts.last],
      };
      if (facts.queued !== 3 || facts.uses.join() !== '1,1,1' || facts.states.join() !== 'present,rejected,pending' || !facts.whole.every(Boolean)) wrong.push(facts);
      await attempt('discardCapture', () => store.discardCapture(captureId));
      // Read from the database itself: blobPayload() finds no payload whose
      // record has gone, and localBlobBytes() adds up records.
      const left = await new Promise((resolve, reject) => {
        const open = indexedDB.open('netcapture');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const read = db.transaction('payloads').objectStore('payloads').index('captureId').count(IDBKeyRange.only(captureId));
          read.onerror = () => reject(read.error);
          read.onsuccess = () => {
            db.close();
            resolve(read.result);
          };
        };
      });
      if (left) wrong.push({ round, payloadsLeftByDiscard: left });
    }
    collecting = false;
    await collector;
    return { rounds, failed, wrong };
  }, ROUNDS);
  t.check(
    'with garbage collected all the while, every write of the queue lands: entries filed with their blobs, the same body twice, a blob marked present, a batch committed, a blob refused, an entry replaced',
    Object.keys(queue.failed).length === 0,
    JSON.stringify(queue.failed),
  );
  t.check('and what each round leaves is as the writes say: three entries queued, the uses counted, every payload whole, none left by the discard', queue.wrong.length === 0, JSON.stringify(queue.wrong.slice(0, 3)));

  t.section('snapshots');
  const shots = await page.evaluate(async (rounds) => {
    const store = await import(chrome.runtime.getURL('store.js'));
    const { stitch } = await import(chrome.runtime.getURL('snapshots.js'));
    const { sha256 } = await import(chrome.runtime.getURL('blobs.js'));
    const failed = {};
    const wrong = [];
    const attempt = async (what, fn) => {
      try {
        return await fn();
      } catch (err) {
        const why = `${what}: ${err?.name}: ${err?.message}`;
        failed[why] = (failed[why] ?? 0) + 1;
        return null;
      }
    };
    let collecting = true;
    const collector = (async () => {
      while (collecting) {
        globalThis.gc();
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    })();
    // A snapshot of a page with one sheet hoisted into a part, and the sheets
    // its agent named by their digests, as `reused`.
    const shoot = async (n, nonce, sheet, reused) => {
      const part = `nc-part:${nonce}:0`;
      const named = reused.map(({ digest }) => `<link rel="stylesheet" href="../b/${digest.slice(7)}.css">`).join('');
      const html = `<!DOCTYPE html><p>${nonce}</p><link rel="stylesheet" href="../b/${part}.css">${named}`;
      const stitched = await stitch([{ path: [], html, url: 'https://example.test/', parts: [{ part, mimeType: 'text/css', text: sheet }], reused }], { nonce, hash: sha256 });
      const detail = { format: 'snapshot/1', viewport: {}, doc: stitched.doc, parts: stitched.parts, resources: [] };
      return { event: { id: `blobwr.${n}`, kind: 'snapshot', t: Date.now(), tab: 1, top: true, reason: 'load', detail }, blobs: stitched.blobs, digests: stitched.digests[part] };
    };
    for (let round = 0; round < rounds; round++) {
      const captureId = `blob-writes-snapshot-${round}`;
      await store.putCapture(store.newCapture({ captureId, project: 'blog', settings: {}, uploadEnabled: true }));
      const sheets = [`.a${round}{color:red}`.padEnd(3_000_000, ' '), `.b${round}{color:blue}`.padEnd(2_000_000, ' ')];
      const first = await shoot(1, `FirstShot${round}`, sheets[0], []);
      const second = await shoot(2, `SecondShot${round}`, sheets[1], [first.digests]);
      await attempt('appendEvent first', () => store.appendEvent(captureId, first.event, first.blobs));
      await attempt('appendEvent second', () => store.appendEvent(captureId, second.event, second.blobs));
      const parts = [first.digests.digest, second.digests.digest];
      // The server has what the first refers to, and its chunk is
      // acknowledged while the second still names its part.
      await attempt('markPresent', () => store.markPresent(captureId, [first.event.detail.doc._blob.digest, parts[0]]));
      const batch = await store.pinBatch(captureId, { maxEntries: 0, maxBytes: 10_000_000, events: true });
      const [firstKey, secondKey] = batch.eventKeys;
      await attempt('commitBatch', () => store.commitBatch(captureId, { ...batch, events: batch.events.slice(0, 1), eventKeys: [firstKey] }));
      // An event is put back as it is.
      if (secondKey !== undefined) await attempt('replaceEvent', () => store.replaceEvent(captureId, secondKey, second.event));
      const queued = (await store.readAll(captureId, ['events'])).events;
      const rows = await store.blobRows(captureId, parts);
      const texts = await Promise.all(parts.map((digest) => store.blobText(captureId, digest)));
      const facts = { round, queued: queued.length, uses: rows.map((row) => row?.uses ?? null), states: rows.map((row) => row?.state ?? null), whole: texts.map((text, i) => text === sheets[i]) };
      if (facts.queued !== 1 || facts.uses.join() !== '1,1' || facts.states.join() !== 'present,pending' || !facts.whole.every(Boolean)) wrong.push(facts);
      await attempt('discardCapture', () => store.discardCapture(captureId));
    }
    collecting = false;
    await collector;
    return { failed, wrong };
  }, ROUNDS);
  t.check("with garbage collected all the while, a snapshot's writes land: its parts and document, a part a later snapshot names again, a batch committed, an event replaced", Object.keys(shots.failed).length === 0, JSON.stringify(shots.failed));
  t.check("and a part two snapshots name is kept whole for the one still queued, its uses counted", shots.wrong.length === 0, JSON.stringify(shots.wrong.slice(0, 3)));

  t.section('not kept');
  // The worker reads the state at its start, so a new one finds this.
  const shown = async (notKept) => {
    await page.evaluate(async (counted) => {
      const store = await import(chrome.runtime.getURL('store.js'));
      await store.setMeta('state', { ...(await store.getMeta('state', {})), notKept: counted });
    }, notKept);
    await ext.closePopup();
    await ext.restartWorker();
    return (await ext.readPopup()).error;
  };
  const error = 'DataError: Failed to write blobs (Error)';
  const some = await shown({ entries: 1, bodies: 2, pages: 1, events: 3, error });
  t.check(
    'the popup says what the capture could not keep, one of each and many',
    some === `This browser could not keep 1 request, 2 bodies (their requests kept without them), 1 page, 3 events of this capture (${error})`,
    some,
  );
  const others = await shown({ entries: 2, bodies: 1, pages: 0, events: 1, error });
  t.check(
    'and leaves out what it kept all of',
    others === `This browser could not keep 2 requests, 1 body (its request kept without it), 1 event of this capture (${error})`,
    others,
  );
});
