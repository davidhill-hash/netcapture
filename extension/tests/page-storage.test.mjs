// What the page agent reads of a frame's storage (page/storage.js), with
// stand-ins for the Storage API and IndexedDB, whose timing the tests
// choose: a classic script that defines globalThis.netcaptureStorage, which
// reads globalThis.indexedDB, localStorage and sessionStorage when it is
// called, so it runs in Node. What it costs, and how it reads a real
// browser's storage, is the background-stream browser test's.
//
//   node extension/tests/page-storage.test.mjs

import assert from 'node:assert/strict';

import '../page/storage.js';

const S = globalThis.netcaptureStorage;

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await what they check first');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * An IndexedDB that holds `dbs` ({ name: { version, stores: { name: records } } }),
 * whose open of a database succeeds once `ready(name)` resolves, as an open
 * waits behind a page's upgrade. Each connection it hands out is logged:
 * whether it was closed, the versionchange handler the reader set, and each
 * transaction, with the stores it holds, the records its requests walked
 * (a cursor's steps and a count's records), and whether it was aborted. A
 * transaction ends once a tick passes with no request of its outstanding.
 */
function fakeIdb(dbs, { ready = () => Promise.resolve(), stalled = new Set() } = {}) {
  const connections = [];
  const idb = {
    connections,
    databases: async () => Object.entries(dbs).map(([name, db]) => ({ name, version: db.version })),
    open(name) {
      const request = { result: null, transaction: null };
      ready(name).then(() => {
        const info = dbs[name];
        const connection = {
          name,
          version: info.version,
          closed: false,
          transactions: [],
          objectStoreNames: Object.keys(info.stores),
          onversionchange: null,
          close() {
            this.closed = true;
          },
          transaction(names) {
            const tx = { stores: [names].flat(), walked: 0, requests: 0, aborted: false, done: false, oncomplete: null, onabort: null, onerror: null };
            connection.transactions.push(tx);
            let pending = 0;
            const settle = () =>
              setTimeout(() => {
                if (tx.done || pending) return;
                tx.done = true;
                if (!tx.aborted) tx.oncomplete?.();
              }, 1);
            const ask = (fn) => {
              const req = { result: undefined, onsuccess: null };
              pending += 1;
              tx.requests += 1;
              // A store the page holds with a readwrite transaction of its own: nothing is answered.
              if (tx.stores.some((st) => stalled.has(st))) return req;
              setTimeout(() => {
                pending -= 1;
                if (tx.aborted || tx.done) return;
                req.result = fn();
                req.onsuccess?.();
                settle();
              }, 1);
              return req;
            };
            tx.abort = () => {
              if (tx.done) throw new Error('InvalidStateError');
              tx.aborted = true;
              tx.done = true;
              setTimeout(() => tx.onabort?.(), 0);
            };
            tx.objectStore = (store) => {
              if (!tx.stores.includes(store)) throw new Error('NotFoundError');
              const records = info.stores[store];
              return {
                keyPath: 'id',
                autoIncrement: false,
                indexNames: [],
                count: () =>
                  ask(() => {
                    tx.walked += records;
                    return records;
                  }),
                openKeyCursor() {
                  let at = 0;
                  let req;
                  const cursor = {
                    advance(n) {
                      tx.walked += Math.max(0, Math.min(n, records - 1 - at));
                      at += n;
                      pending += 1;
                      setTimeout(() => {
                        pending -= 1;
                        if (tx.aborted) return;
                        req.result = at < records ? cursor : null;
                        req.onsuccess?.();
                        settle();
                      }, 1);
                    },
                  };
                  req = ask(() => (records > 0 ? cursor : null));
                  return req;
                },
              };
            };
            settle();
            return tx;
          },
        };
        connections.push(connection);
        request.result = connection;
        request.onsuccess?.();
      });
      return request;
    },
  };
  return idb;
}

{
  // The page upgrades `slow`, which takes longer than the reader waits: its
  // open waits behind the upgrade, the read gives up on it, and the open
  // succeeds once the upgrade is done.
  let upgraded;
  const held = new Promise((resolve) => (upgraded = resolve));
  const idb = fakeIdb({ slow: { version: 2, stores: { s: 3 } } }, { ready: () => held });
  globalThis.indexedDB = idb;
  const read = await S.schema();
  upgraded();
  await sleep(20);
  const late = idb.connections[0];
  // The page then asks for a newer version again, or to delete it.
  late?.onversionchange?.();
  check('a database whose open is not answered in time is read as a timeout', () => assert.deepEqual(read, { databases: [{ name: 'slow', error: 'timeout' }], total: 1 }));
  check('and the connection its open hands over too late is closed at once, so that it never holds up the page', () => {
    assert.equal(idb.connections.length, 1);
    assert.equal(late.closed, true);
  });
  delete globalThis.indexedDB;
}

