// IndexedDB storage for pending entries and pages, the captures they belong
// to, and the recorder state.
//
// A finished entry is written here before anything is uploaded and is deleted
// only after the server has acknowledged the chunk that carried it. If the
// service worker is torn down, the network drops or the server errors, the
// worst outcome is a chunk uploaded twice, which the server overwrites by
// sequence number.
//
// Every queued entry and page carries the id of its capture, and each capture
// keeps a record of where its chunks go and how far they got (see
// putCapture()). Several captures can have something queued at once: one
// recording, and others stopped whose uploads have not finished, each sent
// to the server and project it was recorded for.
//
// A capture that records page activity also queues its events here (see
// page.js), which go with its chunks to a server that keeps them and stay
// here, for Save .har, for one that does not.
//
// A capture whose server takes blobs keeps its large bodies here as blobs,
// by capture and digest, which its queued entries refer to (see blobs.js),
// until no queued entry does: each is uploaded once, before the first chunk
// that refers to it, and Save .har puts it back into the entries. A blob's
// payload is written once, apart from its record, which changes without it
// (see "Blobs" below).
//
// A write of the queue that IndexedDB fails, whole, is tried again (see
// retried()).
//
// A capture that records snapshots keeps its assets map here too: for each
// stylesheet, font, image and media URL it stored, the blob of its body, or
// where it redirected (see AssetsMap in snapshots.js), so that a worker
// restart does not lose what its snapshots name. Its snapshots and
// screenshots are events whose blobs are kept as an entry's are.
//
// Version 5 of the database. Version 1 (releases 1.0.0 and 1.0.1) held the
// entries of one capture, unlabelled, and that capture's seq in `meta`.
// Opening it upgrades it in place, in one transaction: see upgradeFrom1().
// Version 2 queued entries and pages by capture, as now; version 3 adds the
// events store, version 4 the blobs store and version 5 the payloads and
// assets stores, and each keeps everything else as it was: a blob's payload
// alone is dropped, from a build that kept it in the blob's record (see
// withoutPayloads()).

import { MAX_BATCH_EVENTS, byteSize, selectBatch } from './batch.js';
import { referencesOf } from './blobs.js';

const DB_NAME = 'netcapture';
const DB_VERSION = 5;

/** The stores a capture queues records in, and the field each record keeps its value under. */
const QUEUES = Object.freeze({ entries: 'entry', pages: 'page', events: 'event' });

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  const opened = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const t = req.transaction;
      if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { autoIncrement: true });
      if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { autoIncrement: true });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      if (event.oldVersion < 2) {
        // A queued record is { captureId, entry } or { captureId, page }.
        t.objectStore('entries').createIndex('captureId', 'captureId');
        t.objectStore('pages').createIndex('captureId', 'captureId');
        db.createObjectStore('captures', { keyPath: 'captureId' });
        if (event.oldVersion === 1) upgradeFrom1(t);
      }
      if (event.oldVersion < 3) {
        // A queued event is { captureId, event }.
        db.createObjectStore('events', { autoIncrement: true });
        t.objectStore('events').createIndex('captureId', 'captureId');
      }
      if (event.oldVersion < 4) {
        // A blob's record, under [captureId, digest] (see countUses()).
        db.createObjectStore('blobs');
        t.objectStore('blobs').createIndex('captureId', 'captureId');
      }
      if (event.oldVersion < 5) {
        // A blob's payload, under its record's key. A database at version 4
        // has this store already, or, from a build that kept the payload in
        // the record, gets it here.
        if (!db.objectStoreNames.contains('payloads')) {
          db.createObjectStore('payloads');
          t.objectStore('payloads').createIndex('captureId', 'captureId');
          if (event.oldVersion === 4) withoutPayloads(t);
        }
        // An asset of the assets map, under [captureId, url] (see appendEntry()).
        db.createObjectStore('assets');
        t.objectStore('assets').createIndex('captureId', 'captureId');
      }
    };
    req.onsuccess = () => {
      // A connection Chrome closed, as after an error of its own, is opened
      // again by the next call, as a write tried again (see retried()).
      req.result.onclose = () => {
        if (dbPromise === opened) dbPromise = null;
      };
      resolve(req.result);
    };
    req.onerror = () => {
      // Not kept, so that the next call opens it again: nothing was written.
      if (dbPromise === opened) dbPromise = null;
      reject(unwritten(req.error));
    };
  });
  dbPromise = opened;
  return dbPromise;
}

/**
 * What 1.0.0 and 1.0.1 left, labelled with its capture: the one in the
 * recorder state, the only capture they kept anything for.
 *
 * Runs inside the version change, so the database is upgraded whole or not
 * at all, and only with IndexedDB requests chained in their callbacks: an
 * awaited promise would let the transaction commit half way.
 *
 * The capture gets a record, as one begun by this version does, when it has
 * something left to send or is still recording: entries or pages queued, or a
 * `start` the server has not acknowledged. Its chunks are numbered on from the
 * seq 1.0.1 kept in `meta`, or the state's for 1.0.0, which kept none there.
 * A capture 1.0.0 recorded has no pinned settings, and 1.0.0 also wrote
 * whatever project was picked after Stop into its state, so its project is
 * not known: its record has no settings, and nothing in it is uploaded (see
 * uploadable() in background.js).
 */
