// A capture with a chunk file that cannot be read, read through every view;
// and, on a server with the events feature, one with an events file that
// cannot be read.
//
//   node reference-server/tests/read-failure.test.mjs
//   node reference-server/tests/read-failure.test.mjs <base-url> <data-dir>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes. Given the address of a
// running server and the directory it stores captures in (NETCAPTURE_DIR for
// the application), it tests that server instead, with the secret in
// NETCAPTURE_SECRET, and deletes the capture it wrote. CI runs it against the
// application.
//
// The index, search and download are streamed, so their status line is sent
// before the chunks are read. A chunk that cannot be read must then break the
// response off (docs/protocol.md, Streaming). Passed over as if it were
// empty, it would end a response that only looks complete: the index would
// have a lower count, and every later row an n that names another entry. The
// same holds of view=events and its events files, and of the download's
// _events.
// lib/tests/captures-route.test.mjs tests the same of the application over
// Vercel Blob, with reads that fail as the service fails them.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { makeUnreadable, startReferenceServer, waitUp } from './helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the requests, then check. A promise
    // here would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the requests before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const [given, givenDir] = process.argv.slice(2);
if (given && !givenDir) {
  console.error('usage: node reference-server/tests/read-failure.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const ID = '20261015T000000Z-read-failure';

/** Two events a chunk; chunk 2's are events 2 and 3 of the capture. */
const event = (seq, i) => ({ id: `q7m2xa.${seq}.${i}`, kind: 'click', t: Date.UTC(2026, 9, 15, 12, seq, i), detail: { i } });

/** Two entries a chunk; chunk 2's are entries 2 and 3 of the capture. */
const entry = (seq, i) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 15, 12, seq, i)).toISOString(),
  request: { method: 'GET', url: `https://shop.example.com/${seq}/${i}`, headers: [] },
  response: { status: 200, headers: [], content: { size: 2, mimeType: 'application/json', text: '{}' } },
});

let server = null;
let base = given?.replace(/\/+$/, '');
let dir = givenDir;
if (!given) {
  server = await startReferenceServer({ secret: SECRET, name: 'netcapture-read-failure-' });
  base = server.base;
  dir = server.dir;
}
const stored = (what, seq) => join(dir, 'captures', PROJECT, ID, what, `${String(seq).padStart(6, '0')}.json`);

const ingest = async (payload) => {
  const res = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
    body: gzipSync(JSON.stringify(payload)),
  });
  if (!res.ok) throw new Error(`${payload.op} ${payload.seq ?? ''}: ${res.status} ${await res.text()}`);
};
/**
 * A read, its body taken to the end: { status, text }, or { status, broken }
 * when the server broke the body off.
 */
const read = async (query) => {
  const res = await fetch(`${base}/api/captures/${ID}?project=${PROJECT}${query}`, { headers: { 'x-netcapture-secret': SECRET } });
  try {
    return { status: res.status, text: await res.text() };
  } catch (err) {
    return { status: res.status, broken: String(err.cause?.message || err.message || err) };
  }
};
const isError = (res) => res.status >= 500 && typeof JSON.parse(res.text ?? 'null')?.error === 'string';

const STREAMED = [
  ['view=index', '&view=index'],
  ['view=search', '&view=search&q=shop.example.com'],
  ['the download', ''],
];

try {
  await waitUp(base);
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  const withEvents = Boolean(caps.features?.includes('events'));
  await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'read failure', startedAt: new Date().toISOString() });
  for (const seq of [1, 2, 3]) {
    const pages = [{ id: `page_${seq}`, startedDateTime: '2026-10-15T12:00:00.000Z', title: 'https://shop.example.com/', pageTimings: {} }];
    const events = withEvents ? { events: [event(seq, 0), event(seq, 1)] } : {};
    await ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq, entries: [entry(seq, 0), entry(seq, 1)], pages, ...events });
  }
  await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 6, chunks: 3 });

  const whole = JSON.parse((await read('&view=index')).text);
  check('with every chunk readable, the index has all six entries', () => assert.equal(whole.count, 6));

  // --- chunk 2 cannot be read ---------------------------------------------------
  let restore = await makeUnreadable(stored('chunks', 2));
  try {
    for (const [what, query] of STREAMED) {
      const res = await read(query);
      check(`${what}: a chunk that cannot be read breaks the response off, after its 200`, () => {
        assert.equal(res.status, 200);
        assert.ok(res.broken, `the response ended as if complete: ${res.text?.slice(-120)}`);
      });
    }
    const later = await read('&view=entry&n=4');
    const earlier = await read('&view=entry&n=1');
    check('view=entry past that chunk is a 5xx with an error, not the entry after it', () => assert.ok(isError(later), `${later.status} ${later.text}`));
    check('view=entry before it reads as usual', () => {
      assert.equal(earlier.status, 200, earlier.text);
      assert.equal(JSON.parse(earlier.text).entry.request.url, entry(1, 1).request.url);
    });
    const chunk = await read('&view=chunk&seq=2');
    const other = await read('&view=chunk&seq=3');
    check('view=chunk of that seq is a 5xx with an error, and of another seq a 200', () => {
      assert.ok(isError(chunk), `${chunk.status} ${chunk.text}`);
      assert.equal(other.status, 200, other.text);
    });
  } finally {
    await restore();
  }

  // --- pages 2 cannot be read -----------------------------------------------------
  restore = await makeUnreadable(stored('pages', 2));
  try {
    const har = await read('');
    check('a pages file that cannot be read makes the download a 5xx with an error, before anything is sent', () =>
      assert.ok(isError(har), `${har.status} ${har.text ?? har.broken}`));
  } finally {
    await restore();
  }

  // --- events 2 cannot be read ------------------------------------------------------
  if (withEvents) {
    restore = await makeUnreadable(stored('events', 2));
    try {
      for (const [what, query] of [['view=events', '&view=events'], ['the download', '']]) {
        const res = await read(query);
        check(`${what}: an events file that cannot be read breaks the response off, after its 200`, () => {
          assert.equal(res.status, 200);
          assert.ok(res.broken, `the response ended as if complete: ${res.text?.slice(-120)}`);
        });
      }
      const later = await read('&view=event&n=4');
      const earlier = await read('&view=event&n=1');
      check('view=event past that file is a 5xx with an error, not the event after it', () => assert.ok(isError(later), `${later.status} ${later.text}`));
      check('view=event before it reads as usual', () => {
        assert.equal(earlier.status, 200, earlier.text);
        assert.deepEqual(JSON.parse(earlier.text).event, event(1, 1));
      });
      const chunk = await read('&view=chunk&seq=2');
      check('view=chunk of that seq is a 5xx with an error', () => assert.ok(isError(chunk), `${chunk.status} ${chunk.text}`));
    } finally {
      await restore();
    }
  } else {
    results.push('  skip an events file that cannot be read: the server does not list the events feature');
  }

  const again = JSON.parse((await read('')).text);
  check('once the files can be read again, so can the capture', () => {
    assert.equal(again.log.entries.length, 6);
    if (withEvents) assert.equal(again.log._events.length, 6);
  });
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  if (given) {
    await fetch(`${base}/api/captures?id=${ID}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
  }
  await server?.stop();
}

console.log(`read failure (${given ? base : 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
