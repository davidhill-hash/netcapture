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
// Version 3 of the database. Version 1 (releases 1.0.0 and 1.0.1) held the
// entries of one capture, unlabelled, and that capture's seq in `meta`.
// Opening it upgrades it in place, in one transaction: see upgradeFrom1().
// Version 2 queued entries and pages by capture, as now; version 3 adds the
// events store, and keeps everything else as it was.

import { MAX_BATCH_EVENTS, byteSize, selectBatch } from './batch.js';

const DB_NAME = 'netcapture';
const DB_VERSION = 3;

/** The stores a capture queues records in, and the field each record keeps its value under. */
const QUEUES = Object.freeze({ entries: 'entry', pages: 'page', events: 'event' });

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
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
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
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

function tx(db, names, mode) {
  const t = db.transaction(names, mode);
  const done = new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
  return { t, done };
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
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
    pin: null,
    failures: 0,
    retryAt: null,
    lastError: null,
  };
}

export async function putCapture(record) {
  const db = await openDb();
  const { t, done } = tx(db, ['captures'], 'readwrite');
  t.objectStore('captures').put(record);
  await done;
  return record;
}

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
export async function updateCapture(captureId, patch) {
  const db = await openDb();
  const { t, done } = tx(db, ['captures'], 'readwrite');
  const store = t.objectStore('captures');
  const current = await wrap(store.get(captureId));
  const next = current ? (typeof patch === 'function' ? patch(current) : { ...current, ...patch }) : null;
  if (next) store.put(next);
  await done;
  return next;
}

/** Delete a capture's record and everything it has queued. */
export async function discardCapture(captureId) {
  const db = await openDb();
  const { t, done } = tx(db, [...Object.keys(QUEUES), 'captures'], 'readwrite');
  for (const name of Object.keys(QUEUES)) {
    const store = t.objectStore(name);
    for (const key of await wrap(store.index('captureId').getAllKeys(IDBKeyRange.only(captureId)))) store.delete(key);
  }
  t.objectStore('captures').delete(captureId);
  await done;
}

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

export async function appendEntry(captureId, entry) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries'], 'readwrite');
  t.objectStore('entries').add({ captureId, entry });
  await done;
}

export async function appendPage(captureId, page) {
  const db = await openDb();
  const { t, done } = tx(db, ['pages'], 'readwrite');
  t.objectStore('pages').add({ captureId, page });
  await done;
}

export async function appendEvent(captureId, event) {
  const db = await openDb();
  const { t, done } = tx(db, ['events'], 'readwrite');
  t.objectStore('events').add({ captureId, event });
  await done;
}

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
export async function pinBatch(captureId, { maxEntries, maxBytes, events = false, maxEvents = MAX_BATCH_EVENTS }) {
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
  const chosen = entries.slice(0, pick.entries);
  const chosenPages = pages.slice(0, pick.pages);
  const chosenEvents = queuedEvents.slice(0, pick.events);
  const batch = {
    seq,
    entries: chosen.map((row) => row.value),
    pages: chosenPages.map((row) => row.value),
    events: chosenEvents.map((row) => row.value),
    keys: chosen.map((row) => row.key),
    pageKeys: chosenPages.map((row) => row.key),
    eventKeys: chosenEvents.map((row) => row.key),
    bytes: pick.bytes,
  };
  if (batch.keys.length || batch.pageKeys.length || batch.eventKeys.length) {
    await updateCapture(captureId, { pin: { seq, entryKeys: batch.keys, pageKeys: batch.pageKeys, eventKeys: batch.eventKeys } });
  }
  return batch;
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
 * queue and a restarted worker finds the new version.
 */
export async function replaceEntry(captureId, key, entry) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries'], 'readwrite');
  t.objectStore('entries').put({ captureId, entry }, key);
  await done;
}

/** Overwrite a pending event under its own key, as replaceEntry() an entry. */
export async function replaceEvent(captureId, key, event) {
  const db = await openDb();
  const { t, done } = tx(db, ['events'], 'readwrite');
  t.objectStore('events').put({ captureId, event }, key);
  await done;
}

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
export async function commitBatch(captureId, batch, { keepEvents = false } = {}) {
  const db = await openDb();
  const { t, done } = tx(db, [...Object.keys(QUEUES), 'captures'], 'readwrite');
  const entryStore = t.objectStore('entries');
  for (const key of batch.keys) entryStore.delete(key);
  const pageStore = t.objectStore('pages');
  for (const key of batch.pageKeys) pageStore.delete(key);
  const eventKeys = batch.eventKeys ?? [];
  if (!keepEvents) {
    const eventStore = t.objectStore('events');
    for (const key of eventKeys) eventStore.delete(key);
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
  return next;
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
 * Everything a capture still holds locally. Used by the local-download path.
 * Nothing for no capture, as before any has started: Save .har then saves an
 * empty HAR, as 1.0.1 did, rather than failing on a key IndexedDB refuses.
 */
export async function readAll(captureId) {
  if (captureId == null) return { entries: [], pages: [], events: [] };
  const db = await openDb();
  const { t } = tx(db, Object.keys(QUEUES), 'readonly');
  const only = IDBKeyRange.only(captureId);
  const [entries, pages, events] = await Promise.all(
    Object.keys(QUEUES).map((name) => wrap(t.objectStore(name).index('captureId').getAll(only))),
  );
  return { entries: entries.map((row) => row.entry), pages: pages.map((row) => row.page), events: events.map((row) => row.event) };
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

export async function setMeta(key, value) {
  const db = await openDb();
  const { t, done } = tx(db, ['meta'], 'readwrite');
  t.objectStore('meta').put(value, key);
  await done;
}