function upgradeFrom1(t) {
  const meta = t.objectStore('meta');
  const getState = meta.get('state');
  getState.onsuccess = () => {
    const state = getState.result || {};
    const getSeq = meta.get('seq');
    getSeq.onsuccess = () => {
      const captureId = state.captureId || 'unknown';
      let queued = 0;
      const label = (name, field, next) => {
        const cursorReq = t.objectStore(name).openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) return next();
          queued += 1;
          cursor.update({ captureId, [field]: cursor.value });
          cursor.continue();
        };
      };
      label('entries', 'entry', () =>
        label('pages', 'page', () => {
          if (queued || state.recording || state.unsentStart) {
            t.objectStore('captures').put({
              ...newCapture({
                captureId,
                project: state.project || 'default',
                label: state.label || '',
                startedAt: state.startedAt ?? null,
                settings: state.settings ?? null,
                uploadEnabled: Boolean(state.uploadEnabled),
                unsentStart: state.unsentStart ?? null,
              }),
              stopped: !state.recording,
              endedAt: state.endedAt ?? null,
              entries: state.entries || 0,
              uploaded: state.uploaded || 0,
              seq: Number(getSeq.result ?? state.seq ?? 0) || 0,
            });
          }
          meta.delete('seq');
        }),
      );
    };
  };
}

/**
 * Let go of the payloads a build of version 4 kept in the blobs' records:
 * each record is left as one whose payload went, which a body that refers
 * to it gives back (see countUses()). None is moved to the payloads store,
 * nor left in its record: either would put a Blob read back, which is what
 * fails (see "Blobs" below), and here would fail the upgrade.
 *
 * Runs inside the version change, as upgradeFrom1() does, with requests
 * chained in their callbacks.
 */
function withoutPayloads(t) {
  const cursorReq = t.objectStore('blobs').openCursor();
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor) return;
    const { blob, ...row } = cursor.value;
    cursor.update({ ...row, size: 0 });
    cursor.continue();
  };
}

/**
 * A transaction on the stores `names`, and `done`, which settles when it
 * does. A blob's payload goes with its record, so a transaction on the
 * blobs store is on the payloads store too.
 */
function tx(db, names, mode) {
  let t;
  try {
    t = db.transaction(names.includes('blobs') ? [...names, 'payloads'] : names, mode);
  } catch (err) {
    // As on a connection closing: nothing was written.
    throw unwritten(err);
  }
  const done = new Promise((resolve, reject) => {
    t.oncomplete = () => {
      if (mode === 'readwrite') failing = false;
      resolve();
    };
    // A request that fails aborts its transaction, and only that sets
    // t.error: at the error event before it, t.error is still null.
    t.onabort = () => reject(unwritten(t.error ?? new DOMException('The transaction was aborted.', 'AbortError')));
  });
  // Awaited by a write that commits; one that failed before, on a request
  // of its own, has its failure from that request.
  done.catch(() => {});
  return { t, done };
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    // A request that fails aborts its transaction.
    request.onerror = () => reject(unwritten(request.error));
  });
}

/**
 * How many times a write is tried: one whose transaction IndexedDB failed
 * wrote nothing, and is run again, whole, from its reads, after
 * WRITE_RETRY_MS, and twice that before the third try. Chrome aborts a
 * transaction whose blobs it could not write (DataError "Failed to write
 * blobs"), and fails one when the disk is full, which a moment later may
 * not be. A failure that lasts costs that once, not once per write: see
 * `failing`.
 */
export const WRITE_ATTEMPTS = 3;
const WRITE_RETRY_MS = 50;

/**
 * Set by a write that failed on every try, until a write commits: each write
 * until then has one try and no wait. A capture's writes go one after
 * another, so a disk that stays full would otherwise hold every one of them
 * up, those of a capture with no blobs too, and what is recorded meanwhile
 * would pile up in the worker waiting for its turn.
 */
let failing = false;

/** Failures IndexedDB reported for a transaction as a whole: it wrote nothing. */
const UNWRITTEN = new WeakSet();
function unwritten(err) {
  if (err !== null && typeof err === 'object') UNWRITTEN.add(err);
  return err;
}

/**
 * `write`, a function of this module that makes one readwrite transaction
 * and resolves once it has committed, tried WRITE_ATTEMPTS times at most, or
 * once while writes are `failing`: again when it failed with what IndexedDB
 * reported of its transaction (see unwritten()), which then wrote nothing,
 * and its last failure passed on. A failure of any other kind, such as a
 * value IndexedDB cannot store, which it throws as it is put, may have left
 * the transaction to commit what was put before it, and is passed on at once.
 */
function retried(write) {
  return async function (...args) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await write(...args);
      } catch (err) {
        if (!UNWRITTEN.has(err)) throw err;
        if (failing || attempt >= WRITE_ATTEMPTS) {
          failing = true;
          throw err;
        }
        console.warn(`[har] ${write.name} failed, trying again:`, String(err));
        await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS * 2 ** (attempt - 1)));
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Captures
// ---------------------------------------------------------------------------

