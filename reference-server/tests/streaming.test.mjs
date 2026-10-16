// A capture of more than 12,000 entries, read through view=index and
// view=search, and, on a server with the events feature, of as many events,
// read through view=events. The views are streamed: rows are written into the
// response as each chunk or events file is read, as the HAR download writes
// entries, so neither the server's memory nor the response's size grows with
// a buffer of the whole result. Vercel refuses a buffered response over
// 4.5 MB, which an index reaches at about 10,000 rows.
//
//   node reference-server/tests/streaming.test.mjs
//   node reference-server/tests/streaming.test.mjs <base-url> [<data-dir>]
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes. Given the address of a
// running server, it tests that server instead, with the secret in
// NETCAPTURE_SECRET, and deletes the captures it wrote. CI runs it this way
// against the application.
//
// A server streams a response only as fast as its client takes it: a client
// that reads slowly must not have the server read the rest of the capture
// ahead of it, and hold it. That is checked with the directory the server
// stores captures in (NETCAPTURE_DIR for the application), when it is known:
// a client takes the start of a large download and pauses, and the capture's
// last chunk file is then made unreadable. A server that waits for its client
// reads that chunk only once the client goes on, and breaks the download off;
// one that read ahead has read it already, and ends the download as if
// nothing had happened.
//
// A streamed response has no Content-Length, and its totals (count, scanned,
// hits) follow its rows, since they are known only once every chunk has been
// read. Neither is a requirement of the protocol, whose clients must not
// depend on the order of members, but both show that these servers stream.

import assert from 'node:assert/strict';
import { get } from 'node:http';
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
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const ID = '20261015T000000Z-streaming';
const CHUNKS = 40;
const PER_CHUNK = 310;
const TOTAL = CHUNKS * PER_CHUNK;
/** In every response body, so that a body in a row shows. */
const BODY_MARKER = 'zzzz-body-marker';
/**
 * Downloaded by a client that pauses: 48 chunks of 1 MB, several times what
 * the socket buffers between the server and the client hold.
 */
const SLOW_ID = '20261015T000001Z-streaming-slow';
const SLOW_CHUNKS = 48;
const SLOW_CHUNK_BYTES = 1_000_000;

/** Events go with the entries, one for each, when the server has the feature. */
const event = (n) => ({ id: `q7m2xa.${n}`, kind: 'click', t: Date.UTC(2026, 9, 15, 12, 0, 0) + n, tab: 1, detail: { target: { name: `${BODY_MARKER}-${n}` } } });

const entry = (n) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 15, 12, 0, 0) + n).toISOString(),
  time: n % 50,
  request: {
    method: n % 7 ? 'GET' : 'POST',
    // Every 1,000th entry has a needle in its URL, for the search.
    url: `https://shop.example.com/api/items/${n}${n % 1000 ? '' : `/needle-${n}`}`,
    headers: [],
    ...(n % 7 ? {} : { postData: { mimeType: 'application/json', text: `{"n":${n}}` } }),
  },
  response: {
    status: 200,
    headers: [],
    content: { size: 40, mimeType: 'application/json', text: `{"n":${n},"m":"${BODY_MARKER}${n === 4321 ? '-only-here' : ''}"}` },
  },
  _resourceType: 'Fetch',
  _tabId: 1,
});

let server = null;
let base = given?.replace(/\/+$/, '');
let dir = givenDir ?? null;
if (!given) {
  server = await startReferenceServer({ secret: SECRET, name: 'netcapture-streaming-' });
  base = server.base;
  dir = server.dir;
}

const ingest = async (payload) => {
  const res = await fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
    body: gzipSync(JSON.stringify(payload)),
  });
  if (!res.ok) throw new Error(`${payload.op} ${payload.seq ?? ''}: ${res.status} ${await res.text()}`);
  return res.json();
};
/**
 * A read by a client that takes the first bytes of the response, then
 * nothing for `pauseMs`, runs `meanwhile`, and takes the rest. Resolves to {
 * status, text } or, when the server broke the response off, { status, broken }.
 */
