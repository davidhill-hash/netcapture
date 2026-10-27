// The chunk views: view=chunks lists a capture's chunks with the stored sizes
// of their entries and pages, from one listing, and view=chunk returns one
// chunk's entries and pages as stored, by its seq. A reader such as the CLI's
// report cache uses them to fetch only the chunks it has not seen, instead of
// the whole HAR.
//
//   node reference-server/tests/chunk-views.test.mjs
//   node reference-server/tests/chunk-views.test.mjs <base-url> [<data-dir>]
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes. Given the address of a
// running server, it tests that server instead, with the secret in
// NETCAPTURE_SECRET, and deletes the captures it wrote; given also the
// directory it stores captures in (NETCAPTURE_DIR for the application), it
// checks the listed sizes against the files, and stores a chunk's text itself
// to check that view=chunk returns it as stored. CI runs it against the
// application.
//
// The conformance suite checks what every server must do (cli/verify.mjs,
// "chunk views"). This test adds what these two servers do besides: the
// stored sizes of each chunk's entries and pages, chunks without pages and
// without entries, text the stored form must keep as it is, and the seqs they
// refuse.

import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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

const [given, givenDir] = process.argv.slice(2);
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const OTHER = 'blog';
const ID = '20261015T000000Z-chunk-views';
/** Started, and never sent a chunk. */
const EMPTY_ID = '20261015T000001Z-chunk-views-empty';

const entry = (n, extra = {}) => ({
  pageref: `page_${n < 3 ? 1 : 2}`,
  startedDateTime: new Date(Date.UTC(2026, 9, 15, 12, 0, n)).toISOString(),
  time: n,
  request: { method: 'GET', url: `https://shop.example.com/api/items/${n}`, headers: [{ name: 'cookie', value: 'session=abc' }] },
  response: { status: 200, headers: [], content: { size: 9, mimeType: 'application/json', text: `{"n":${n}}` } },
  _resourceType: 'Fetch',
  _tabId: 7,
  ...extra,
});
const page = (id, onLoad) => ({ id, startedDateTime: '2026-10-15T12:00:00.000Z', title: 'https://shop.example.com/', pageTimings: { onLoad }, _tabId: 7, _startTs: 1 });

/**
 * What is sent, by seq. Seq 12 is sent before seq 2, so that an order taken
 * from anything but the seq shows; it holds characters that have to come back
 * as the same values. Seq 3 holds no entries.
 */
const SENT = [
  [1, [entry(0), entry(1)], [page('page_1', 900)]],
  [12, [entry(4, { _note: 'line separator, été, \u{1F600}, "quoted", back\\slash, </script>' })], [page('page_2', 1500)]],
  [2, [entry(2)], []],
  [3, [], []],
];
const SEQS = [1, 2, 3, 12];
const bySeq = new Map(SENT.map(([seq, entries, pages]) => [seq, { entries, pages }]));

/**
 * A chunk's entries and pages as no server writes them, stored by this test
 * in the data directory: valid JSON, with spaces, a line break and escapes
 * that JSON.stringify does not write. A server that splices them into
 * view=chunk as stored returns these bytes; one that parsed and re-serialised
 * them, as JSON.stringify(JSON.parse(text)), returns the same values in other
 * bytes. What a server stores itself would not show the difference: both
 * servers store a chunk with JSON.stringify, whose output it reproduces.
 */
const STORED_ID = '20261015T000002Z-chunk-views-stored';
const STORED_ENTRIES = '[ {"request" : {"url" : "https:\\/\\/shop.example.com\\/caf\\u00e9"}} ,\n  {"n" : 1.50} ]';
const STORED_PAGES = '[ {"id" : "page_1", "title" : "caf\\u00e9 \\"quoted\\""} ]';