/**
 * A capture's record, as Start writes it.
 *
 * `project` and `settings` (which carry `serverBase`) are fixed at Start and
 * say where its chunks go, whatever is configured later. `seq` is the last
 * chunk the server acknowledged and `uploaded` the entries it held, both
 * committed with the deletion of that chunk's entries (see commitBatch()),
 * and `pin` the batch being sent under the next seq (see pinBatch()).
 * `stopped` is set when recording ends; from then on what is left is sent by
 * the drain, which deletes the record once the server has it all and has
 * acknowledged `finish`. `failures`, `retryAt` and `lastError` describe the
 * drain's last attempts.
 *
 * For page activity: `uploadedEvents` counts the events the server
 * acknowledged; `eventsRefused` is set once a server took a chunk without
 * counting its events, after which none is sent to it (see commitBatch());
 * `serverEvents` says whether the server keeps events, as the last
 * handshake its uploads went by said, and is null until one has; and
 * `finished` is set once the server acknowledged `finish` while events it
 * does not keep are still queued here. Such a capture has nothing left to
 * upload, and its record stays, with those events, for Save .har.
 *
 * For blobs: `blobsOff` says why the capture's bodies go inline, once its
 * server was found not to take blobs ('have' when it did not answer a
 * `have`, 'refs' when a chunk's reply did not count its references), and is
 * null while they may go as blobs (see takesBlobs() in background.js).
 */
export function newCapture({ captureId, project, label = '', startedAt = null, settings, uploadEnabled, unsentStart = null }) {
  return {
    captureId,
    project,
    label,
    startedAt,
    endedAt: null,
    settings,
    uploadEnabled,
    unsentStart,
    stopped: false,
    entries: 0,
    seq: 0,
    uploaded: 0,
    uploadedEvents: 0,
    eventsRefused: false,
    serverEvents: null,
    finished: false,
    blobsOff: null,
    pin: null,
    failures: 0,
    retryAt: null,
    lastError: null,
  };
}

export const putCapture = retried(async function putCapture(record) {
  const db = await openDb();
  const { t, done } = tx(db, ['captures'], 'readwrite');
  t.objectStore('captures').put(record);
  await done;
  return record;
});

export async function getCapture(captureId) {
  if (captureId == null) return null;
  const db = await openDb();
  const { t } = tx(db, ['captures'], 'readonly');
  return (await wrap(t.objectStore('captures').get(captureId))) ?? null;
}

/** Every capture with a record, oldest first. */
export async function listCaptures() {
  const db = await openDb();
  const { t } = tx(db, ['captures'], 'readonly');
  const all = await wrap(t.objectStore('captures').getAll());
  return all.sort((a, b) => String(a.captureId).localeCompare(String(b.captureId)));
}

/**
 * Change a capture's record: `patch` is merged in, or, as a function, maps
 * the record to its new version. Read and written in one transaction, so a
 * change made meanwhile elsewhere is not lost. Resolves to the new record, or
 * null when there is none.
 */
export const updateCapture = retried(async function updateCapture(captureId, patch) {
  const db = await openDb();
  const { t, done } = tx(db, ['captures'], 'readwrite');
  const store = t.objectStore('captures');
  const current = await wrap(store.get(captureId));
  const next = current ? (typeof patch === 'function' ? patch(current) : { ...current, ...patch }) : null;
  if (next) store.put(next);
  await done;
  return next;
});

/** Delete a capture's record and everything it has queued, its blobs and assets included. */
export const discardCapture = retried(async function discardCapture(captureId) {
  const db = await openDb();
  const { t, done } = tx(db, [...Object.keys(QUEUES), 'blobs', 'assets', 'captures'], 'readwrite');
  for (const name of [...Object.keys(QUEUES), 'blobs', 'assets']) {
    const store = t.objectStore(name);
    for (const key of await wrap(store.index('captureId').getAllKeys(IDBKeyRange.only(captureId)))) store.delete(key);
  }
  // And their payloads.
  const payloads = t.objectStore('payloads');
  for (const key of await wrap(payloads.index('captureId').getAllKeys(IDBKeyRange.only(captureId)))) payloads.delete(key);
  t.objectStore('captures').delete(captureId);
  await done;
  blobBytesKnown = null;
});

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

/**
 * Queue an entry, and with it the blobs its references name, once each (see
 * toReferences() in blobs.js), in one transaction, so that a queued entry
 * never refers to a blob that is not here; and what it adds to the assets
 * map, `asset` ({ url, item }, see AssetsMap.note() in snapshots.js).
 */
export const appendEntry = retried(async function appendEntry(captureId, entry, blobs = [], asset = null) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries', ...(blobs.length ? ['blobs'] : []), ...(asset ? ['assets'] : [])], 'readwrite');
  t.objectStore('entries').add({ captureId, entry });
  if (asset) t.objectStore('assets').put({ captureId, url: asset.url, ...asset.item }, [captureId, asset.url]);
  let grown = 0;
  if (blobs.length) grown = await countUses(t.objectStore('blobs'), captureId, refsOf(entry), null, blobs);
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
});

