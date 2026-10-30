// An in-memory IndexedDB with only the surface store.js uses, so the upload
// queue can be tested in Node, which has no IndexedDB.
//
// It keeps the properties the queue's correctness rests on:
//
//   - a readwrite transaction applies all of its writes together when it
//     completes, and readwrite transactions run one at a time, so a read and
//     a write in one transaction see nothing another wrote in between;
//   - a transaction may only touch the object stores it was opened on;
//   - opening with a higher version runs onupgradeneeded with the old version,
//     inside a versionchange transaction that can read and rewrite records;
//   - an index lists only records whose value has its key path, in key order
//     and then primary-key order.
//
// Every commit is logged, so replay(n) can rebuild the database as a restarted
// worker would find it after a crash following the first n commits.
//
// seed(version, stores) sets up a database as an older release left it,
// before store.js opens it.
//
// hold(test) holds back the next request test(store, method) picks, such as
// an index's count or a store's add, until release() is called, so a test
// can run something else at the moment the code under test is waiting for
// that request.
//
// fail(test, error) fails the next request test(store, method) picks with
// `error`, and its transaction with it, as a write fails when the disk is
// full. failEvery(test, error) fails every such request until its stop() is
// called, as a disk that stays full, and counts them in its `tries`.
//
// abort(test, error) aborts at its commit, with `error` and nothing of it
// applied, the next readwrite transaction whose writes ([store, op, key,
// value], in order) test(ops) picks, every request of it having succeeded,
// as Chrome aborts one whose blobs it failed to write (DataError "Failed to
// write blobs").
//
// closeConnections() closes every open connection as Chrome does on an error
// of its own: db.transaction() throws InvalidStateError at once, the close
// event comes after, and the next open makes a new connection. failOpen(error)
// fails the next open with `error`.

const later = (fn) => setTimeout(fn, 0);