let server = null;
let base = given?.replace(/\/+$/, '');
let dir = givenDir ?? null;
if (!given) {
  server = await startReferenceServer({ secret: SECRET, name: 'netcapture-chunk-views-' });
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
const read = async (path) => {
  const res = await fetch(`${base}${path}`, { headers: { 'x-netcapture-secret': SECRET } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* checked by the caller */
  }
  return { status: res.status, headers: res.headers, text, body };
};
const capturePath = (id, project, query) => `/api/captures/${id}?project=${project}${query}`;

try {
  await waitUp(base);
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  check('the handshake advertises the views chunks and chunk', () => {
    assert.ok(caps.views.includes('chunks'), JSON.stringify(caps.views));
    assert.ok(caps.views.includes('chunk'), JSON.stringify(caps.views));
  });

  await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'chunk views', startedAt: new Date().toISOString() });
  for (const [seq, entries, pages] of SENT) await ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq, entries, pages });
  await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 5, chunks: 4 });
  await ingest({ op: 'start', captureId: EMPTY_ID, project: PROJECT, label: 'no chunks' });

  // --- view=chunks -----------------------------------------------------------
  const list = await read(capturePath(ID, PROJECT, '&view=chunks'));
  check('view=chunks lists every seq once, in seq order, with no events', () => {
    assert.equal(list.status, 200, list.text);
    assert.equal(list.body.capture, ID);
    assert.deepEqual(list.body.chunks.map((c) => c.seq), SEQS);
    assert.deepEqual(list.body.chunks.map((c) => c.events), SEQS.map(() => 0));
    assert.ok(list.body.chunks.every((c) => Number.isInteger(c.bytes) && c.bytes > 0), JSON.stringify(list.body.chunks));
  });
  check('a seq has a pages size when it was sent pages, and 0 when it was not', () =>
    assert.deepEqual(
      list.body.chunks.map((c) => Number.isInteger(c.pages) && (c.pages > 0) === (bySeq.get(c.seq).pages.length > 0)),
      SEQS.map(() => true),
      JSON.stringify(list.body.chunks),
    ));
  /** The size of a stored file, 0 when there is none. */
  const sizeOf = async (what, seq) =>
    (await stat(join(dir, 'captures', PROJECT, ID, what, `${String(seq).padStart(6, '0')}.json`)).catch(() => ({ size: 0 }))).size;
  if (dir) {
    const sizes = await Promise.all(SEQS.map(async (seq) => [await sizeOf('chunks', seq), await sizeOf('pages', seq)]));
    check('each listed size is the stored chunk file\'s, and its pages file\'s', () =>
      assert.deepEqual(list.body.chunks.map((c) => [c.bytes, c.pages]), sizes));
  }
  check('view=chunks is JSON, with the protocol header, not cached', () => {
    assert.equal(list.headers.get('x-netcapture-protocol'), '1');
    assert.match(list.headers.get('content-type') ?? '', /application\/json/);
    assert.equal(list.headers.get('cache-control'), 'no-store');
  });
  const empty = await read(capturePath(EMPTY_ID, PROJECT, '&view=chunks'));
  check('a capture without chunks lists none', () => {
    assert.equal(empty.status, 200, empty.text);
    assert.deepEqual(empty.body, { capture: EMPTY_ID, chunks: [] });
  });

  // --- view=chunk ------------------------------------------------------------
  const chunks = new Map();
  for (const seq of SEQS) chunks.set(seq, await read(capturePath(ID, PROJECT, `&view=chunk&seq=${seq}`)));
  check('view=chunk returns each chunk\'s entries and pages as they were sent', () => {
    for (const seq of SEQS) {
      const { status, body, text } = chunks.get(seq);
      assert.equal(status, 200, `seq ${seq}: ${text}`);
      assert.equal(body.capture, ID);
      assert.equal(body.seq, seq);
      assert.deepEqual(body.entries, bySeq.get(seq).entries, `seq ${seq}`);
      assert.deepEqual(body.pages, bySeq.get(seq).pages, `seq ${seq}`);
    }
  });
  check('a chunk without pages has an empty pages array, and one without entries an empty entries array', () => {
    assert.deepEqual(chunks.get(2).body.pages, []);
    assert.deepEqual(chunks.get(3).body.entries, []);
  });
  // This test sends no events: a server with the events feature returns an
  // empty list for each chunk, and one without it no member at all
  // (events.test.mjs tests chunks with events).
  check(`a chunk carries ${caps.features?.includes('events') ? 'an empty events list' : 'no events member'}, as the handshake lists the events feature or not`, () =>
    assert.ok(
      SEQS.every((seq) =>
        caps.features?.includes('events') ? JSON.stringify(chunks.get(seq).body.events) === '[]' : !('events' in chunks.get(seq).body),
      ),
      JSON.stringify(chunks.get(1).body),
    ));
  if (dir) {
    await ingest({ op: 'start', captureId: STORED_ID, project: PROJECT, label: 'stored text' });
    await ingest({ op: 'chunk', captureId: STORED_ID, project: PROJECT, seq: 1, entries: [entry(0)], pages: [page('page_1', 900)] });
    const file = (what) => join(dir, 'captures', PROJECT, STORED_ID, what, '000001.json');
    await writeFile(file('chunks'), STORED_ENTRIES);
    await writeFile(file('pages'), STORED_PAGES);
    const stored = await read(capturePath(STORED_ID, PROJECT, '&view=chunk&seq=1'));
    check('a chunk\'s entries and pages are returned as the bytes stored, not parsed and written again', () => {
      assert.equal(stored.status, 200, stored.text);
      assert.ok(stored.text.includes(`"entries":${STORED_ENTRIES}`), stored.text);
      assert.ok(stored.text.includes(`"pages":${STORED_PAGES}`), stored.text);
      assert.deepEqual(stored.body.entries, JSON.parse(STORED_ENTRIES));
    });
  } else {
    results.push('  skip a chunk\'s entries and pages are returned as the bytes stored: the data directory was not given');
  }
  check('view=chunk is JSON, with the protocol header, not cached', () => {
    const { headers } = chunks.get(1);
    assert.equal(headers.get('x-netcapture-protocol'), '1');
    assert.match(headers.get('content-type') ?? '', /application\/json/);
    assert.equal(headers.get('cache-control'), 'no-store');
  });

  const index = await read(capturePath(ID, PROJECT, '&view=index'));
  const har = await read(capturePath(ID, PROJECT, ''));
  const concatenated = SEQS.flatMap((seq) => chunks.get(seq).body.entries);
  check('the chunks, in seq order, are the index and the download', () => {
    assert.deepEqual(index.body.entries.map((row) => row.url), concatenated.map((e) => e.request.url));
    assert.deepEqual(har.body.log.entries, concatenated);
  });

  // Seq 2 again, with the same entries and a page, as a chunk is resent when
  // its acknowledgement was lost: only its pages change, and its row shows it.
  const resentPage = page('page_3', 700);
  await ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: 2, entries: bySeq.get(2).entries, pages: [resentPage] });
  const relisted = await read(capturePath(ID, PROJECT, '&view=chunks'));
  const resent = await read(capturePath(ID, PROJECT, '&view=chunk&seq=2'));
  const [before, after] = [list, relisted].map((l) => l.body.chunks.find((c) => c.seq === 2));
  const storedPages = dir ? await sizeOf('pages', 2) : null;
  check('a seq resent with the same entries and new pages keeps its bytes and lists its pages', () => {
    assert.equal(after.bytes, before.bytes);
    assert.equal(before.pages, 0);
    assert.ok(after.pages > 0, JSON.stringify(after));
    if (dir) assert.equal(after.pages, storedPages);
    assert.deepEqual(resent.body.pages, [resentPage]);
  });

  // --- what is refused -------------------------------------------------------
  const notFound = [
    ['a seq with no chunk', capturePath(ID, PROJECT, '&view=chunk&seq=4')],
    ['a seq past the last', capturePath(ID, PROJECT, '&view=chunk&seq=13')],
    ['a capture without chunks', capturePath(EMPTY_ID, PROJECT, '&view=chunk&seq=1')],
    ['an unknown capture (chunks)', capturePath('20261015T000000Z-never', PROJECT, '&view=chunks')],
    ['an unknown capture (chunk)', capturePath('20261015T000000Z-never', PROJECT, '&view=chunk&seq=1')],
    ['another project (chunks)', capturePath(ID, OTHER, '&view=chunks')],
    ['another project (chunk)', capturePath(ID, OTHER, '&view=chunk&seq=1')],
  ];
  const missing = [];
  for (const [what, path] of notFound) {
    const res = await read(path);
    if (res.status !== 404 || typeof res.body?.error !== 'string' || res.headers.get('x-netcapture-protocol') !== '1') {
      missing.push(`${what}: ${res.status} ${res.text.slice(0, 80)}`);
    }
  }
  check('a seq, capture or project with no such chunk is 404, with an error', () => assert.deepEqual(missing, []));

  const malformed = ['', '0', '-1', '1.5', 'abc', '1e0', '+1', '01', ' 1', '0x1', '99999999999999999999'];
  const accepted = [];
  for (const seq of [null, ...malformed]) {
    const res = await read(capturePath(ID, PROJECT, seq === null ? '&view=chunk' : `&view=chunk&seq=${encodeURIComponent(seq)}`));
    if (res.status !== 400 || typeof res.body?.error !== 'string') accepted.push(`${JSON.stringify(seq)}: ${res.status}`);
  }
  check('a missing seq, or one that is not an integer of 1 or more written plainly, is 400', () => assert.deepEqual(accepted, []));
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  if (given) {
    for (const id of [ID, EMPTY_ID, STORED_ID]) {
      await fetch(`${base}/api/captures?id=${id}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
    }
  }
  await server?.stop();
}

console.log(`chunk views (${given ? base : 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