/** A capture's assets map as it was kept: [{ url, digest, bytes, mimeType, status } or { url, redirect }]. */
export async function assetRows(captureId) {
  const db = await openDb();
  const { t } = tx(db, ['assets'], 'readonly');
  return wrap(t.objectStore('assets').index('captureId').getAll(IDBKeyRange.only(captureId)));
}

/** The digests an entry refers to, and those an event's detail does. */
const refsOf = (entry) => referencesOf([entry]);
const eventRefsOf = (event) => referencesOf([], [event]);

export const appendPage = retried(async function appendPage(captureId, page) {
  const db = await openDb();
  const { t, done } = tx(db, ['pages'], 'readwrite');
  t.objectStore('pages').add({ captureId, page });
  await done;
});

/**
 * Queue an event, and with it the blobs its detail refers to, as a snapshot
 * or a screenshot does, in one transaction, as appendEntry() an entry's.
 */
export const appendEvent = retried(async function appendEvent(captureId, event, blobs = []) {
  const db = await openDb();
  const { t, done } = tx(db, blobs.length ? ['events', 'blobs'] : ['events'], 'readwrite');
  t.objectStore('events').add({ captureId, event });
  let grown = 0;
  if (blobs.length) grown = await countUses(t.objectStore('blobs'), captureId, eventRefsOf(event), null, blobs);
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
});

/**
 * The batch a capture sends next, under the seq after its last acknowledged
 * one: { seq, entries, pages, events, keys, pageKeys, eventKeys, bytes },
 * with nothing in it when nothing is queued.
 *
 * Pinned in the capture's record before it is first sent, and the same on
 * every attempt, after a timeout and across a worker restart, until the
 * server acknowledges it (commitBatch()) or refuses it as too large
 * (unpin()). A chunk whose answer was lost may be stored on the server, and
 * what it holds under that seq has to be what is deleted here once the seq
 * is acknowledged; 1.0.1 took a fresh batch from the queue on every attempt.
 * A chunk refused as too large was not stored, so the next batch under that
 * seq is picked anew: a smaller one, or one led by the entry the server
 * refused for its own size, cut down in place (replaceEntry()).
 *
 * A new batch is the oldest entries, pages and, with `events`, events that
 * selectBatch() picks for `maxBytes`, the room a chunk has besides its
 * envelope, in UTF-8 bytes as the server counts them. It always has at
 * least one entry when any exist, even if that entry is over budget, so an
 * entry larger than a batch still goes out, and is cut down on its 413.
 * Without `events`, as for a server that does not keep them, the events stay
 * queued. A pinned batch that carried events carries them on every attempt,
 * `events` or not: that seq's chunk may be stored with them.
 */
export async function pinBatch(captureId, { maxEntries, maxBytes, events = false, maxEvents = MAX_BATCH_EVENTS, maxBlobBytes = Infinity }) {
  const record = await getCapture(captureId);
  if (!record) return null;
  const db = await openDb();
  if (record.pin) {
    const pinned = await readPinned(db, captureId, record.pin);
    if (pinned) return pinned;
  }
  const seq = record.seq + 1;
  // Each store is read only as far as the batch could reach: past the budget,
  // or to maxEntries entries, or maxEvents events.
  const entries = await readUntil(db, 'entries', captureId, (taken, bytes) => taken >= maxEntries || bytes > maxBytes);
  const pages = await readUntil(db, 'pages', captureId, (_taken, bytes) => bytes > maxBytes);
  const queuedEvents = events ? await readUntil(db, 'events', captureId, (taken, bytes) => taken >= maxEvents || bytes > maxBytes) : [];
  const pick = selectBatch({
    entries: entries.map((row) => row.bytes),
    pages: pages.map((row) => row.bytes),
    events: queuedEvents.map((row) => row.bytes),
    budget: maxBytes,
    maxEntries,
    maxEvents,
  });
  // The entries' blobs first, then what the budget leaves for the events'.
  const spent = { bytes: 0, counted: new Set() };
  const chosen = await withinBlobBudget(db, captureId, entries.slice(0, pick.entries), maxBlobBytes, refsOf, spent, true);
  const chosenPages = pages.slice(0, pick.pages);
  const chosenEvents = await withinBlobBudget(db, captureId, queuedEvents.slice(0, pick.events), maxBlobBytes, eventRefsOf, spent, !chosen.length);
  const batch = {
    seq,
    entries: chosen.map((row) => row.value),
    pages: chosenPages.map((row) => row.value),
    events: chosenEvents.map((row) => row.value),
    keys: chosen.map((row) => row.key),
    pageKeys: chosenPages.map((row) => row.key),
    eventKeys: chosenEvents.map((row) => row.key),
    bytes:
      pick.bytes -
      entries.slice(chosen.length, pick.entries).reduce((sum, row) => sum + row.bytes, 0) -
      queuedEvents.slice(chosenEvents.length, pick.events).reduce((sum, row) => sum + row.bytes, 0),
  };
  if (batch.keys.length || batch.pageKeys.length || batch.eventKeys.length) {
    await updateCapture(captureId, { pin: { seq, entryKeys: batch.keys, pageKeys: batch.pageKeys, eventKeys: batch.eventKeys } });
  }
  return batch;
}