const rank = (k) => (typeof k === 'number' ? 0 : typeof k === 'string' ? 1 : 2);
/** IndexedDB key order, for the key types store.js uses: numbers, strings, arrays of them. */
function compare(a, b) {
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (Array.isArray(a)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = compare(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

const validKey = (k) =>
  (typeof k === 'number' && !Number.isNaN(k)) || typeof k === 'string' || (Array.isArray(k) && k.every(validKey));

globalThis.IDBKeyRange = {
  // As in Chrome, a range of a value that is no key, such as null, is refused.
  only: (value) => {
    if (!validKey(value)) throw new Error('DataError: The parameter is not a valid key.');
    return { includes: (k) => compare(k, value) === 0 };
  },
  bound: (lower, upper) => ({ includes: (k) => compare(k, lower) >= 0 && compare(k, upper) <= 0 }),
};

/**
 * One array for every array key of the same value, so that the Maps the
 * stores are kept in find an array key by its value, as IndexedDB does.
 */
const interned = new Map();
const canon = (key) => {
  if (!Array.isArray(key)) return key;
  const id = JSON.stringify(key);
  if (!interned.has(id)) interned.set(id, key.slice());
  return interned.get(id);
};

/** The key a record has at `keyPath` (a property name), or undefined. */
const keyAt = (value, keyPath) => (value != null && typeof value === 'object' ? value[keyPath] : undefined);

function applyTo(rows, [, op, key, value]) {
  if (op === 'put') rows.set(canon(key), value);
  else if (op === 'delete') rows.delete(canon(key));
  else rows.clear();
}

export function installFakeIndexedDB() {
  /** Committed rows: store name -> Map(key -> value). */
  const data = new Map();
  /** Store name -> { keyPath, autoIncrement, next, indexes: Map(name -> keyPath) }. */
  const schema = new Map();
  /** One array of [store, op, key, value] per committed readwrite transaction. */
  const commits = [];
  let version = 0;
  /** Readwrite transactions run one after another, each starting once the last has finished. */
  let writer = Promise.resolve();
  /** Requests to hold back, see hold(). */
  const holds = [];
  /** Requests to fail, see fail(), and failures that last, see failEvery(). */
  const fails = [];
  const lasting = new Set();
  /** Commits to abort, see abort(). */
  const aborts = [];
  /** Opens to fail, see failOpen(). */
  const openFails = [];
  /** The connections open now, see closeConnections(). */
  const connections = new Set();
  /** The failure that picks a request for `name`'s `method`, taken off the list: the error to fail it with, or null. */
  const failFor = (name, method) => {
    for (const failure of lasting) {
      if (!failure.test(name, method)) continue;
      failure.tries += 1;
      return failure.error;
    }
    const i = fails.findIndex((f) => f.test(name, method));
    return i === -1 ? null : fails.splice(i, 1)[0].error;
  };
  /** The hold that picks a request for `name`'s `method`, taken off the list: what to wait for, or null. */
  const heldFor = (name, method) => {
    const i = holds.findIndex((h) => h.test(name, method));
    if (i === -1) return null;
    const [h] = holds.splice(i, 1);
    h.caught();
    return h.released;
  };

  const db = {
    get version() {
      return version;
    },
    objectStoreNames: { contains: (name) => data.has(name), [Symbol.iterator]: () => data.keys() },
    createObjectStore(name, { keyPath = null, autoIncrement = false } = {}) {
      data.set(name, new Map());
      schema.set(name, { keyPath, autoIncrement, next: 0, indexes: new Map() });
    },
  };

  /** A connection, on top of `db`: the one thing that is its own is whether it is closed. */
  function connect() {
    let closed = false;
    const connection = Object.create(db);
    connection.onclose = null;
    connection.transaction = (names, mode = 'readonly') => {
      if (closed) throw Object.assign(new Error('The database connection is closing.'), { name: 'InvalidStateError' });
      return transaction([].concat(names), mode);
    };
    connection.close = () => {
      closed = true;
      connections.delete(connection);
    };
    connections.add(connection);
    return connection;
  }

  function transaction(scope, mode, { versionchange = false } = {}) {
    const ops = [];
    let outstanding = 0;
    let finished = false;
    const t = { error: null, oncomplete: null, onerror: null, onabort: null };
    const writes = mode === 'readwrite';
    let release;
    // A readwrite transaction waits for the one before it to finish.
    const ready = writes && !versionchange ? writer : Promise.resolve();
    if (writes && !versionchange) writer = new Promise((resolve) => (release = resolve));
    let active = false;
    ready.then(() => {
      active = true;
      later(complete);
    });

    // Like IndexedDB, the transaction completes once a turn of the event loop
    // passes with no request outstanding.
    const complete = () => {
      if (finished || outstanding || !active) return;
      finished = true;
      const refused = ops.length ? aborts.findIndex((a) => a.test(ops)) : -1;
      if (refused !== -1) {
        t.error = aborts.splice(refused, 1)[0].error;
        release?.();
        t.onabort?.();
        return;
      }
      if (ops.length) {
        commits.push(ops);
        for (const op of ops) applyTo(data.get(op[0]), op);
      }
      release?.();
      t.oncomplete?.();
    };
    const settle = (req, run, what) => {
      outstanding++;
      const held = what ? heldFor(...what) : null;
      const failure = what ? failFor(...what) : null;
      (held ? Promise.all([ready, held]) : ready).then(() =>
        later(() => {
          try {
            if (failure) throw failure;
            req.result = run();
            req.onsuccess?.({ target: req });
          } catch (err) {
            // Like IndexedDB, the error event reaches the transaction before
            // its error is set: that comes with the abort that follows, on a
            // turn of its own, once what awaited the request has run.
            req.error = err;
            req.onerror?.({ target: req });
            t.onerror?.({ target: req });
            finished = true;
            later(() => {
              t.error = err;
              release?.();
              t.onabort?.();
            });
          } finally {
            outstanding--;
            later(complete);
          }
        }),
      );
      return req;
    };
    const request = (run, what) => settle({ result: undefined, error: null, onsuccess: null, onerror: null }, run, what);

    /** What this transaction sees: the committed rows plus its own writes, in key order. */
    const view = (name) => {
      const rows = new Map(data.get(name));
      for (const op of ops) if (op[0] === name) applyTo(rows, op);
      return [...rows].sort(([a], [b]) => compare(a, b));
    };

    /** A cursor over `rows` ([key, primaryKey, value] in order), with update and delete in `name`. */
    const cursorOver = (name, rows, write) => {
      let i = 0;
      const req = { result: null, error: null, onsuccess: null, onerror: null };
      const step = () =>
        settle(req, () => {
          if (i >= rows.length) return null;
          const [key, primaryKey, value] = rows[i++];
          return {
            key,
            primaryKey,
            value: structuredClone(value),
            continue: step,
            update: (next) => write([name, 'put', primaryKey, structuredClone(next)]),
            delete: () => write([name, 'delete', primaryKey]),
          };
        });
      return step();
    };

    t.objectStore = (name) => {
      if (!versionchange && !scope.includes(name)) throw new Error(`NotFoundError: ${name} is not in this transaction's scope`);
      if (!data.has(name)) throw new Error(`NotFoundError: no object store ${name}`);
      const meta = schema.get(name);
      const write = (op) => {
        if (mode !== 'readwrite') throw new Error('ReadOnlyError: the transaction is read-only');
        return request(() => {
          if (op[1] === 'add' || (op[1] === 'put' && op[2] === undefined)) {
            let key = meta.keyPath ? keyAt(op[3], meta.keyPath) : op[2];
            if (key === undefined && meta.autoIncrement) key = ++meta.next;
            if (!validKey(key)) throw new Error(`DataError: no valid key for ${name}`);
            if (op[1] === 'add' && view(name).some(([k]) => compare(k, key) === 0)) throw new Error('ConstraintError: key exists');
            ops.push([name, 'put', canon(key), op[3]]);
            return key;
          }
          if (op[1] === 'put' && typeof op[2] === 'number' && meta.autoIncrement) meta.next = Math.max(meta.next, op[2]);
          if (op[1] !== 'clear' && !validKey(op[2])) throw new Error(`DataError: no valid key for ${name}`);
          ops.push(op[1] === 'clear' ? op : [op[0], op[1], canon(op[2]), op[3]]);
          return op[2];
        }, [name, op[1]]);
      };
      const inRange = (range) => (key) => range == null || (range.includes ? range.includes(key) : compare(key, range) === 0);
      const store = {
        transaction: t,
        add: (value) => write([name, 'add', undefined, structuredClone(value)]),
        put: (value, key) => write([name, 'put', meta.keyPath ? undefined : key, structuredClone(value)]),
        delete: (key) => write([name, 'delete', key]),
        clear: () => write([name, 'clear']),
        get: (key) => request(() => structuredClone(new Map(view(name)).get(canon(key))), [name, 'get']),
        getAll: (range) => request(() => view(name).filter(([k]) => inRange(range)(k)).map(([, value]) => structuredClone(value))),
        getAllKeys: (range) => request(() => view(name).filter(([k]) => inRange(range)(k)).map(([key]) => key)),
        count: (range) => request(() => view(name).filter(([k]) => inRange(range)(k)).length),
        openCursor: (range) => cursorOver(name, view(name).filter(([k]) => inRange(range)(k)).map(([k, v]) => [k, k, v]), write),
        createIndex(indexName, keyPath) {
          if (!versionchange) throw new Error('InvalidStateError: createIndex outside a version change');
          meta.indexes.set(indexName, keyPath);
        },
        get indexNames() {
          return { contains: (n) => meta.indexes.has(n) };
        },
        index(indexName) {
          const keyPath = meta.indexes.get(indexName);
          if (!keyPath) throw new Error(`NotFoundError: no index ${indexName} on ${name}`);
          /** [indexKey, primaryKey, value], in index order then primary-key order. */
          const rows = (range) =>
            view(name)
              .map(([k, v]) => [keyAt(v, keyPath), k, v])
              .filter(([ik]) => ik !== undefined && validKey(ik) && inRange(range)(ik))
              .sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
          return {
            count: (range) => request(() => rows(range).length, [name, 'index.count']),
            getAll: (range) => request(() => rows(range).map(([, , v]) => structuredClone(v))),
            getAllKeys: (range) => request(() => rows(range).map(([, k]) => k)),
            openCursor: (range) => cursorOver(name, rows(range), write),
          };
        },
      };
      return store;
    };
    return t;
  }

  /** Open the database, upgrading it to `wanted` first if it is older. */
  globalThis.indexedDB = {
    open(_name, wanted = version || 1) {
      const req = { result: null, error: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      later(() => {
        if (openFails.length) {
          req.error = openFails.shift();
          return req.onerror?.();
        }
        req.result = connect();
        if (wanted < version) {
          req.error = new Error(`VersionError: the database is version ${version}, ${wanted} was asked for`);
          return req.onerror?.();
        }
        if (wanted === version) return req.onsuccess?.();
        // Upgrades wait for any readwrite transaction under way.
        writer.then(() => {
          const oldVersion = version;
          const upgrade = transaction([], 'readwrite', { versionchange: true });
          req.transaction = upgrade;
          upgrade.oncomplete = () => {
            version = wanted;
            req.transaction = null;
            req.onsuccess?.();
          };
          upgrade.onabort = () => {
            req.error = upgrade.error;
            req.onerror?.();
          };
          req.onupgradeneeded?.({ oldVersion, newVersion: wanted, target: req });
        });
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

  /**
   * A database as an older release left it: `stores` maps a store name to
   * { autoIncrement, keyPath, rows: [[key, value], ...], indexes: { name: keyPath } }.
   */
  function seed(atVersion, stores) {
    version = atVersion;
    for (const [name, { autoIncrement = false, keyPath = null, rows = [], indexes = {} }] of Object.entries(stores)) {
      data.set(name, new Map(rows.map(([k, v]) => [canon(k), v])));
      const next = autoIncrement ? Math.max(0, ...rows.map(([k]) => (typeof k === 'number' ? k : 0))) : 0;
      schema.set(name, { keyPath, autoIncrement, next, indexes: new Map(Object.entries(indexes)) });
    }
  }

  /**
   * Hold back the next request that test(store, method) picks. `reached`
   * resolves once one is held, and release() lets it run.
   */
  function hold(test) {
    let caught;
    let release;
    const reached = new Promise((resolve) => (caught = resolve));
    const released = new Promise((resolve) => (release = resolve));
    holds.push({ test, caught, released });
    return { reached, release };
  }

  /** Fail the next request that test(store, method) picks with `error`. */
  function fail(test, error = new Error('QuotaExceededError: the disk is full')) {
    fails.push({ test, error });
  }

  /** Fail every request that test(store, method) picks with `error`, counted in `tries`, until stop() is called. */
  function failEvery(test, error = new Error('QuotaExceededError: the disk is full')) {
    const failure = { test, error, tries: 0, stop: () => lasting.delete(failure) };
    lasting.add(failure);
    return failure;
  }

  /** Abort at its commit the next readwrite transaction whose writes test(ops) picks, with `error`. */
  function abort(test, error = Object.assign(new Error('Failed to write blobs (Error)'), { name: 'DataError' })) {
    aborts.push({ test, error });
  }

  /** Close every open connection, as Chrome does on an error of its own. */
  function closeConnections() {
    for (const connection of [...connections]) {
      connection.close();
      later(() => connection.onclose?.());
    }
  }

  /** Fail the next open with `error`. */
  function failOpen(error = Object.assign(new Error('Internal error opening backing store.'), { name: 'UnknownError' })) {
    openFails.push(error);
  }

  return { commits, replay, data, seed, hold, fail, failEvery, abort, closeConnections, failOpen };
}