{
  // Read in time, then the page asks for a newer version while it is read.
  const idb = fakeIdb({ blog: { version: 1, stores: { posts: 2 } } });
  globalThis.indexedDB = idb;
  const pending = S.schema();
  await sleep(1);
  idb.connections[0]?.onversionchange?.();
  const read = await pending;
  check('a database the page asks a newer version of while it is read is closed then, and read as so', () => {
    assert.equal(idb.connections[0].closed, true);
    assert.deepEqual(read.databases, [{ name: 'blog', error: 'versionchange' }]);
  });
  // And once read, a versionchange that comes later finds it closed already.
  const again = fakeIdb({ blog: { version: 1, stores: { posts: 2 } } });
  globalThis.indexedDB = again;
  const done = await S.schema();
  check('a database read in full is closed once read', () => {
    assert.equal(again.connections[0].closed, true);
    assert.deepEqual(done.databases, [{ name: 'blog', version: 1, stores: [{ name: 'posts', keyPath: 'id', autoIncrement: false, indexes: [], count: 2 }] }]);
  });
  delete globalThis.indexedDB;
}

{
  // A store of a million records, one of three, and an empty one: Chrome
  // counts by walking every record, which holds the page's writes to the
  // store until it ends.
  const idb = fakeIdb({ mail: { version: 4, stores: { messages: 1_000_000, folders: 3, outbox: 0 } } });
  globalThis.indexedDB = idb;
  const holds = [];
  const read = await S.schema({ held: (ms) => holds.push(ms) });
  const [connection] = idb.connections;
  const [meta, ...counts] = connection.transactions;
  check(`a store holding more than ${S.LIMITS.countKeys} records is said to, and the others are counted`, () => {
    assert.deepEqual(
      read.databases[0].stores.map((st) => [st.name, st.count, st.countOver]),
      [
        ['messages', undefined, S.LIMITS.countKeys],
        ['folders', 3, undefined],
        ['outbox', 0, undefined],
      ],
    );
  });
  check('the stores are read from a transaction that makes no request, and each is counted in a transaction of its own', () => {
    assert.deepEqual([meta.stores, meta.requests], [['messages', 'folders', 'outbox'], 0]);
    assert.deepEqual(counts.map((tx) => tx.stores), [['messages'], ['folders'], ['outbox']]);
  });
  check(`a count walks at most twice ${S.LIMITS.countKeys} records, whatever the store holds`, () => {
    assert.ok(counts.every((tx) => tx.walked <= 2 * S.LIMITS.countKeys), JSON.stringify(counts.map((tx) => tx.walked)));
    assert.equal(holds.length, 3);
  });
  delete globalThis.indexedDB;
}

{
  // The page asks for a newer version while a store is being counted.
  const idb = fakeIdb({ blog: { version: 1, stores: { posts: 50_000, drafts: 2 } } });
  globalThis.indexedDB = idb;
  const pending = S.schema();
  for (let i = 0; i < 100 && !idb.connections[0]?.transactions.some((tx) => tx.requests && !tx.done); i++) await sleep(1);
  const [connection] = idb.connections;
  const counting = connection.transactions.find((tx) => tx.requests && !tx.done);
  connection.onversionchange?.();
  const read = await pending;
  check('a count under way when the page asks for a newer version is aborted, and the database closed', () => {
    assert.ok(counting, 'a count was under way');
    assert.equal(counting.aborted, true);
    assert.equal(connection.closed, true);
    assert.deepEqual(read.databases, [{ name: 'blog', error: 'versionchange' }]);
  });
  delete globalThis.indexedDB;
}

{
  // The page holds a store with a long readwrite transaction of its own:
  // the agent's count of it waits behind it.
  const idb = fakeIdb({ app: { version: 1, stores: { queue: 5, users: 2 } } }, { stalled: new Set(['queue']) });
  globalThis.indexedDB = idb;
  // Were the count not given up, this would never settle.
  const read = await S.schema();
  const [connection] = idb.connections;
  check('a count that waits behind the page is given up once its time is out, the stores after it uncounted, and the schema read all the same', () => {
    assert.deepEqual(read.databases[0].stores.map((st) => [st.name, st.count]), [['queue', undefined], ['users', undefined]]);
    assert.equal(connection.transactions.find((tx) => tx.stores[0] === 'queue' && tx.stores.length === 1)?.aborted, true);
    assert.equal(connection.closed, true);
  });
  delete globalThis.indexedDB;
}

{
  // A read under way at Stop, which listed the databases before the page
  // created another: what Stop reads must have that one.
  // The first read's open of `slow` waits, as behind a page's upgrade, until
  // released; the read at Stop opens it at once.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let opens = 0;
  const dbs = { slow: { version: 1, stores: { s: 1 } } };
  const idb = fakeIdb(dbs, { ready: (name) => (name === 'slow' && ++opens === 1 ? held : Promise.resolve()) });
  globalThis.indexedDB = idb;
  const posted = [];
  const reads = S.schemaReads((report) => posted.push(report.databases.map((db) => db.name)));
  reads.read();
  await sleep(5);
  dbs.late = { version: 1, stores: { l: 0 } };
  let done = false;
  await reads.fresh().then(() => (done = true));
  const atStop = posted.slice();
  release();
  await sleep(50);
  check('the read at Stop has the last change, even with a read under way that listed the databases before it', () => {
    assert.ok(done);
    assert.ok(atStop.some((names) => names.includes('late')), JSON.stringify(atStop));
  });
  check('and the read under way, done after it, is not handed over after it', () => {
    assert.deepEqual(posted, [['slow', 'late']]);
  });
  delete globalThis.indexedDB;
}

console.log('page-storage');
console.log(results.join('\n'));
