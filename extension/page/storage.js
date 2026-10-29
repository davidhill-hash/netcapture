// Web Storage and IndexedDB, as the page agent reads them for the Storage
// stream (see activity.js, which records what this reads). A classic script
// in the agent's isolated world, loaded before page/agent.js, which defines
// globalThis.netcaptureStorage and nothing else.
//
// Chrome does not let an extension's debugger use the DOMStorage and
// IndexedDB domains, so the agent reads them from inside the page, out of
// the page's reach: the isolated world shares the frame's origin, and so its
// storage, and none of the page's scripts or prototypes.
//
//   - read() takes what localStorage or sessionStorage holds now, through
//     the Storage API's own key() and getItem(). Nothing is hooked: a page
//     cannot tell it is read, and there is no event for a write in the
//     document that made it, so the agent reads again about once a second
//     (diff() says what changed), less often where a read costs more.
//   - schema() lists the origin's databases (indexedDB.databases()), and
//     opens each without a version, which never upgrades it, for its object
//     stores, their key paths and indexes, and how many records each holds,
//     in one read-only transaction; never a record. The connection closes
//     once read, at once should the page ask for a newer version, and as
//     soon as it opens when the read gave up on it first (an open waits
//     behind a page's upgrade), so that it never holds the page up. A
//     database gone between the listing
//     and the open would be created by the open: that upgrade is aborted,
//     which leaves it gone.

(function (root) {
  'use strict';

  const LIMITS = Object.freeze({
    /** The most keys of an area read, and the longest value sent whole; a longer one goes by its length. */
    keys: 1000,
    valueChars: 1_000_000,
    /** How often the areas are read: at most once a second, and less often by as much as a read cost, so that reading takes at most `share` of the main thread, up to once in `maxMs`. */
    pollMs: 1000,
    maxMs: 10_000,
    share: 0.004,
    /** The most databases, stores and indexes a schema names, and how long a database's read is waited for. */
    databases: 50,
    stores: 100,
    indexes: 50,
    openMs: 1500,
  });

  const AREAS = Object.freeze(['local', 'session']);

  function areaOf(name) {
    try {
      return name === 'local' ? root.localStorage : root.sessionStorage;
    } catch {
      // A sandboxed frame, or one whose storage is blocked.
      return null;
    }
  }

  /**
   * What area `name` ('local' or 'session') holds now: { items: Map(key ->
   * value), total }, `total` the number of keys it has, of which at most
   * LIMITS.keys are read, and a value longer than LIMITS.valueChars as
   * { over: <length> }. Null when it cannot be read.
   */
  function read(name) {
    const area = areaOf(name);
    if (!area) return null;
    try {
      const total = area.length;
      const items = new Map();
      for (let i = 0; i < total && items.size < LIMITS.keys; i++) {
        const key = area.key(i);
        if (key === null) continue;
        const value = area.getItem(key);
        if (value === null) continue;
        items.set(key, value.length > LIMITS.valueChars ? { over: value.length } : value);
      }
      return { items, total };
    } catch {
      return null;
    }
  }

  const same = (a, b) => a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && a.over === b.over);

  /**
   * What changed from `before` to `after`, two reads of one area, as ops:
   * { op: 'set', key, value }, { op: 'remove', key }, or { op: 'clear' }
   * for an area that held keys and holds none. A key is said removed only
   * when `after` read every key the area has.
   */
  function diff(before, after) {
    if (before.items.size && after.total === 0) return [{ op: 'clear' }];
    const ops = [];
    for (const [key, value] of after.items) if (!before.items.has(key) || !same(before.items.get(key), value)) ops.push({ op: 'set', key, value });
    if (after.total <= after.items.size) for (const key of before.items.keys()) if (!after.items.has(key)) ops.push({ op: 'remove', key });
    return ops;
  }

  /** `items` of a read as a baseline sends them: [key, value] pairs. */
  const pairs = (items) => [...items];

  function idbOf() {
    try {
      return root.indexedDB ?? null;
    } catch {
      return null;
    }
  }

  /** A key path as IndexedDB gives it: a name, a list of names (a DOMStringList or an array), or null. */
  function keyPathOf(path) {
    if (typeof path === 'string' || path === null) return path;
    try {
      return Array.from(path ?? [], String);
    } catch {
      return null;
    }
  }

  /**
   * One database's schema: { name, version, stores }, or { name, error }
   * when it could not be read in time, or null when it is gone.
   */
  function describeDb(idb, name) {
    return new Promise((resolve) => {
      let settled = false;
      let db = null;
      const close = (connection) => {
        try {
          connection?.close();
        } catch {
          // Closed already.
        }
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        close(db);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ name, error: 'timeout' }), LIMITS.openMs);
      let request;
      try {
        request = idb.open(name);
      } catch {
        return finish({ name, error: 'open' });
      }
      // Only a database that does not exist is upgraded by an open without a
      // version: it was deleted since the listing, and is not created again.
      request.onupgradeneeded = () => {
        try {
          request.transaction.abort();
        } catch {
          // Aborted already.
        }
      };
      request.onerror = (event) => {
        event.preventDefault?.();
        finish(null);
      };
      request.onblocked = () => finish({ name, error: 'blocked' });
      request.onsuccess = () => {
        const connection = request.result;
        // Open only after the read gave up on it, as behind a page's long
        // upgrade: nothing waits for it, and kept, it would hold up the
        // page's next upgrade or delete for as long as the frame lives.
        if (settled) return close(connection);
        db = connection;
        // The page asks for a newer version: let it have the database at once.
        db.onversionchange = () => {
          close(connection);
          finish({ name, error: 'versionchange' });
        };
        const names = Array.from(db.objectStoreNames).slice(0, LIMITS.stores);
        const out = { name, version: db.version, stores: [] };
        if (!names.length) return finish(out);
        let tx;
        try {
          tx = db.transaction(names, 'readonly');
        } catch {
          return finish({ name, error: 'transaction' });
        }
        for (const storeName of names) {
          const store = tx.objectStore(storeName);
          const item = {
            name: storeName,
            keyPath: keyPathOf(store.keyPath),
            autoIncrement: store.autoIncrement,
            indexes: Array.from(store.indexNames)
              .slice(0, LIMITS.indexes)
              .map((indexName) => {
                const index = store.index(indexName);
                return { name: indexName, keyPath: keyPathOf(index.keyPath), unique: index.unique, multiEntry: index.multiEntry };
              }),
          };
          const count = store.count();
          count.onsuccess = () => {
            item.count = count.result;
          };
          out.stores.push(item);
        }
        tx.oncomplete = () => finish(out);
        tx.onabort = () => finish(out);
        tx.onerror = (event) => event.preventDefault?.();
      };
    });
  }

  /**
   * The schemas of this origin's databases: { databases, total }, `total`
   * the number listed, of which at most LIMITS.databases are read. Null
   * when IndexedDB cannot be reached from this frame.
   */
  async function schema() {
    const idb = idbOf();
    if (!idb || typeof idb.databases !== 'function') return null;
    let list;
    try {
      list = await idb.databases();
    } catch {
      return null;
    }
    const databases = [];
    for (const info of list.slice(0, LIMITS.databases)) {
      if (typeof info?.name !== 'string') continue;
      const db = await describeDb(idb, info.name);
      if (db) databases.push(db);
    }
    return { databases, total: list.length };
  }

  root.netcaptureStorage = Object.freeze({ LIMITS, AREAS, read, diff, pairs, schema });
})(globalThis);