/**
 * The first of `rows` (queued entries, or events, in order, whose digests
 * `refs` gives) whose blobs the server may lack, those still 'pending'
 * here, come to no more than `maxBlobBytes` of payload with what `spent`
 * counted before them, each blob counted once, and with `first` the first
 * row whatever its blobs: what a batch uploads before its chunk is bounded
 * as its chunk is (see BATCH_BLOB_BYTES in blobs.js). `spent` ({ bytes,
 * counted }) is counted on, for the events after the entries.
 */
async function withinBlobBudget(db, captureId, rows, maxBlobBytes, refs, spent, first) {
  if (!Number.isFinite(maxBlobBytes) || !rows.length) return rows;
  const { t } = tx(db, ['blobs'], 'readonly');
  const store = t.objectStore('blobs');
  for (let i = 0; i < rows.length; i++) {
    for (const digest of refs(rows[i].value)) {
      if (spent.counted.has(digest)) continue;
      spent.counted.add(digest);
      const blob = await wrap(store.get([captureId, digest]));
      if (blob?.state === 'pending') spent.bytes += blob.size;
    }
    if ((i > 0 || !first) && spent.bytes > maxBlobBytes) return rows.slice(0, i);
  }
  return rows;
}

/** A pinned batch read back, or null if any of its records is gone. */
async function readPinned(db, captureId, pin) {
  // A pin written by version 2 of the database names no events.
  const eventKeys = pin.eventKeys ?? [];
  const { t } = tx(db, Object.keys(QUEUES), 'readonly');
  const [rows, pageRows, eventRows] = await Promise.all([
    Promise.all(pin.entryKeys.map((key) => wrap(t.objectStore('entries').get(key)))),
    Promise.all(pin.pageKeys.map((key) => wrap(t.objectStore('pages').get(key)))),
    Promise.all(eventKeys.map((key) => wrap(t.objectStore('events').get(key)))),
  ]);
  if ([...rows, ...pageRows, ...eventRows].some((row) => row?.captureId !== captureId)) return null;
  const entries = rows.map((row) => row.entry);
  const pages = pageRows.map((row) => row.page);
  const events = eventRows.map((row) => row.event);
  return {
    seq: pin.seq,
    entries,
    pages,
    events,
    keys: pin.entryKeys,
    pageKeys: pin.pageKeys,
    eventKeys,
    bytes: [...entries, ...pages, ...events].reduce((sum, value) => sum + byteSize(value), 0),
  };
}

/**
 * Take out of a capture's queue what `picks`, { entry, page, event }, each a
 * function of a value, chooses, its blobs used by it no more. A batch pinned
 * with one of them is picked again (see readPinned()). Resolves to how many
 * entries went.
 */
export const dropQueued = retried(async function dropQueued(captureId, picks) {
  const db = await openDb();
  const { t, done } = tx(db, [...Object.keys(QUEUES), 'blobs'], 'readwrite');
  const dropped = { entries: [], pages: [], events: [] };
  for (const [name, field] of Object.entries(QUEUES)) {
    const pick = picks[field];
    const queue = t.objectStore(name);
    await new Promise((resolve, reject) => {
      const cursorReq = queue.index('captureId').openCursor(IDBKeyRange.only(captureId));
      cursorReq.onerror = () => reject(unwritten(cursorReq.error));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return resolve();
        if (pick(cursor.value[field])) {
          dropped[name].push(cursor.value[field]);
          queue.delete(cursor.primaryKey);
        }
        cursor.continue();
      };
    });
  }
  let grown = 0;
  const blobStore = t.objectStore('blobs');
  for (const entry of dropped.entries) grown += await countUses(blobStore, captureId, null, refsOf(entry));
  for (const event of dropped.events) grown += await countUses(blobStore, captureId, null, eventRefsOf(event));
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
  return dropped.entries.length;
});

/**
 * Let go of a capture's pinned batch, after the server refused the whole of
 * it as too large: it stored nothing for the seq, so the next pinBatch()
 * picks again under the same seq, a smaller batch, or one led by the entry
 * cut down to fit.
 */
export async function unpin(captureId) {
  await updateCapture(captureId, { pin: null });
}

/**
 * A capture's oldest entries, pages or events, each with its byteSize(), until
 * `enough(taken, bytes)` says no more could go into a batch.
 *
 * One transaction per store: an IndexedDB transaction closes as soon as the
 * event loop turns with no request outstanding, so one transaction spanning
 * two awaited cursor walks would be inactive by the time the second started.
 */
