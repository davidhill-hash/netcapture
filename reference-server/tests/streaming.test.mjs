// A capture of more than 12,000 entries, read through view=index and
// view=search. Both views are streamed: rows are written into the response as
// each chunk is read, as the HAR download writes entries, so neither the
// server's memory nor the response's size grows with a buffer of the whole
// result. Vercel refuses a buffered response over 4.5 MB, which an index
// reaches at about 10,000 rows.
//
//   node reference-server/tests/streaming.test.mjs
//   node reference-server/tests/streaming.test.mjs <base-url>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes. Given the address of a
// running server, it tests that server instead, with the secret in
// NETCAPTURE_SECRET, and deletes the capture it wrote. CI runs it this way
// against the application.
//
// A streamed response has no Content-Length, and its totals (count, scanned,
// hits) follow its rows, since they are known only once every chunk has been
// read. Neither is a requirement of the protocol, whose clients must not
// depend on the order of members, but both show that these servers stream.

import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

import { startReferenceServer, waitUp } from './helpers.mjs';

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

const [given] = process.argv.slice(2);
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
if (!given) {
  server = await startReferenceServer({ secret: SECRET, name: 'netcapture-streaming-' });
  base = server.base;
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
/** A read, with the raw text and the headers. */
const read = async (query) => {
  const res = await fetch(`${base}/api/captures/${ID}?project=${PROJECT}${query}`, { headers: { 'x-netcapture-secret': SECRET } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
};

try {
  await waitUp(base);
  await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'streaming', startedAt: new Date().toISOString() });
  for (let c = 0; c < CHUNKS; c++) {
    const entries = Array.from({ length: PER_CHUNK }, (_, i) => entry(c * PER_CHUNK + i));
    await ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: c + 1, entries, pages: [] });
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

  // --- the download, streamed as it was ---------------------------------------
  const har = await read('');
  check('the HAR download holds every entry, in order, with its body', () => {
    const log = JSON.parse(har.text).log;
    assert.equal(log.entries.length, TOTAL);
    assert.equal(log.entries[4321].response.content.text, entry(4321).response.content.text);
    assert.equal(log.entries[TOTAL - 1].request.url, entry(TOTAL - 1).request.url);
    assert.equal(har.headers.get('content-length'), null);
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

console.log(`streaming (${given ? base : 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
