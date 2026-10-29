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
 * An IndexedDB that holds `dbs` ({ name: { version, stores: { name: count } } }),
 * whose open of a database succeeds once `ready(name)` resolves, as an open
 * waits behind a page's upgrade. Each connection it hands out is logged:
 * whether it was closed, and the versionchange handler the reader set.
 */
function fakeIdb(dbs, { ready = () => Promise.resolve() } = {}) {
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
          objectStoreNames: Object.keys(info.stores),
          onversionchange: null,
          close() {
            this.closed = true;
          },
          transaction(names) {
            const tx = { oncomplete: null, onabort: null, onerror: null, aborted: false, abort() {
              this.aborted = true;
              setTimeout(() => tx.onabort?.(), 0);
            } };
            tx.objectStore = (store) => ({
              keyPath: 'id',
              autoIncrement: false,
              indexNames: [],
              count() {
                const req = { result: undefined, onsuccess: null };
                setTimeout(() => {
                  req.result = info.stores[store];
                  req.onsuccess?.();
                }, 0);
                return req;
              },
            });
            setTimeout(() => {
              if (!tx.aborted) tx.oncomplete?.();
            }, 5);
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

console.log('page-storage');
console.log(results.join('\n'));