async function readUntil(db, name, captureId, enough) {
  const field = QUEUES[name];
  const rows = [];
  let bytes = 0;
  const { t } = tx(db, [name], 'readonly');
  await new Promise((resolve, reject) => {
    const cursorReq = t.objectStore(name).index('captureId').openCursor(IDBKeyRange.only(captureId));
    cursorReq.onerror = () => reject(cursorReq.error);
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || enough(rows.length, bytes)) return resolve();
      const value = cursor.value[field];
      const size = byteSize(value);
      rows.push({ key: cursor.primaryKey, value, bytes: size });
      bytes += size;
      cursor.continue();
    };
  });
  return rows;
}

/** A capture's oldest queued events, at most `limit` of them. */
export async function oldestEvents(captureId, limit) {
  const db = await openDb();
  return (await readUntil(db, 'events', captureId, (taken) => taken >= limit)).map((row) => row.value);
}

/**
 * Overwrite a pending entry under its own key, so it keeps its place in the
 * queue and a restarted worker finds the new version. A blob the old version
 * referred to and the new one does not is used by one entry less (see
 * countUses()), in the same transaction.
 */
export const replaceEntry = retried(async function replaceEntry(captureId, key, entry) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries', 'blobs'], 'readwrite');
  const entries = t.objectStore('entries');
  const before = (await wrap(entries.get(key)))?.entry ?? null;
  entries.put({ captureId, entry }, key);
  const grown = await countUses(t.objectStore('blobs'), captureId, refsOf(entry), before ? refsOf(before) : null);
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
});

/** Overwrite a pending event under its own key, as replaceEntry() an entry, the blobs it no longer refers to used once less. */
export const replaceEvent = retried(async function replaceEvent(captureId, key, event) {
  const db = await openDb();
  const { t, done } = tx(db, ['events', 'blobs'], 'readwrite');
  const events = t.objectStore('events');
  const before = (await wrap(events.get(key)))?.event ?? null;
  events.put({ captureId, event }, key);
  const grown = await countUses(t.objectStore('blobs'), captureId, eventRefsOf(event), before ? eventRefsOf(before) : null);
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
});

/**
 * Delete an acknowledged batch, from pinBatch(), and record its seq as the
 * capture's last chunk sent, with the entries and events it carried counted
 * as uploaded, and nothing pinned. Resolves to the capture's record as it
 * now is.
 *
 * One transaction, so the entries and the seq that numbered them disappear and
 * advance together. Recorded separately, a restart between the two would find
 * the entries gone but the old seq, and send the next batch under a seq the
 * server already holds, replacing that chunk.
 *
 * With `keepEvents`, for a reply that did not count the events the chunk
 * carried, the batch's events are not deleted: the server did not keep them,
 * so they stay here, for Save .har. The capture is marked `eventsRefused`,
 * in the same transaction, so that none is sent to that server again.
 */
export const commitBatch = retried(async function commitBatch(captureId, batch, { keepEvents = false } = {}) {
  const db = await openDb();
  const { t, done } = tx(db, [...Object.keys(QUEUES), 'blobs', 'captures'], 'readwrite');
  const entryStore = t.objectStore('entries');
  for (const key of batch.keys) entryStore.delete(key);
  // The blobs its entries referred to are used by them no more.
  let grown = 0;
  const blobStore = t.objectStore('blobs');
  for (const entry of batch.entries ?? []) grown += await countUses(blobStore, captureId, null, refsOf(entry));
  const pageStore = t.objectStore('pages');
  for (const key of batch.pageKeys) pageStore.delete(key);
  const eventKeys = batch.eventKeys ?? [];
  if (!keepEvents) {
    const eventStore = t.objectStore('events');
    for (const key of eventKeys) eventStore.delete(key);
    // As are those its events referred to; events kept here keep theirs.
    for (const event of batch.events ?? []) grown += await countUses(blobStore, captureId, null, eventRefsOf(event));
  }
  const captures = t.objectStore('captures');
  const record = await wrap(captures.get(captureId));
  // The server took it, so the failures noted before are over.
  const next = record
    ? {
        ...record,
        seq: batch.seq,
        uploaded: record.uploaded + batch.keys.length,
        uploadedEvents: (record.uploadedEvents ?? 0) + (keepEvents ? 0 : eventKeys.length),
        eventsRefused: Boolean(record.eventsRefused || keepEvents),
        pin: null,
        failures: 0,
        retryAt: null,
        lastError: null,
      }
    : null;
  if (next) captures.put(next);
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
  return next;
});

