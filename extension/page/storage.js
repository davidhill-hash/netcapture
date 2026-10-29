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
//     never a record: the stores from a transaction that makes no request,
//     then each store counted in a read-only transaction of its own, up to
//     10,000 records, walking at most twice as many, since Chrome counts by
//     walking them all and the page's writes to the store wait meanwhile; a
//     store holding more is said to hold more. The connection closes once
//     read, at once should the page ask for a newer version, the count
//     under way given up, and as soon as it opens when the read gave up on
//     it first (an open waits behind a page's upgrade), so that it never
//     holds the page up. A database gone between the listing and the open
//     would be created by the open: that upgrade is aborted, which leaves
//     it gone.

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
    /** The most databases, stores and indexes a schema names, and how long a database's open is waited for. */
    databases: 50,
    stores: 100,
    indexes: 50,
    openMs: 1500,
    /** The most records a store's count walks (more are said as more), and how long a database's stores are counted for in all. */
    countKeys: 10_000,
    countMs: 1000,
    /** How long after its document has loaded a frame first reads its schemas: the page opens and upgrades its own databases then. */
    schemaDelayMs: 1000,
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

  /**
   * What tells a stored value's change: its length and a 53-bit hash of it
   * (cyrb53), as `s:<length>:<hash>`, never the value. The agent sends it
   * with a value it masked, as masked alike whatever state of a password it
   * is, and the worker keeps it of each value it knows (activity.js), so
   * that a write of another state is still a change, and what two agents
   * report of one value agrees. A change that keeps both is missed, once in
   * 2^53.
   */
  function fingerprint(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `s:${text.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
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

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  /**
   * How many records a store holds, in a read-only transaction of its own,
   * walking at most twice LIMITS.countKeys of them: { count, ms }, or { over, ms }
   * for a store that holds more than `over` records, `ms` how long the
   * transaction held the store. Chrome counts by walking every record, and
   * the page's writes to the store, and its upgrades, wait for the
   * transaction to end: a million records take half a second on a Mac
   * (docs/extension.md, What reading storage costs). A cursor
   * that skips LIMITS.countKeys records says whether there are more, and
   * only a store with no more than that is counted. Null when it cannot be
   * read. `onTx` is told of the transaction while it runs, so that it can be
   * aborted.
   */
  function countOf(db, storeName, onTx) {
    return new Promise((resolve) => {
      let tx;
      try {
        tx = db.transaction(storeName, 'readonly');
      } catch {
        return resolve(null);
      }
      const started = now();
      let got = null;
      let skipped = false;
      onTx(tx);
      try {
        const store = tx.objectStore(storeName);
        const walk = store.openKeyCursor();
        walk.onsuccess = () => {
          const cursor = walk.result;
          if (cursor && !skipped) {
            skipped = true;
            return cursor.advance(LIMITS.countKeys);
          }
          if (cursor) {
            got = { over: LIMITS.countKeys };
            return;
          }
          if (!skipped) {
            got = { count: 0 };
            return;
          }
          const count = store.count();
          count.onsuccess = () => {
            got = { count: count.result };
          };
        };
      } catch {
        try {
          tx.abort();
        } catch {
          // Over already.
        }
      }
      const end = () => {
        onTx(null);
        resolve(got && { ...got, ms: now() - started });
      };
      tx.oncomplete = end;
      tx.onabort = end;
      tx.onerror = (event) => event.preventDefault?.();
    });
  }

  /**
   * One database's schema: { name, version, stores }, or { name, error }
   * when it could not be read in time, or null when it is gone. Its stores'
   * key paths and indexes come from a transaction that makes no request,
   * and so ends at once; then each store is counted on its own (countOf()),
   * for at most LIMITS.countMs in all, a count still waiting then given up
   * and the stores not reached left uncounted. `held(ms)` is told how long
   * each count held its store.
   */
  function describeDb(idb, name, held) {
    return new Promise((resolve) => {
      let settled = false;
      let db = null;
      let tx = null;
      const close = (connection) => {
        try {
          connection?.close();
        } catch {
          // Closed already.
        }
      };
      const abort = () => {
        try {
          tx?.abort();
        } catch {
          // Over already.
        }
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abort();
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
        // Open in time: what is counted next has a budget of its own.
        clearTimeout(timer);
        // The page asks for a newer version: the count under way is given
        // up, and the database let go at once.
        db.onversionchange = () => {
          abort();
          close(connection);
          finish({ name, error: 'versionchange' });
        };
        const names = Array.from(db.objectStoreNames).slice(0, LIMITS.stores);
        const out = { name, version: db.version, stores: [] };
        if (!names.length) return finish(out);
        try {
          const meta = db.transaction(names, 'readonly');
          for (const storeName of names) {
            const store = meta.objectStore(storeName);
            out.stores.push({
              name: storeName,
              keyPath: keyPathOf(store.keyPath),
              autoIncrement: store.autoIncrement,
              indexes: Array.from(store.indexNames)
                .slice(0, LIMITS.indexes)
                .map((indexName) => {
                  const index = store.index(indexName);
                  return { name: indexName, keyPath: keyPathOf(index.keyPath), unique: index.unique, multiEntry: index.multiEntry };
                }),
            });
          }
        } catch {
          return finish({ name, error: 'transaction' });
        }
        (async () => {
          const began = now();
          for (const item of out.stores) {
            const left = LIMITS.countMs - (now() - began);
            if (settled || left <= 0) break;
            // A count waits behind the page's own readwrite transaction on
            // the store: given up, as the stores after it, once out of time.
            let late;
            const got = await Promise.race([
              countOf(connection, item.name, (t) => {
                tx = t;
              }),
              new Promise((resolve) => {
                late = setTimeout(resolve, left, 'late');
              }),
            ]);
            clearTimeout(late);
            if (settled) return;
            if (got === 'late') {
              abort();
              break;
            }
            if (!got) continue;
            if (got.over !== undefined) item.countOver = got.over;
            else item.count = got.count;
            held?.(got.ms);
          }
          finish(out);
        })();
      };
    });
  }

  /**
   * The schemas of this origin's databases: { databases, total }, `total`
   * the number listed, of which at most LIMITS.databases are read. Null
   * when IndexedDB cannot be reached from this frame. `held(ms)` is told
   * how long each store's count held it (see countOf()).
   */
  async function schema({ held = null } = {}) {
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
      const db = await describeDb(idb, info.name, held);
      if (db) databases.push(db);
    }
    return { databases, total: list.length };
  }

  /**
   * Schema reads, each report handed to `post`: read() starts one, or, while
   * one is under way, asks for another after it, so that reads come one at
   * a time. fresh() starts one at once, alongside any under way, which
   * listed the databases before it was called and may miss the last
   * change, as at Stop, and resolves once that one has been handed over.
   * A read done after a later one was handed over is not handed over: what
   * the worker hears last is the newest. `options` go to schema().
   */
  function schemaReads(post, options = {}) {
    let running = null;
    let again = false;
    let started = 0;
    let handed = 0;
    const start = () => {
      const n = ++started;
      return schema(options)
        .then((report) => {
          if (!report || n < handed) return;
          handed = n;
          post(report);
        })
        .catch(() => {});
    };
    const read = () => {
      if (running) {
        again = true;
        return running;
      }
      running = start().finally(() => {
        running = null;
        if (again) {
          again = false;
          read();
        }
      });
      return running;
    };
    const fresh = () => {
      // What was asked meanwhile, this read has.
      again = false;
      return start();
    };
    return { read, fresh };
  }

  root.netcaptureStorage = Object.freeze({ LIMITS, AREAS, read, diff, pairs, fingerprint, schema, schemaReads });
})(globalThis);
