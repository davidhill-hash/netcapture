// IndexedDB storage for pending entries, pages and recorder state.
//
// A finished entry is written here before anything is uploaded and is deleted
// only after the server has acknowledged the chunk that carried it. If the
// service worker is torn down, the network drops or the server errors, the
// worst outcome is a chunk uploaded twice, which the server overwrites by
// sequence number.

const DB_NAME = 'netcapture';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { autoIncrement: true });
      if (!db.objectStoreNames.contains('pages')) db.createObjectStore('pages', { autoIncrement: true });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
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

/** Approximate serialized size, used only to decide when a chunk is full. */
function sizeOf(value) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return 1024;
  }
}

export async function appendEntry(record) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries'], 'readwrite');
  t.objectStore('entries').add(record);
  await done;
}

export async function appendPage(record) {
  const db = await openDb();
  const { t, done } = tx(db, ['pages'], 'readwrite');
  t.objectStore('pages').add(record);
  await done;
}

/**
 * Read (but do not delete) the next batch to upload.
 *
 * Always returns at least one entry when any exist, even if that entry is over
 * budget, so an entry larger than a batch still goes out. One larger than the
 * server accepts is cut down by runFlush() and stored with replaceEntry().
 */
export async function peekBatch({ maxEntries, maxBytes }) {
  const db = await openDb();

  // Entries and pages use separate transactions: an IndexedDB transaction
  // closes as soon as the event loop turns with no request outstanding, so one
  // transaction spanning two awaited cursor walks would be inactive by the
  // time the second started.
  const entries = [];
  const keys = [];
  let bytes = 0;
  {
    const { t } = tx(db, ['entries'], 'readonly');
    await new Promise((resolve, reject) => {
      const cursorReq = t.objectStore('entries').openCursor();
      cursorReq.onerror = () => reject(cursorReq.error);
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return resolve();
        const size = sizeOf(cursor.value);
        // Take at least one entry regardless of the byte budget.
        if (entries.length && (entries.length >= maxEntries || bytes + size > maxBytes)) return resolve();
        entries.push(cursor.value);
        keys.push(cursor.key);
        bytes += size;
        cursor.continue();
      };
    });
  }

  const pages = [];
  const pageKeys = [];
  {
    const { t } = tx(db, ['pages'], 'readonly');
    const store = t.objectStore('pages');
    const [values, storedKeys] = await Promise.all([wrap(store.getAll()), wrap(store.getAllKeys())]);
    pages.push(...values);
    pageKeys.push(...storedKeys);
  }

  return { entries, keys, pages, pageKeys, bytes };
}

/**
 * Overwrite a pending entry under its own key, so it keeps its place in the
 * queue and a restarted worker finds the new version.
 */
export async function replaceEntry(key, record) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries'], 'readwrite');
  t.objectStore('entries').put(record, key);
  await done;
}

/**
 * Delete an acknowledged batch and record `seq` as the last chunk sent.
 *
 * One transaction, so the entries and the seq that numbered them disappear and
 * advance together. Recorded separately, a restart between the two would find
 * the entries gone but the old seq, and send the next batch under a seq the
 * server already holds, replacing that chunk.
 */
export async function dropBatch(keys, pageKeys, seq) {
  const db = await openDb();
  const { t, done } = tx(db, ['entries', 'pages', 'meta'], 'readwrite');
  const entryStore = t.objectStore('entries');
  for (const key of keys) entryStore.delete(key);
  const pageStore = t.objectStore('pages');
  for (const key of pageKeys) pageStore.delete(key);
  t.objectStore('meta').put(seq, 'seq');
  await done;
}

export async function counts() {
  const db = await openDb();
  const { t } = tx(db, ['entries', 'pages'], 'readonly');
  const [entries, pages] = await Promise.all([
    wrap(t.objectStore('entries').count()),
    wrap(t.objectStore('pages').count()),
  ]);
  return { entries, pages };
}

/** Everything still held locally. Used by the local-download path. */
export async function readAll() {
  const db = await openDb();
  const { t } = tx(db, ['entries', 'pages'], 'readonly');
  const [entries, pages] = await Promise.all([
    wrap(t.objectStore('entries').getAll()),
    wrap(t.objectStore('pages').getAll()),
  ]);
  return { entries, pages };
}

/** Empty the queue for a new capture, whose chunks are numbered from 1 again. */
export async function clearAll() {
  const db = await openDb();
  const { t, done } = tx(db, ['entries', 'pages', 'meta'], 'readwrite');
  t.objectStore('entries').clear();
  t.objectStore('pages').clear();
  t.objectStore('meta').delete('seq');
  await done;
}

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