// ---------------------------------------------------------------------------
// Blobs
// ---------------------------------------------------------------------------
//
// A blob's record is { captureId, digest, bytes, encoding, size, uses,
// state, have } under [captureId, digest] in the blobs store: its digest,
// its length, 'text' or 'base64', the size of its payload in this browser,
// 0 when it holds none, how many queued entries and events refer to it,
// 'pending' until the server is known to have it, 'present' after, or
// 'rejected' once it refused it, with `reason`, and whether `have` is asked
// about it (see blobPlan() in blobs.js).
//
// Its payload, a Blob of the text a blob op sends (the body's UTF-8, or its
// base64), is { captureId, digest, blob } under the same key in the
// payloads store, written once, when it is first kept, and deleted when it
// is let go: the record's changes write the record alone, and no Blob read
// back from the database is ever put into it again. Chrome's SQLite backend
// for IndexedDB copies each Blob a transaction puts as it commits, reading
// it through the Blob's own connection, and a Blob the database gave out is
// served by the database only while a page holds it: one put back into its
// record, as a payload kept in the record was with every change of the
// record, failed to copy whenever the page's Blob was garbage collected
// before the copy ended, and the transaction aborted (DataError "Failed to
// write blobs (Error)"), losing the entry whose queueing changed the record
// (test/e2e/scenarios/blob-writes.mjs). A Blob made of the payload's text,
// as here, is copied whole, garbage collected or not.
//
// The payload is let go once no queued entry refers to the blob: nothing
// is left to upload it for, or to put it back into. A blob the server has,
// or refused, keeps its record, without the payload, so that the capture's
// later entries that refer to it again need ask nothing, and upload
// nothing again; a pending one goes whole. All of a capture's go with it
// (discardCapture()).

/** The bytes of payload kept for every capture together, or null until counted. See localBlobBytes(). */
let blobBytesKnown = null;

/**
 * Count the uses of the blobs in `next` (the digests an entry or an event
 * refers to) one up and those in `before` one down, as it is queued,
 * replaced or committed, in the transaction of `store`, the blobs store. A
 * blob that `next` names and that has no record is made from `blobs`, the
 * ones toReferences() or a snapshot made; one whose payload went is given
 * it back. One that ends unused loses its payload. Resolves to how many
 * bytes of payload were kept more (or, negative, less).
 */
async function countUses(store, captureId, next, before, blobs = []) {
  const payloads = store.transaction.objectStore('payloads');
  const now = next ?? new Set();
  const then = before ?? new Set();
  let grown = 0;
  for (const digest of new Set([...now, ...then])) {
    const change = (now.has(digest) ? 1 : 0) - (then.has(digest) ? 1 : 0);
    if (!change) continue;
    const key = [captureId, digest];
    let row = (await wrap(store.get(key))) ?? null;
    const made = blobs.find((b) => b.digest === digest);
    if (change > 0) {
      if (!row && !made) continue; // nothing to keep: a reference this browser did not make
      if (!row) row = { captureId, digest, bytes: made.bytes, encoding: made.encoding, size: 0, uses: 0, state: 'pending', have: made.have !== false };
      if (!row.size && made && row.state !== 'rejected') {
        // As the body that gives it back is encoded, which need not be as
        // the body that stored it first was (see payloadFor() in blobs.js).
        const payload = new Blob([made.payload]);
        payloads.put({ captureId, digest, blob: payload }, key);
        row.encoding = made.encoding;
        row.size = payload.size;
        grown += row.size;
      }
      row.uses += 1;
      store.put(row, key);
    } else if (row) {
      row.uses = Math.max(0, row.uses - 1);
      if (row.uses === 0) {
        grown -= row.size;
        payloads.delete(key);
        if (row.state === 'present' || row.state === 'rejected') store.put({ ...row, size: 0 }, key);
        else store.delete(key);
      } else {
        store.put(row, key);
      }
    }
  }
  return grown;
}

/** The records of a capture's blobs named by `digests`, in that order: undefined for one it has none of. */
export async function blobRows(captureId, digests) {
  const db = await openDb();
  const { t } = tx(db, ['blobs'], 'readonly');
  const store = t.objectStore('blobs');
  return Promise.all(digests.map((digest) => wrap(store.get([captureId, digest]))));
}

/** Note that the capture's server has these blobs: nothing need be asked or uploaded of them again for it. */
export const markPresent = retried(async function markPresent(captureId, digests) {
  if (!digests.length) return;
  const db = await openDb();
  const { t, done } = tx(db, ['blobs'], 'readwrite');
  const store = t.objectStore('blobs');
  for (const digest of digests) {
    const key = [captureId, digest];
    const row = await wrap(store.get(key));
    // One no queued entry uses has no payload left to let go (see countUses()).
    if (row && row.state !== 'present') store.put({ ...row, state: 'present' }, key);
  }
  await done;
});

/**
 * Note that the capture's server refused these blobs, a Map of digest to
 * why: none is asked about or uploaded again for it, their payloads go, and
 * an entry that refers to one is left out for that reason (see
 * provideBlobs() in background.js).
 */
export const markRejected = retried(async function markRejected(captureId, reasons) {
  if (!reasons.size) return;
  const db = await openDb();
  const { t, done } = tx(db, ['blobs'], 'readwrite');
  const store = t.objectStore('blobs');
  let grown = 0;
  for (const [digest, reason] of reasons) {
    const key = [captureId, digest];
    const row = await wrap(store.get(key));
    if (!row || row.state === 'present') continue;
    grown -= row.size;
    t.objectStore('payloads').delete(key);
    store.put({ ...row, state: 'rejected', reason, size: 0 }, key);
  }
  await done;
  if (blobBytesKnown !== null) blobBytesKnown += grown;
});

/**
 * The text a capture's blob holds, as a blob op sends it, or null when this
 * browser does not hold it: its UTF-8 decoded with a byte order mark kept,
 * which Blob.text() would drop, giving other bytes than were hashed.
 */
