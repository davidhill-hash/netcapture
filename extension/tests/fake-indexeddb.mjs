// An in-memory IndexedDB with only the surface store.js uses, so the upload
// queue can be tested in Node, which has no IndexedDB.
//
// It keeps the two properties the queue's correctness rests on: a readwrite
// transaction applies all of its writes together when it completes, and a
// transaction may only touch the object stores it was opened on. Every commit
// is logged, so replay(n) can rebuild the database as a restarted worker would
// find it after a crash following the first n commits.

const later = (fn) => setTimeout(fn, 0);

/** IndexedDB key order, for the key types store.js uses. */
const compare = (a, b) =>
  typeof a === typeof b ? (a < b ? -1 : a > b ? 1 : 0) : typeof a === 'number' ? -1 : 1;

function applyTo(rows, [, op, key, value]) {
  if (op === 'put') rows.set(key, value);
  else if (op === 'delete') rows.delete(key);
  else rows.clear();
}

export function installFakeIndexedDB() {
  /** Committed rows: store name -> Map(key -> value). */
  const data = new Map();
  const autoKeys = new Map();
  /** One array of [store, op, key, value] per committed readwrite transaction. */
  const commits = [];

  const db = {
    objectStoreNames: { contains: (name) => data.has(name) },
    createObjectStore(name, { autoIncrement = false } = {}) {
      data.set(name, new Map());
      if (autoIncrement) autoKeys.set(name, 0);
    },
    transaction(names, mode = 'readonly') {
      const scope = [].concat(names);
      const ops = [];
      let outstanding = 0;
      let finished = false;
      const t = { error: null, oncomplete: null, onerror: null, onabort: null };

      // Like IndexedDB, the transaction completes once a turn of the event
      // loop passes with no request outstanding.
      const complete = () => {
        if (finished || outstanding) return;
        finished = true;
        if (ops.length) {
          commits.push(ops);
          for (const op of ops) applyTo(data.get(op[0]), op);
        }
        t.oncomplete?.();
      };
      const settle = (req, run) => {
        outstanding++;
        later(() => {
          try {
            req.result = run();
            req.onsuccess?.();
          } catch (err) {
            req.error = err;
            req.onerror?.();
            finished = true;
            t.error = err;
            t.onerror?.();
          } finally {
            outstanding--;
            later(complete);
          }
        });
        return req;
      };
      const request = (run) => settle({ result: undefined, error: null, onsuccess: null, onerror: null }, run);
      later(complete);

      /** What this transaction sees: the committed rows plus its own writes. */
      const view = (name) => {
        const rows = new Map(data.get(name));
        for (const op of ops) if (op[0] === name) applyTo(rows, op);
        return [...rows].sort(([a], [b]) => compare(a, b));
      };

      t.objectStore = (name) => {
        if (!scope.includes(name)) throw new Error(`NotFoundError: ${name} is not in this transaction's scope`);
        const write = (op) => {
          if (mode !== 'readwrite') throw new Error('ReadOnlyError: the transaction is read-only');
          return request(() => {
            if (op[1] === 'add') {
              const key = autoKeys.get(name) + 1;
              autoKeys.set(name, key);
              ops.push([name, 'put', key, op[3]]);
              return key;
            }
            ops.push(op);
            return op[2];
          });
        };
        return {
          add: (value) => write([name, 'add', undefined, structuredClone(value)]),
          put: (value, key) => write([name, 'put', key, structuredClone(value)]),
          delete: (key) => write([name, 'delete', key]),
          clear: () => write([name, 'clear']),
          get: (key) => request(() => structuredClone(new Map(view(name)).get(key))),
          getAll: () => request(() => view(name).map(([, value]) => structuredClone(value))),
          getAllKeys: () => request(() => view(name).map(([key]) => key)),
          count: () => request(() => view(name).length),
          openCursor() {
            const rows = view(name);
            let i = 0;
            const req = { result: null, error: null, onsuccess: null, onerror: null };
            const step = () =>
              settle(req, () => {
                if (i >= rows.length) return null;
                const [key, value] = rows[i++];
                return { key, value: structuredClone(value), continue: step };
              });
            return step();
          },
        };
      };
      return t;
    },
  };

  globalThis.indexedDB = {
    open() {
      const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      later(() => {
        if (!data.size) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  /** The database as it would be found after a crash following `n` commits. */
  function replay(n) {
    const out = new Map([...data.keys()].map((name) => [name, new Map()]));
    for (const ops of commits.slice(0, n)) for (const op of ops) applyTo(out.get(op[0]), op);
    return out;
  }

  return { commits, replay, data };
}