const readSlowly = (path, pauseMs, meanwhile) =>
  new Promise((resolve, reject) => {
    const req = get(`${base}${path}`, { headers: { 'x-netcapture-secret': SECRET } }, (res) => {
      const pieces = [];
      let paused = false;
      res.on('data', (piece) => {
        pieces.push(piece);
        if (paused) return;
        paused = true;
        // Paused, the response stops reading its socket, and the server's
        // writes back up once the socket buffers are full.
        res.pause();
        setTimeout(() => meanwhile().then(() => res.resume(), reject), pauseMs);
      });
      res.on('error', () => {});
      res.on('close', () =>
        resolve(res.complete ? { status: res.statusCode, text: Buffer.concat(pieces).toString('utf8') } : { status: res.statusCode, broken: true }),
      );
    });
    req.on('error', reject);
  });

/** A read, with the raw text and the headers. */
const read = async (query) => {
  const res = await fetch(`${base}/api/captures/${ID}?project=${PROJECT}${query}`, { headers: { 'x-netcapture-secret': SECRET } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
};

try {
  await waitUp(base);
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  const withEvents = Boolean(caps.features?.includes('events'));
  await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'streaming', startedAt: new Date().toISOString() });
  for (let c = 0; c < CHUNKS; c++) {
    const entries = Array.from({ length: PER_CHUNK }, (_, i) => entry(c * PER_CHUNK + i));
    const events = withEvents ? { events: Array.from({ length: PER_CHUNK }, (_, i) => event(c * PER_CHUNK + i)) } : {};
    await ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: c + 1, entries, pages: [], ...events });
  }
  await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: TOTAL, chunks: CHUNKS });

  // --- view=index ------------------------------------------------------------
  const index = await read('&view=index');
  const parsed = JSON.parse(index.text);
  check(`the index of ${TOTAL} entries is one row per entry, in order`, () => {
    assert.equal(index.status, 200);
    assert.equal(parsed.count, TOTAL);
    assert.equal(parsed.entries.length, TOTAL);
    assert.equal(parsed.capture.id, ID);
    for (let n = 0; n < TOTAL; n++) {
      const row = parsed.entries[n];
      if (row.n !== n || row.url !== entry(n).request.url) assert.fail(`row ${n}: ${JSON.stringify(row)}`);
    }
  });
  check('the index rows carry no bodies', () => assert.ok(!index.text.includes(BODY_MARKER)));
  check('the index is streamed: no Content-Length, and the count after the rows', () => {
    assert.equal(index.headers.get('content-length'), null);
    assert.equal(index.headers.get('x-netcapture-protocol'), '1');
    assert.match(index.headers.get('content-type') ?? '', /application\/json/);
    assert.ok(index.text.indexOf('"count"') > index.text.lastIndexOf(']'), index.text.slice(-80));
  });

  // --- view=search -----------------------------------------------------------
  const byUrl = await read('&view=search&q=NEEDLE&in=url&limit=500');
  const urlHits = JSON.parse(byUrl.text);
  const needles = Array.from({ length: Math.ceil(TOTAL / 1000) }, (_, i) => i * 1000);
  check('a search across every chunk finds each match, in order, and scans every entry', () => {
    assert.equal(byUrl.status, 200);
    assert.equal(urlHits.capture, ID);
    assert.equal(urlHits.q, 'NEEDLE');
    assert.equal(urlHits.in, 'url');
    assert.equal(urlHits.scanned, TOTAL);
    assert.equal(urlHits.hits, needles.length);
    assert.deepEqual(urlHits.entries.map((row) => row.n), needles);
  });
  const limited = JSON.parse((await read('&view=search&q=needle&in=url&limit=3')).text);
  check('a search stops adding rows at its limit and still scans every entry', () => {
    assert.deepEqual(limited.entries.map((row) => row.n), needles.slice(0, 3));
    assert.equal(limited.hits, 3);
    assert.equal(limited.scanned, TOTAL);
  });
  const byBody = JSON.parse((await read(`&view=search&q=${BODY_MARKER}-only-here&in=body`)).text);
  check('a search in bodies finds the one body that matches', () => {
    assert.deepEqual(byBody.entries.map((row) => row.n), [4321]);
    assert.equal(byBody.scanned, TOTAL);
  });
  check('the search is streamed: no Content-Length, and the totals after the rows', () => {
    assert.equal(byUrl.headers.get('content-length'), null);
    assert.equal(byUrl.headers.get('x-netcapture-protocol'), '1');
    assert.match(byUrl.headers.get('content-type') ?? '', /application\/json/);
    const rows = byUrl.text.lastIndexOf(']');
    assert.ok(byUrl.text.indexOf('"scanned"') > rows && byUrl.text.indexOf('"hits"') > rows, byUrl.text.slice(-80));
  });

  // --- view=events ------------------------------------------------------------
  if (withEvents) {
    const events = await read('&view=events');
    const rows = JSON.parse(events.text);
    check(`view=events of ${TOTAL} events is one row per event, in order, each with its seq`, () => {
      assert.equal(events.status, 200);
      assert.equal(rows.count, TOTAL);
      assert.equal(rows.events.length, TOTAL);
      for (let n = 0; n < TOTAL; n++) {
        const row = rows.events[n];
        if (row.n !== n || row.seq !== Math.floor(n / PER_CHUNK) + 1 || row.id !== event(n).id) assert.fail(`row ${n}: ${JSON.stringify(row)}`);
      }
    });
    check('the rows carry no detail', () => assert.ok(!events.text.includes(BODY_MARKER)));
    check('view=events is streamed: no Content-Length, and the count after the rows', () => {
      assert.equal(events.headers.get('content-length'), null);
      assert.equal(events.headers.get('x-netcapture-protocol'), '1');
      assert.ok(events.text.indexOf('"count"') > events.text.lastIndexOf(']'), events.text.slice(-80));
    });
    const tail = JSON.parse((await read(`&view=events&after=${TOTAL - 3}`)).text);
    check('after reads every events file and lists only the rows after it', () => {
      assert.deepEqual(tail.events.map((row) => row.n), [TOTAL - 2, TOTAL - 1]);
      assert.equal(tail.count, TOTAL);
    });
  } else {
    results.push('  skip view=events: the server does not list the events feature');
  }

  // --- the download, streamed as it was ---------------------------------------
  const har = await read('');
  check(`the HAR download holds every entry, in order, with its body${withEvents ? ', and every event' : ''}`, () => {
    const log = JSON.parse(har.text).log;
    assert.equal(log.entries.length, TOTAL);
    assert.equal(log.entries[4321].response.content.text, entry(4321).response.content.text);
    assert.equal(log.entries[TOTAL - 1].request.url, entry(TOTAL - 1).request.url);
    assert.equal(har.headers.get('content-length'), null);
    if (withEvents) {
      assert.equal(log._events.length, TOTAL);
      assert.deepEqual(log._events[TOTAL - 1], event(TOTAL - 1));
    }
  });

  // --- a client that reads slowly ---------------------------------------------
  if (dir) {
    await ingest({ op: 'start', captureId: SLOW_ID, project: PROJECT, label: 'streaming, slowly', startedAt: new Date().toISOString() });
    for (let seq = 1; seq <= SLOW_CHUNKS; seq++) {
      const body = String(seq % 10).repeat(SLOW_CHUNK_BYTES);
      await ingest({ op: 'chunk', captureId: SLOW_ID, project: PROJECT, seq, entries: [{ ...entry(seq), response: { status: 200, content: { size: body.length, text: body } } }], pages: [] });
    }
    const last = join(dir, 'captures', PROJECT, SLOW_ID, 'chunks', `${String(SLOW_CHUNKS).padStart(6, '0')}.json`);
    let restore = null;
    const slow = await readSlowly(`/api/captures/${SLOW_ID}?project=${PROJECT}`, 1000, async () => {
      restore = await makeUnreadable(last);
    });
    await restore?.();
    check('a client that pauses holds the server back: the last chunk is read only once the client goes on', () => {
      assert.equal(slow.status, 200);
      assert.ok(slow.broken, 'the download ended as if complete: the server had read the last chunk before the client went on');
    });
    const whole = await (await fetch(`${base}/api/captures/${SLOW_ID}?project=${PROJECT}`, { headers: { 'x-netcapture-secret': SECRET } })).text();
    check(`the same download, read straight through, holds all ${SLOW_CHUNKS} chunks`, () =>
      assert.equal(JSON.parse(whole).log.entries.length, SLOW_CHUNKS));
  } else {
    results.push('  skip a client that pauses holds the server back: the data directory was not given');
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  if (given) {
    for (const id of [ID, SLOW_ID]) {
      await fetch(`${base}/api/captures?id=${id}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
    }
  }
  await server?.stop();
}

console.log(`streaming (${given ? base : 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