export async function blobText(captureId, digest) {
  const payload = await blobPayload(captureId, digest);
  return payload ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(await payload.blob.arrayBuffer()) : null;
}

/** A capture's blob as stored, its payload a Blob, or null when this browser does not hold it. */
export async function blobPayload(captureId, digest) {
  const db = await openDb();
  const { t } = tx(db, ['blobs'], 'readonly');
  const key = [captureId, digest];
  const [row, payload] = await Promise.all([wrap(t.objectStore('blobs').get(key)), wrap(t.objectStore('payloads').get(key))]);
  return row && payload ? { encoding: row.encoding, blob: payload.blob } : null;
}

/** How many of a capture's blobs wait to upload, and their bytes. */
export async function blobsWaiting(captureId) {
  if (captureId == null) return { blobs: 0, bytes: 0 };
  const db = await openDb();
  const { t } = tx(db, ['blobs'], 'readonly');
  const rows = await wrap(t.objectStore('blobs').index('captureId').getAll(IDBKeyRange.only(captureId)));
  const waiting = rows.filter((row) => row.state === 'pending' && row.uses > 0);
  return { blobs: waiting.length, bytes: waiting.reduce((sum, row) => sum + row.bytes, 0) };
}

/**
 * The bytes of payload this browser keeps of blobs, every capture's
 * together, which LOCAL_BLOBS_MAX bounds: counted once, and kept up to date
 * by every write of this module.
 */
export async function localBlobBytes() {
  if (blobBytesKnown !== null) return blobBytesKnown;
  const db = await openDb();
  const { t } = tx(db, ['blobs'], 'readonly');
  const rows = await wrap(t.objectStore('blobs').getAll());
  blobBytesKnown = rows.reduce((sum, row) => sum + (row.size || 0), 0);
  return blobBytesKnown;
}

/** How many entries, pages and events a capture has queued. */
export async function counts(captureId) {
  if (captureId == null) return { entries: 0, pages: 0, events: 0 };
  const db = await openDb();
  const { t } = tx(db, Object.keys(QUEUES), 'readonly');
  const only = IDBKeyRange.only(captureId);
  const [entries, pages, events] = await Promise.all(
    Object.keys(QUEUES).map((name) => wrap(t.objectStore(name).index('captureId').count(only))),
  );
  return { entries, pages, events };
}

/**
 * What a capture still holds locally of the queues `names`, entries, pages
 * and events by default, each in the order queued. Nothing for no capture,
 * as before any has started.
 */
export async function readAll(captureId, names = Object.keys(QUEUES)) {
  const out = Object.fromEntries(names.map((name) => [name, []]));
  if (captureId == null) return out;
  const db = await openDb();
  const { t } = tx(db, names, 'readonly');
  const only = IDBKeyRange.only(captureId);
  const rows = await Promise.all(names.map((name) => wrap(t.objectStore(name).index('captureId').getAll(only))));
  names.forEach((name, i) => {
    out[name] = rows[i].map((row) => row[QUEUES[name]]);
  });
  return out;
}

/**
 * The keys of a capture's queued entries in the order Save .har writes them:
 * by startedDateTime, those that started together in the order queued.
 * Read one at a time, so that a capture whose entries hold large bodies
 * inline is never held whole; getEntry() reads each.
 */
export async function entryKeysInOrder(captureId) {
  const db = await openDb();
  const { t } = tx(db, ['entries'], 'readonly');
  const keys = [];
  await new Promise((resolve, reject) => {
    const cursorReq = t.objectStore('entries').index('captureId').openCursor(IDBKeyRange.only(captureId));
    cursorReq.onerror = () => reject(cursorReq.error);
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return resolve();
      keys.push({ key: cursor.primaryKey, started: String(cursor.value.entry?.startedDateTime) });
      cursor.continue();
    };
  });
  return keys.sort((a, b) => a.started.localeCompare(b.started)).map(({ key }) => key);
}

/** A queued entry, by its key, or null. */
export async function getEntry(key) {
  const db = await openDb();
  const { t } = tx(db, ['entries'], 'readonly');
  return (await wrap(t.objectStore('entries').get(key)))?.entry ?? null;
}

// ---------------------------------------------------------------------------
// The recorder state
// ---------------------------------------------------------------------------

export async function getMeta(key, fallback = null) {
  const db = await openDb();
  const { t } = tx(db, ['meta'], 'readonly');
  const value = await wrap(t.objectStore('meta').get(key));
  return value === undefined ? fallback : value;
}

/**
 * Not retried(), as the writes above are: `value`, the recorder state, is a
 * snapshot, and its writes are not serialised, so one tried again could land
 * over a newer one, as `recording: true` over Stop's own write, and the next
 * worker would resume a capture the person stopped. The next write of the
 * state writes all of it.
 */
export async function setMeta(key, value) {
  const db = await openDb();
  const { t, done } = tx(db, ['meta'], 'readwrite');
  t.objectStore('meta').put(value, key);
  await done;
}
