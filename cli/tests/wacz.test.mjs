// WACZ export (cli/wacz.mjs), without a server: CRC-32 vectors; the ZIP
// read back by a reader of its own and by Info-ZIP's `unzip -t` when the
// machine has it, written in place and to a stream, and with zip64; each
// index line's offset and length a gzip member that holds one complete
// record, its digests right; the index sorted and keyed as warcio.js keys
// it, a POST's and a PUT's by the golden vectors warcio.js and wabac.js
// gave; the pages and their header line; why each entry left out was left
// out; a revalidated 304 written as the 200 it stands for; a live
// channel's segments joined, an event stream's listed once and a
// WebSocket's written as its handshake and a resource of its frames; a DOM
// snapshot's documents at urn:netcapture:dom:, their resources absolute
// and their parts and frames put back, and the page's text from the
// latest; each page's first screenshot as its thumbnail; none of either
// without blobs to read, a part or a frame the server lacks left as named,
// and the snapshots of a capture recorded with masking off left out with
// strip; secret headers removed and
// requests masked again by default, and what was typed left out of the
// events of a capture recorded with masking off, and kept with keep, but
// never netcapture's own secret; the --events filter; text bodies as UTF-8;
// the datapackage's digests; a compressed index; the same bytes for the
// same capture.
//
//   node cli/tests/wacz.test.mjs
//   WACZ_OUT=<dir> node cli/tests/wacz.test.mjs
//
// With WACZ_OUT, each WACZ the tests write is copied into that directory
// too, for the external validators CI runs on them (.github/workflows/ci.yml).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

import { summaryLines } from '../commands/wacz.mjs';
import { PAGE_KINDS, createWaczWriter, createZip, crc32, fileSink, lookupKey, streamSink, surt } from '../wacz.mjs';
import { digestsHold, parseCdx, parseHttp, plainOf, readWacz, readZip, recordAt } from './wacz-read.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const FIXTURES = fileURLToPath(new URL('fixtures/', import.meta.url));
const har = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));
const NETWORK = har('acme-shop-network.har');
const LIGHT = har('acme-shop-light.har');
const KEYS = JSON.parse(readFileSync(join(FIXTURES, 'wacz-keys.json'), 'utf8'));
const CREATED = new Date('2026-10-27T15:00:00Z');
const dir = await mkdtemp(join(tmpdir(), 'netcapture-wacz-'));
const unzip = spawnSync('unzip', ['-v'], { encoding: 'utf8' }).status === 0;
let fileSeq = 0;

/** A HAR's log written as a WACZ, `name` naming it in WACZ_OUT; resolves to { bytes, summary, path }. */
async function exportLog(name, log, { secrets, events, stream = false, zip64Limit, capture, blob = null } = {}) {
  const path = join(dir, `export-${++fileSeq}.wacz`);
  let sink;
  let out = null;
  if (stream) {
    out = createWriteStream(path);
    sink = streamSink(out);
  } else {
    sink = await fileSink(path);
  }
  const writer = await createWaczWriter({ sink, capture: capture ?? log._capture ?? { id: 'made' }, secrets, events, software: 'netcapture test', created: CREATED, zip64Limit, blob });
  for (const page of log.pages ?? []) writer.page(page);
  for (const [n, entry] of (log.entries ?? []).entries()) await writer.entry(entry, n);
  for (const event of log._events ?? []) await writer.event(event);
  const summary = await writer.finish();
  if (out) await new Promise((resolve) => out.end(resolve));
  else await sink.close();
  if (process.env.WACZ_OUT) await copyFile(path, join(process.env.WACZ_OUT, `${name}.wacz`));
  return { bytes: await readFile(path), summary, path };
}

/** `unzip -t` of `path`: its exit status and output, or null when the machine has no unzip. */
const unzipTest = (path) => (unzip ? spawnSync('unzip', ['-t', path], { encoding: 'utf8' }) : null);

/** An entry `ms` after the capture's start, as the extension records one, with what `extra` changes. */
const T0 = Date.UTC(2026, 9, 27, 9);
function entry(ms, url, { method = 'GET', status = 200, type = 'Fetch', mime = 'application/json', text, encoding, headers = [], requestHeaders = [], postData, ...extra } = {}) {
  return {
    pageref: 'page_1',
    startedDateTime: new Date(T0 + ms).toISOString(),
    time: 5,
    request: { method, url, httpVersion: 'http/1.1', headers: requestHeaders, queryString: [], cookies: [], headersSize: -1, bodySize: 0, ...(postData ? { postData } : {}) },
    response: {
      status,
      statusText: status === 200 ? 'OK' : '',
      httpVersion: 'http/1.1',
      headers,
      cookies: [],
      content: { size: text === undefined ? 0 : text.length, mimeType: mime, ...(text === undefined ? {} : { text }), ...(encoding ? { encoding } : {}) },
      redirectURL: '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { send: 0, wait: 5, receive: 0 },
    _resourceType: type,
    ...extra,
  };
}
const logOf = (entries, { pages = [{ id: 'page_1', startedDateTime: new Date(T0).toISOString(), title: 'Made' }], events = [], capture = { id: '20261027-090000-made', project: 'blog', label: 'made' } } = {}) => ({ _capture: capture, pages, entries, _events: events });

try {
  // --- CRC-32 ------------------------------------------------------------------
  check('CRC-32: the check value and other published vectors', () => {
    assert.equal(crc32(Buffer.alloc(0)), 0);
    assert.equal(crc32(Buffer.from('a')), 0xe8b7be43);
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
    assert.equal(crc32(Buffer.from('The quick brown fox jumps over the lazy dog')), 0x414fa339);
    assert.equal(crc32(Buffer.alloc(32)), 0x190a55ad);
    assert.equal(crc32(Buffer.alloc(32, 0xff)), 0xff6cab0b);
  });
  check('CRC-32: continued over pieces is the CRC of the whole, and zlib\'s where Node has it', () => {
    const data = randomBytes(300_000);
    let crc = 0;
    for (let i = 0; i < data.length; i += 7777) crc = crc32(data.subarray(i, i + 7777), crc);
    assert.equal(crc, crc32(data));
    if (typeof zlib.crc32 === 'function') assert.equal(crc32(data), zlib.crc32(data));
  });

  // --- ZIP -----------------------------------------------------------------------
  const zipOf = async ({ stream = false, zip64Limit } = {}) => {
    const path = join(dir, `zip-${++fileSeq}.zip`);
    const out = stream ? createWriteStream(path) : null;
    const sink = stream ? streamSink(out) : await fileSink(path);
    const zip = createZip(sink, { date: CREATED, zip64Limit });
    const big = zip.begin('archive/data.warc.gz', { zip64: true });
    const pieces = [randomBytes(70_000), Buffer.from('second piece'), randomBytes(5)];
    for (const piece of pieces) await big.write(piece);
    const one = await big.end();
    const two = await zip.add('indexes/index.cdx', Buffer.from('a line\n'));
    const three = await zip.add('empty.json', Buffer.alloc(0));
    const more = zip.begin('netcapture/events.jsonl');
    await more.write(Buffer.from('{"kind":"click"}\n'));
    const four = await more.end();
    await zip.close();
    if (out) await new Promise((resolve) => out.end(resolve));
    else await sink.close();
    return { path, bytes: await readFile(path), pieces, added: [one, two, three, four] };
  };
  const inPlace = await zipOf();
  const streamed = await zipOf({ stream: true });
  const forced = await zipOf({ zip64Limit: 100 });
  const forcedStream = await zipOf({ stream: true, zip64Limit: 100 });
  for (const [label, made] of [
    ['written in place', inPlace],
    ['written to a stream, with data descriptors', streamed],
    ['with zip64 for every size and offset of 100 bytes or more', forced],
    ['to a stream, with zip64 throughout', forcedStream],
  ]) {
    check(`ZIP ${label}: read back, every entry stored with its CRC, the WARC with a zip64 extra field`, () => {
      const { entries } = readZip(made.bytes);
      assert.deepEqual([...entries.keys()], ['archive/data.warc.gz', 'indexes/index.cdx', 'empty.json', 'netcapture/events.jsonl']);
      assert.deepEqual(entries.get('archive/data.warc.gz').data, Buffer.concat(made.pieces));
      assert.equal(entries.get('indexes/index.cdx').data.toString(), 'a line\n');
      assert.equal(entries.get('empty.json').size, 0);
      assert.ok(entries.get('archive/data.warc.gz').local.zip64);
      for (const e of entries.values()) assert.equal(e.method, 0, `${e.name} is stored`);
      assert.equal(made.added[0].sha256, createHash('sha256').update(Buffer.concat(made.pieces)).digest('hex'));
      assert.equal(made.added[0].bytes, 70_017);
    });
    const tested = unzipTest(made.path);
    check(`ZIP ${label}: unzip -t finds no error${tested ? '' : ' (no unzip here: not run)'}`, () => {
      if (!tested) return;
      assert.equal(tested.status, 0, tested.stdout + tested.stderr);
      assert.match(tested.stdout, /No errors detected/);
    });
  }
  check('ZIP: zip64 end records only when they are needed', () => {
    assert.equal(readZip(inPlace.bytes).zip64End, false);
    assert.equal(readZip(forced.bytes).zip64End, true);
    assert.equal(readZip(forcedStream.bytes).zip64End, true);
  });

  // --- SURT and lookup keys --------------------------------------------------------
  check('surt() is warcio.js getSurt() on every golden URL', () => {
    for (const { url, surt: want } of KEYS.surt) assert.equal(surt(url), want, url);
  });
  check('lookupKey() is warcio.js postToGetUrl() on every golden request: the URL, the query, its key', () => {
    for (const v of KEYS.post) {
      const got = lookupKey({ method: v.method, url: v.url, contentType: v.contentType, body: v.body });
      assert.deepEqual(got && { url: got.url, query: got.query, urlkey: got.urlkey }, v.key, v.name);
    }
  });
  check('lookupKey(): the CDXJ requestBody rebuilds the URL ReplayWeb.page looks a POST or a PUT up by', () => {
    let compared = 0;
    for (const v of KEYS.post) {
      if (v.lookup === null || v.contentType === '' || v.body.length > 4096) continue;
      const got = lookupKey({ method: v.method, url: v.url, contentType: v.contentType, body: v.body });
      assert.equal(`${v.url}${v.url.includes('?') ? '&' : '?'}__wb_method=${v.method}&${got.requestBody}`, v.lookup, v.name);
      compared += 1;
    }
    assert.ok(compared >= 25, `${compared} compared`);
  });
  check('lookupKey(): ReplayWeb.page looks up only a POST and a PUT by their bodies, and a GET has no key', () => {
    assert.deepEqual(KEYS.post.filter((v) => v.lookup === null).map((v) => v.method).sort(), ['DELETE', 'HEAD', 'OPTIONS', 'PATCH']);
    assert.equal(lookupKey({ method: 'GET', url: 'https://example.com/', body: '' }), null);
  });
  check('lookupKey(): a boundary that would be a pattern of its own gives no fields, in no time', () => {
    const body = `${'-'.repeat(200_000)}x`;
    const started = performance.now();
    const plain = lookupKey({ method: 'POST', url: 'https://example.com/u', contentType: 'multipart/form-data; boundary=--b', body });
    const hostile = lookupKey({ method: 'POST', url: 'https://example.com/u', contentType: 'multipart/form-data; boundary=(-+)+$', body });
    assert.equal(plain.requestBody, '');
    assert.equal(hostile.requestBody, '');
    assert.ok(performance.now() - started < 2000);
  });
  // The query warcio.js builds, with URLSearchParams's own has() and set(): the oracle for names that repeat or collide.
  const oracle = (text) => {
    const q = new URLSearchParams();
    const dupes = {};
    const keyOf = (key) => {
      if (!q.has(key)) return key;
      if (!(key in dupes)) dupes[key] = 1;
      return `${key}.${++dupes[key]}_`;
    };
    const walk = (value, key = '') => {
      let leaf = '';
      if (typeof value === 'object' && !(value instanceof Array)) {
        try {
          for (const [k, v] of Object.entries(value)) walk(v, k);
        } catch {
          if (value === null) leaf = 'null';
        }
      } else if (value instanceof Array) {
        for (let i = 0; i < value.length; i++) walk(value[i], key);
      }
      if (['string', 'number', 'boolean'].includes(typeof value)) leaf = value.toString();
      if (leaf) q.set(keyOf(key), leaf);
    };
    walk(JSON.parse(text));
    return q.toString().slice(0, 4096);
  };
  check('lookupKey(): names that repeat, collide with a made name, are inherited or not well-formed give URLSearchParams\'s query', () => {
    for (const body of [
      '{"a":1,"b":{"a":2,"a.2_":3},"c":[{"a":4},{"a":5}],"a.3_":6}',
      '{"constructor":"x","x":{"constructor":"y"},"toString":"z","x2":{"toString":"w"}}',
      '{"\\ud800":"lone","\\ufffd":"replacement","k":{"\\ud800":"again"}}',
      '{"q":"","r":0,"s":false,"t":null,"u":[1,2,3],"v":{"u":[4]}}',
    ]) {
      assert.equal(lookupKey({ method: 'POST', url: 'https://example.com/', contentType: 'application/json', body }).query, oracle(body), body);
    }
  });
  check('lookupKey(): a JSON or multipart body\'s key takes time in proportion to its size, not to its square', () => {
    const median = (fn, runs) => {
      const times = [];
      for (let i = 0; i < runs; i++) {
        const started = performance.now();
        fn();
        times.push(performance.now() - started);
      }
      return times.sort((a, b) => a - b)[Math.floor(runs / 2)];
    };
    const json = (n) => JSON.stringify({ rows: Array.from({ length: n / 2 }, (_, i) => ({ id: i, v: `x${i}` })) });
    const multipart = (n) => Array.from({ length: n }, (_, i) => `--b\r\nContent-Disposition: form-data; name="f${i}"\r\n\r\nv${i}\r\n`).join('') + '--b--\r\n';
    for (const [label, make, contentType] of [
      ['JSON', json, 'application/json'],
      ['multipart', multipart, 'multipart/form-data; boundary=b'],
    ]) {
      const [small, large] = [5_000, 40_000].map((n) => {
        const body = make(n);
        return median(() => lookupKey({ method: 'POST', url: 'https://example.com/api/sync', contentType, body }), 3);
      });
      // Eight times the leaves: about eight times the time, where their square would be sixty-four.
      assert.ok(large / Math.max(small, 0.05) < 24, `${label}: ${small.toFixed(1)} ms for 5,000 leaves, ${large.toFixed(1)} ms for 40,000`);
    }
  });

  // --- a capture exported --------------------------------------------------------
  const network = await exportLog('network', NETWORK.log);
  const wacz = readWacz(network.bytes);
  // The lines of responses, each followed by its request, and of resources, as a WebSocket's frames are.
  const lines = wacz.index.map(parseCdx).filter((l) => /^https?:/.test(l.json.url));
  const resources = wacz.index.map(parseCdx).filter((l) => !/^https?:/.test(l.json.url));
  check('the shop walk exports: every file of WACZ 1.1.1, stored', () => {
    assert.deepEqual([...wacz.files.keys()], ['archive/data.warc.gz', 'indexes/index.cdx', 'pages/pages.jsonl', 'netcapture/capture.json', 'netcapture/skipped.jsonl', 'datapackage.json', 'datapackage-digest.json']);
    for (const e of wacz.zip.entries.values()) assert.equal(e.method, 0);
  });
  const tested = unzipTest(network.path);
  check(`unzip -t reads the WACZ${tested ? '' : ' (no unzip here: not run)'}`, () => {
    if (tested) assert.equal(tested.status, 0, tested.stdout + tested.stderr);
  });
  check('each index line\'s offset and length is a gzip member holding one complete response record, and the request follows it', () => {
    assert.ok(lines.length > 20, `${lines.length} lines`);
    for (const line of lines) {
      const record = recordAt(wacz.warc, line);
      assert.equal(record.rest.length, 0);
      assert.equal(record.headers.get('warc-type'), 'response');
      assert.equal(record.headers.get('warc-target-uri'), line.json.url);
      assert.equal(record.headers.get('warc-payload-digest'), line.json.digest);
      assert.equal(record.headers.get('warc-date').replace(/[-:T.Z]/g, ''), line.timestamp);
      const at = wacz.records.findIndex((r) => r.offset === Number(line.json.offset));
      assert.equal(wacz.records[at].length, Number(line.json.length));
      const request = wacz.records[at + 1];
      assert.equal(request.headers.get('warc-type'), 'request');
      assert.equal(request.headers.get('warc-concurrent-to'), record.headers.get('warc-record-id'));
      assert.equal(request.headers.get('warc-target-uri'), line.json.url);
      assert.equal(request.headers.get('warc-date'), record.headers.get('warc-date'));
    }
    assert.equal(wacz.records.length, lines.length * 2 + resources.length);
  });
  check('every record\'s block and payload digests are those of its bytes, and its id a urn:uuid of its own', () => {
    for (const record of wacz.records) assert.ok(digestsHold(record), record.headers.get('warc-target-uri'));
    const ids = wacz.records.map((r) => r.headers.get('warc-record-id'));
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.match(id, /^<urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}>$/);
  });
  check('the index: sorted as bytes are, each line keyed by its URL\'s SURT and a 17-digit time, with its members', () => {
    const sorted = [...wacz.index].map((l) => Buffer.from(l)).sort(Buffer.compare).map((b) => b.toString());
    assert.deepEqual(wacz.index, sorted);
    for (const line of resources) {
      assert.match(line.timestamp, /^\d{17}$/);
      assert.deepEqual(Object.keys(line.json), ['url', 'digest', 'mime', 'filename', 'offset', 'length', 'status']);
      assert.equal(line.urlkey, line.json.url);
    }
    for (const line of lines) {
      assert.match(line.timestamp, /^\d{17}$/);
      const members = Object.keys(line.json);
      assert.deepEqual(members.filter((k) => k !== 'mime').slice(0, 6), ['url', 'digest', 'filename', 'offset', 'length', 'status']);
      assert.equal(members.includes('mime'), parseHttp(recordAt(wacz.warc, line).block).headers.some(([n]) => n.toLowerCase() === 'content-type'));
      assert.equal(line.json.filename, 'data.warc.gz');
      if (!line.json.method) assert.equal(line.urlkey, surt(line.json.url));
    }
  });
  const post = (path) => lines.filter((l) => l.json.method && l.json.url.includes(path));
  check('a POST\'s and a PATCH\'s lines carry their method and decoded query, keyed as warcio.js keys them', () => {
    const signIn = post('/shop/sign-in');
    assert.equal(signIn.length, 1);
    assert.equal(signIn[0].json.method, 'POST');
    // decodeURI() leaves what it reserves encoded: @ and :, not [ and ].
    assert.equal(signIn[0].json.requestBody, '_csrf=csrf-walk-7f3a9c2e&email=ada%40example.com&password=[masked%3Apassword]');
    assert.equal(signIn[0].urlkey, 'test,example,blog:8790)/shop/sign-in?__wb_method=post&_csrf=csrf-walk-7f3a9c2e&email=ada%40example.com&password=[masked%3apassword]&token=walk');
    assert.equal(signIn[0].json.status, '302');
    const graphql = post('/graphql');
    assert.equal(graphql.length, 3);
    assert.match(graphql[0].urlkey, /^test,example,blog:8790\)\/graphql\?__wb_method=post&/);
    const patch = post('/shop/api/cart/customer');
    assert.deepEqual(patch.map((l) => l.json.method), ['PATCH', 'PATCH']);
    const placed = post('/shop/api/orders');
    assert.ok(placed.every((l) => l.json.status === '201'));
  });
  check('a response record: its status line, headers as written, and Content-Length its payload\'s', () => {
    const doc = lines.find((l) => l.json.url === 'http://blog.example.test:8790/shop?token=walk');
    const http = parseHttp(recordAt(wacz.warc, doc).block);
    assert.equal(http.line, 'HTTP/1.1 200 OK');
    const names = http.headers.map(([n]) => n.toLowerCase());
    assert.ok(names.includes('x-orig-transfer-encoding'));
    assert.ok(!names.includes('transfer-encoding'));
    assert.deepEqual(http.headers.find(([n]) => n === 'content-type'), ['content-type', 'text/html; charset=utf-8']);
    assert.deepEqual(http.headers.find(([n]) => n === 'Content-Length'), ['Content-Length', String(http.body.length)]);
    assert.equal(http.body.toString('utf8'), NETWORK.log.entries[1].response.content.text);
    const record = recordAt(wacz.warc, doc);
    assert.equal(record.headers.get('warc-ip-address'), '127.0.0.1');
    assert.equal(record.headers.get('warc-protocol'), 'http/1.1');
    assert.equal(record.headers.get('warc-page-id'), 'page_f10fcb9e_2');
    assert.equal(record.headers.get('warc-resource-type'), 'document');
  });
  check('a request record: its request line as recorded, Host, and its body', () => {
    const signIn = post('/shop/sign-in')[0];
    const at = wacz.records.findIndex((r) => r.offset === Number(signIn.json.offset));
    const http = parseHttp(wacz.records[at + 1].block);
    assert.equal(http.line, 'POST /shop/sign-in?token=walk HTTP/1.1');
    assert.deepEqual(http.headers.find(([n]) => n === 'Host'), ['Host', 'blog.example.test:8790']);
    assert.equal(http.body.toString(), '_csrf=csrf-walk-7f3a9c2e&email=ada%40example.com&password=%5Bmasked%3Apassword%5D');
    assert.deepEqual(http.headers.find(([n]) => n === 'Content-Length'), ['Content-Length', String(http.body.length)]);
  });
  check('pages.jsonl: its header line, then each top-level document loaded with GET whose 200 is written, at its record\'s date', () => {
    assert.deepEqual(wacz.pages[0], { format: 'json-pages-1.0', id: 'pages', title: 'All Pages', hasText: false });
    const pages = wacz.pages.slice(1);
    assert.deepEqual(pages.map((p) => [p.id, p.url, p.title]), [
      ['page_f10fcb9e_2', 'http://blog.example.test:8790/shop?token=walk', 'Shop walk'],
      ['page_f10fcb9e_3', 'http://blog.example.test:8790/shop/orders/1001?token=walk', 'Order 1001 – Shop'],
      ['page_f10fcb9e_4', 'http://blog.example.test:8790/shop?token=walk', 'Shop walk'],
      ['page_f10fcb9e_5', 'http://blog.example.test:8790/shop/sign-in?token=walk', 'Sign in – Shop'],
      ['page_f10fcb9e_6', 'http://blog.example.test:8790/shop?token=walk&signed=1', 'Shop walk'],
    ]);
    for (const page of pages) {
      const line = lines.find((l) => l.json.url === page.url && recordAt(wacz.warc, l).headers.get('warc-date') === page.ts);
      assert.ok(line, page.id);
    }
    assert.equal(wacz.datapackage.mainPageUrl, pages[0].url);
    assert.equal(wacz.datapackage.mainPageDate, pages[0].ts);
  });
  const skippedOf = (bytes) => readWacz(bytes).files.get('netcapture/skipped.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
  const skipped = skippedOf(network.bytes);
  check('skipped.jsonl: each entry left out once, with why, every line with the same members', () => {
    const by = (reason) => skipped.filter((s) => s.reason === reason);
    assert.deepEqual(by('binary').map((s) => s.url), Array(3).fill('http://cdn.example.test:8792/shop/logo.png?v=1'));
    assert.equal(by('ping').length, 3);
    assert.equal(by('websocket').length, 0, 'every WebSocket written');
    assert.equal(by('eventsource').length, 3, 'one line per event stream, its segments joined');
    assert.match(by('eventsource')[0].detail, /^2 segments, 3 frames$/);
    for (const s of skipped) assert.deepEqual(Object.keys(s), ['n', 'method', 'url', 'status', 'type', 'reason', 'detail']);
    assert.equal(skipped.length + lines.length, NETWORK.log.entries.length - 6, 'every entry once: each channel\'s 2 entries as 1 line, a WebSocket\'s as its handshake\'s');
    assert.deepEqual(network.summary.skippedBy, { binary: 3, ping: 3, eventsource: 3 });
  });
  const sockets = resources.filter((l) => l.json.url.startsWith('ws:'));
  check('a WebSocket: a resource record of its frames at its ws:// URL, of every segment, a line each, as Chrome\'s debugger reports them', () => {
    assert.equal(sockets.length, 3, 'one record per socket, its segments joined');
    assert.equal(network.summary.websockets, 3);
    for (const line of sockets) {
      assert.equal(line.json.url, 'ws://blog.example.test:8790/ws?quiet=1&feed=shop&token=walk-shop');
      assert.equal(line.json.mime, 'application/jsonl');
      assert.equal(line.json.status, '200');
      const record = recordAt(wacz.warc, line);
      assert.equal(record.headers.get('warc-type'), 'resource');
      assert.equal(record.headers.get('content-type'), 'application/jsonl; format="cdp"');
      assert.ok(digestsHold(record));
      const frames = record.block.toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
      assert.equal(frames.length, 3);
      for (const frame of frames) assert.deepEqual(Object.keys(frame), ['ts', 'type', 'opcode', 'payloadData']);
      assert.deepEqual(frames[0], { ts: frames[0].ts, type: 'send', opcode: 1, payloadData: '{"type":"subscribe","channel":"cart"}' });
      assert.ok(frames.every((f) => f.ts > 1.7e9 && f.ts < 2e9), 'seconds since the epoch, as recorded');
      assert.ok(frames.some((f) => f.type === 'receive'));
    }
  });
  check('a WebSocket\'s handshake: a 101 response and its request at the http:// URL it was made to, its payload marked as not in it, the frames\' record concurrent with it', () => {
    const handshakes = lines.filter((l) => l.json.url === 'http://blog.example.test:8790/ws?quiet=1&feed=shop&token=walk-shop');
    assert.equal(handshakes.length, 3);
    for (const line of handshakes) {
      assert.equal(line.json.status, '101');
      const record = recordAt(wacz.warc, line);
      assert.equal(record.headers.get('warc-truncated'), 'payloadNotAvailable');
      const http = parseHttp(record.block);
      assert.equal(http.line, 'HTTP/1.1 101 Switching Protocols');
      assert.ok(http.headers.some(([n, v]) => n.toLowerCase() === 'upgrade' && v.toLowerCase() === 'websocket'), JSON.stringify(http.headers));
      const at = wacz.records.findIndex((r) => r.offset === Number(line.json.offset));
      const request = parseHttp(wacz.records[at + 1].block);
      assert.match(request.line, /^GET \/ws\?quiet=1&feed=shop&token=walk-shop HTTP\/1\.1$/);
      const frames = wacz.records[at + 2];
      assert.equal(frames.headers.get('warc-type'), 'resource');
      assert.equal(frames.headers.get('warc-concurrent-to'), record.headers.get('warc-record-id'));
      assert.equal(frames.headers.get('warc-date'), record.headers.get('warc-date'));
    }
  });
  // A WebSocket as one entry, as release 1.0.0 recorded one (its frames' times Chrome's monotonic clock) and as Chrome DevTools saves one.
  const lone = logOf([
    entry(0, 'https://blog.example.com/admin', { type: 'Document', mime: 'text/html', text: '<!doctype html><title>Admin</title>' }),
    entry(10, 'ws://blog.example.com/live?token=one', {
      status: 101,
      type: 'WebSocket',
      mime: 'x-unknown',
      _tabId: 4,
      _webSocketMessages: [
        { type: 'send', time: 81234.5, opcode: 1, data: '{"op":"hello"}' },
        { type: 'receive', time: 81234.75, opcode: 1, data: '{"op":"welcome"}' },
      ],
    }),
    entry(20, 'wss://blog.example.com/feed', {
      status: 101,
      type: 'websocket',
      mime: 'x-unknown',
      headers: [{ name: 'Upgrade', value: 'websocket' }, { name: 'Connection', value: 'Upgrade' }],
      _webSocketMessages: [{ type: 'receive', time: (T0 + 30) / 1000, opcode: 1, data: '{"post":7}' }],
    }),
    // One whose handshake was never answered.
    entry(40, 'wss://blog.example.com/refused', { status: 0, type: 'websocket', mime: 'x-unknown', _webSocketMessages: [] }),
  ]);
  const loneOut = await exportLog('lone-websockets', lone);
  const loneWacz = readWacz(loneOut.bytes);
  const loneLines = loneWacz.index.map(parseCdx);
  check('a WebSocket recorded as one entry, by release 1.0.0 or in a DevTools HAR, is written as its handshake and its frames; one never answered is skipped with why', () => {
    assert.equal(loneOut.summary.websockets, 2, JSON.stringify(loneOut.summary));
    assert.deepEqual(loneOut.summary.skippedBy, { websocket: 1 });
    const one = loneLines.find((l) => l.json.url === 'ws://blog.example.com/live?token=one');
    const devtools = loneLines.find((l) => l.json.url === 'wss://blog.example.com/feed');
    assert.ok(one && devtools, loneLines.map((l) => l.json.url).join(', '));
    const framesOf = (line) => recordAt(loneWacz.warc, line).block.toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    // Release 1.0.0's times are not times of day: none is given.
    assert.deepEqual(framesOf(one), [
      { ts: null, type: 'send', opcode: 1, payloadData: '{"op":"hello"}' },
      { ts: null, type: 'receive', opcode: 1, payloadData: '{"op":"welcome"}' },
    ]);
    assert.deepEqual(framesOf(devtools), [{ ts: (T0 + 30) / 1000, type: 'receive', opcode: 1, payloadData: '{"post":7}' }]);
    for (const url of ['http://blog.example.com/live?token=one', 'https://blog.example.com/feed']) {
      const handshake = loneLines.find((l) => l.json.url === url);
      assert.equal(handshake?.json.status, '101', url);
      assert.equal(recordAt(loneWacz.warc, handshake).headers.get('warc-truncated'), 'payloadNotAvailable');
    }
    const refused = loneWacz.files.get('netcapture/skipped.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(refused.map((s) => [s.url, s.reason, s.detail]), [['wss://blog.example.com/refused', 'websocket', 'no handshake answered (status 0) · 1 segment, 0 frames']]);
  });

  // A WebSocket of 3 segments of 20 binary frames of 48 KB each, written to a sink that notes the largest write.
  const frame = (k) => ({ type: k % 2 ? 'receive' : 'send', time: (T0 + 100 + k) / 1000, opcode: 2, data: randomBytes(36_000).toString('base64') });
  const segment = (i) => entry(10 + i, 'wss://blog.example.com/media', { status: 101, type: 'WebSocket', mime: '', _requestId: 'S1', _tabId: 2, _segment: i, ...(i ? { _webSocketMessages: Array.from({ length: 20 }, (_, k) => frame(i * 20 + k)) } : {}) });
  const longLog = logOf([segment(0), segment(1), segment(2), segment(3)]);
  const longPath = join(dir, `export-${++fileSeq}.wacz`);
  const fileOut = await fileSink(longPath);
  let largest = 0;
  const noted = { ...fileOut, write: async (bytes) => ((largest = Math.max(largest, bytes.length)), fileOut.write(bytes)) };
  const longWriter = await createWaczWriter({ sink: noted, capture: longLog._capture, software: 'netcapture test', created: CREATED });
  for (const page of longLog.pages) longWriter.page(page);
  for (const [n, e] of longLog.entries.entries()) await longWriter.entry(e, n);
  const longSummary = await longWriter.finish();
  await fileOut.close();
  const longWacz = readWacz(await readFile(longPath));
  check("a WebSocket's frames are written as they are read from the spool, a piece at a time: no write holds the channel whole", () => {
    assert.equal(longSummary.websockets, 1);
    const line = longWacz.index.map(parseCdx).find((l) => l.json.url === 'wss://blog.example.com/media');
    const record = recordAt(longWacz.warc, line);
    assert.ok(digestsHold(record));
    assert.ok(record.block.length > 2_800_000, `${record.block.length} bytes`);
    const lines = record.block.toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 60);
    assert.deepEqual(lines.map((l) => l.payloadData), longLog.entries.slice(1).flatMap((e) => e._webSocketMessages.map((m) => m.data)));
    assert.ok(largest < 1_048_576, `the largest write was ${largest} bytes, of a record of ${line.json.length}`);
  });

  check('capture.json: the capture\'s metadata and policy, and what the export did', () => {
    const json = JSON.parse(wacz.files.get('netcapture/capture.json').toString());
    assert.equal(json.capture.id, '20261027-141752-shop-network');
    assert.equal(json.capture.policy.preset, 'network');
    assert.deepEqual(json.export, {
      software: 'netcapture test',
      created: '2026-10-27T15:00:00Z',
      secrets: 'strip',
      events: 'network',
      written: { pages: 5, responses: lines.length - 3, skipped: skipped.length, events: 0, eventsLeftOut: 0, websockets: 3, snapshots: 0, thumbnails: 0 },
    });
  });
  check('datapackage.json: WACZ 1.1.1\'s, each file with its SHA-256 and size, names lower-case and distinct; its digest in datapackage-digest.json', () => {
    const dp = wacz.datapackage;
    assert.equal(dp.profile, 'data-package');
    assert.equal(dp.wacz_version, '1.1.1');
    assert.equal(dp.title, 'shop network');
    assert.equal(dp.created, '2026-10-27T15:00:00Z');
    assert.equal(dp.software, 'netcapture test');
    assert.deepEqual(dp.netcapture, { captureId: '20261027-141752-shop-network', project: 'acme-shop', policy: NETWORK.log._capture.policy });
    assert.deepEqual(dp.resources.map((r) => r.path), [...wacz.files.keys()].filter((n) => !n.startsWith('datapackage')));
    for (const r of dp.resources) {
      const bytes = wacz.files.get(r.path);
      assert.equal(r.hash, `sha256:${createHash('sha256').update(bytes).digest('hex')}`);
      assert.equal(r.bytes, bytes.length);
      assert.equal(r.name, r.path.split('/').pop());
      assert.match(r.name, /^[-a-z0-9._/]+$/);
      if (!r.path.startsWith('indexes/')) assert.doesNotMatch(r.name, /\.(cdx|cdxj|idx)$/);
    }
    assert.equal(new Set(dp.resources.map((r) => r.name)).size, dp.resources.length);
    assert.deepEqual(wacz.digest, { path: 'datapackage.json', hash: `sha256:${createHash('sha256').update(wacz.files.get('datapackage.json')).digest('hex')}` });
  });
  const again = await exportLog('network-again', NETWORK.log);
  const toStream = await exportLog('network-stream', NETWORK.log, { stream: true });
  check('the same capture exports to the same bytes, and to a stream to the same files', () => {
    assert.ok(again.bytes.equals(network.bytes));
    const fromStream = readWacz(toStream.bytes);
    assert.deepEqual([...fromStream.files.keys()], [...wacz.files.keys()]);
    for (const [name, bytes] of fromStream.files) assert.ok(bytes.equals(wacz.files.get(name)), name);
  });

  // --- events --------------------------------------------------------------------
  const background = [
    { id: 'b.1', kind: 'storage', t: T0 + 1, detail: { op: 'baseline', items: { refresh_token: 'rt-secret-1' } } },
    { id: 'b.2', kind: 'idb', t: T0 + 2 },
    { id: 'b.3', kind: 'log', t: T0 + 3, text: 'warning' },
    { id: 'b.4', kind: 'acme.audit', t: T0 + 4 },
  ];
  const lightLog = { ...LIGHT.log, _events: [...LIGHT.log._events, ...background] };
  const lightNetwork = await exportLog('light', lightLog);
  const lightAll = await exportLog('light-events-all', lightLog, { events: 'all' });
  const eventsOf = (bytes) => readWacz(bytes).files.get('netcapture/events.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
  check('--events network: the page\'s events as recorded, without storage, IndexedDB, log or another recorder\'s', () => {
    const kept = eventsOf(lightNetwork.bytes);
    assert.deepEqual(kept, LIGHT.log._events);
    assert.ok(kept.every((e) => PAGE_KINDS.includes(e.kind)));
    assert.equal(lightNetwork.summary.events, LIGHT.log._events.length);
    assert.equal(lightNetwork.summary.eventsLeftOut, 4);
    assert.deepEqual(lightNetwork.summary.eventKindsLeftOut, { storage: 1, idb: 1, log: 1, 'acme.audit': 1 });
    assert.ok(!plainOf(readWacz(lightNetwork.bytes)).includes('rt-secret-1'));
    assert.ok(plainOf(readWacz(lightAll.bytes)).includes('rt-secret-1'));
  });
  check('--events all: every event, in order', () => {
    assert.deepEqual(eventsOf(lightAll.bytes), lightLog._events);
    assert.equal(JSON.parse(readWacz(lightAll.bytes).files.get('netcapture/capture.json')).export.events, 'all');
  });
  check('a capture with no events, and none left out, has no events.jsonl', () => {
    assert.ok(!wacz.files.has('netcapture/events.jsonl'));
  });

  // --- entries of every kind --------------------------------------------------------
  const ORIGIN = 'https://blog.example.com';
  const ct = (value) => ({ name: 'content-type', value });
  const made = [
    /* 0 */ entry(0, `${ORIGIN}/admin`, { type: 'Document', mime: 'text/html', text: '<!doctype html><title>Admin</title><p>café</p>', headers: [ct('text/html; charset=windows-1252'), { name: 'Content-Encoding', value: 'gzip' }, { name: 'Transfer-Encoding', value: 'chunked' }, { name: 'content-length', value: '99' }, { name: 'X-Note', value: 'café\r\nInjected: yes' }, { name: 'Set-Cookie', value: 'sid=s3cr3t-session; HttpOnly' }, { name: 'X-Csrf-Token', value: 'csrf-made-123' }, { name: 'x-netcapture-secret', value: 'nc-secret-1' }, { name: 'Authorization', value: '[redacted]' }], requestHeaders: [{ name: 'Host', value: 'blog.example.com' }, { name: 'Cookie', value: 'sid=s3cr3t-session' }, { name: 'Authorization', value: 'Bearer tok-made-456' }, { name: 'X-Netcapture-Secret-Previous', value: 'nc-secret-2' }] }),
    /* 1 */ entry(10, `${ORIGIN}/assets/app.css?v=1`, { type: 'Stylesheet', status: 304, mime: 'text/css', text: 'body{color:red}', headers: [{ name: 'etag', value: '"v1"' }] }),
    /* 2 */ entry(20, `${ORIGIN}/assets/old.css?v=1`, { type: 'Stylesheet', status: 304, mime: 'text/css', headers: [{ name: 'etag', value: '"v1"' }] }),
    /* 3 */ entry(30, `${ORIGIN}/img/logo.png`, { type: 'Image', mime: 'image/png', text: 'iVBORw0KGgo=', encoding: 'base64', headers: [ct('image/png')] }),
    /* 4 */ entry(40, `${ORIGIN}/api/login`, { method: 'POST', postData: { mimeType: 'application/json', text: '{"user":"ada","password":"hunter2-made"}' }, requestHeaders: [ct('application/json'), { name: 'Content-Length', value: '41' }], text: '{"ok":true}', headers: [ct('application/json')] }),
    /* 5 */ entry(50, `${ORIGIN}/api/fail`, { status: 0, _error: 'net::ERR_CONNECTION_REFUSED' }),
    /* 6 */ entry(60, `${ORIGIN}/api/x`, { method: 'OPTIONS', type: 'Preflight', status: 204, requestHeaders: [{ name: 'Access-Control-Request-Method', value: 'PUT' }] }),
    /* 7 */ entry(70, 'data:image/png;base64,iVBORw0KGgo=', { type: 'Image', mime: 'image/png', text: 'iVBORw0KGgo=', encoding: 'base64' }),
    /* 8 */ entry(80, `${ORIGIN}/video.mp4`, { type: 'Media', status: 206, mime: 'video/mp4', text: 'AAAA', encoding: 'base64', headers: [{ name: 'content-range', value: 'bytes 0-1/100' }] }),
    /* 9 */ entry(90, `${ORIGIN}/clip.mp4`, { type: 'Media', status: 206, mime: 'video/mp4', text: 'AAAA', encoding: 'base64', headers: [{ name: 'content-range', value: 'bytes 0-2/3' }, ct('video/mp4')] }),
    /* 10 */ entry(100, `${ORIGIN}/gone`, { mime: 'text/html' }),
    /* 11 */ entry(110, `${ORIGIN}/big.js`, { type: 'Script', mime: 'application/javascript' }),
    /* 12 */ entry(120, `${ORIGIN}/api/empty`, { status: 204, mime: '' }),
    /* 13 */ entry(130, `${ORIGIN}/api/head`, { method: 'HEAD', mime: 'application/json', headers: [{ name: 'content-length', value: '512' }] }),
    /* 14 */ entry(140, `${ORIGIN}/old`, { status: 302, type: 'Document', mime: '', headers: [{ name: 'location', value: '/new' }], _redirect: true }),
    /* 15 */ entry(150, `${ORIGIN}/h2`, { mime: 'text/plain', text: 'over h2', headers: [ct('text/plain')], requestHeaders: [{ name: ':authority', value: 'blog.example.com' }, { name: ':path', value: '/h2' }, { name: ':method', value: 'GET' }] }),
    /* 16 */ entry(160, `${ORIGIN}/api/upload`, { method: 'PUT', postData: { mimeType: 'application/octet-stream', text: Buffer.from([0, 1, 2, 253, 254, 255]).toString('base64'), _encoding: 'base64' }, requestHeaders: [ct('application/octet-stream')], text: '{}', headers: [ct('application/json')] }),
    /* 17 */ entry(170, `${ORIGIN}/api/large-post`, { method: 'POST', postData: { mimeType: 'application/json', text: '', _bodySkipped: 'too-large-for-server' }, requestHeaders: [ct('application/json'), { name: 'Content-Length', value: '5000000' }], text: '{}', headers: [ct('application/json')] }),
    /* 18 */ entry(180, `${ORIGIN}/too-big.js`, { type: 'Script', mime: 'application/javascript' }),
  ];
  made[18].response.content._bodySkipped = 'too-large';
  made[11].response.content.size = 5_000_000;
  made[10].response.content.size = 900;
  made[10].response.content._bodyUnavailable = true;
  made[15].response.httpVersion = 'h2';
  made[15].response.statusText = '';
  const madeLog = logOf(made, {
    pages: [
      { id: 'page_1', startedDateTime: made[0].startedDateTime, title: 'Admin' },
      { id: 'page_2', startedDateTime: made[14].startedDateTime, title: 'Moved' },
    ],
  });
  made[14].pageref = 'page_2';
  const stripped = await exportLog('made', madeLog);
  const kept = await exportLog('made-secrets-keep', madeLog, { secrets: 'keep' });
  const S = readWacz(stripped.bytes);
  const K = readWacz(kept.bytes);
  const indexOf = (w) => w.index.map(parseCdx);
  const lineFor = (w, url) => indexOf(w).find((l) => l.json.url === url);
  const httpOf = (w, url, which = 'response') => {
    const line = lineFor(w, url);
    const at = w.records.findIndex((r) => r.offset === Number(line.json.offset));
    return { record: w.records[which === 'response' ? at : at + 1], http: parseHttp(w.records[which === 'response' ? at : at + 1].block), line };
  };
  check('why each entry is left out: failed, a preflight, data:, a partial 206, a 304 or a 200 with no body, a body not kept or unavailable', () => {
    const reasons = skippedOf(stripped.bytes).map((s) => [s.n, s.reason, s.detail]);
    assert.deepEqual(reasons, [
      [2, 'not-modified', ''],
      [5, 'failed', 'net::ERR_CONNECTION_REFUSED'],
      [6, 'preflight', ''],
      [7, 'scheme', 'data:'],
      [8, 'partial', ''],
      [10, 'body-unavailable', ''],
      [11, 'no-body', ''],
      [18, 'too-large', 'too-large'],
    ]);
  });
  check('a revalidated 304 with its body is written as the 200 it stands for, saying so, typed by Chrome', () => {
    const { record, http, line } = httpOf(S, `${ORIGIN}/assets/app.css?v=1`);
    assert.equal(http.line, 'HTTP/1.1 200 OK');
    assert.equal(line.json.status, '200');
    assert.equal(line.json.mime, 'text/css');
    assert.equal(record.headers.get('warc-json-metadata'), '{"origStatus":304}');
    assert.deepEqual(http.headers.find(([n]) => n.toLowerCase() === 'content-type'), ['Content-Type', 'text/css; charset=utf-8']);
    assert.equal(http.body.toString(), 'body{color:red}');
    assert.equal(stripped.summary.revalidated, 1);
  });
  check('a full 206 is written as a 200 without its Content-Range; statuses with no body are written with none', () => {
    const clip = httpOf(S, `${ORIGIN}/clip.mp4`);
    assert.equal(clip.http.line, 'HTTP/1.1 200 OK');
    assert.ok(!clip.http.headers.some(([n]) => n.toLowerCase() === 'content-range'));
    assert.equal(clip.http.body.length, 3);
    for (const [path, line] of [['/api/empty', 'HTTP/1.1 204 No Content'], ['/api/head', 'HTTP/1.1 200 OK'], ['/old', 'HTTP/1.1 302 Found']]) {
      const { http } = httpOf(S, `${ORIGIN}${path}`);
      assert.equal(http.line, line);
      assert.equal(http.body.length, 0);
      assert.deepEqual(http.headers.find(([n]) => n === 'Content-Length'), ['Content-Length', '0']);
    }
    assert.equal(stripped.summary.redirects, 1);
    assert.equal(stripped.summary.bodiless, 3);
  });
  check('a text body as UTF-8, its charset said; a base64 body decoded; encodings renamed; values made safe', () => {
    const { http, record } = httpOf(S, `${ORIGIN}/admin`);
    assert.equal(http.body.toString('utf8'), '<!doctype html><title>Admin</title><p>café</p>');
    const names = http.headers.map(([n]) => n);
    assert.deepEqual(http.headers.find(([n]) => n === 'content-type'), ['content-type', 'text/html; charset=utf-8']);
    assert.deepEqual(http.headers.find(([n]) => n === 'x-orig-content-encoding'), ['x-orig-content-encoding', 'gzip']);
    assert.deepEqual(http.headers.find(([n]) => n === 'x-orig-transfer-encoding'), ['x-orig-transfer-encoding', 'chunked']);
    assert.ok(!names.includes('content-length') && !names.includes('Content-Encoding'));
    assert.deepEqual(http.headers.find(([n]) => n === 'X-Note'), ['X-Note', 'caf%C3%A9Injected: yes']);
    assert.ok(!names.includes('Authorization'), 'a [redacted] value is left out');
    assert.equal(record.headers.get('warc-identified-payload-type'), undefined);
    const png = httpOf(S, `${ORIGIN}/img/logo.png`);
    assert.deepEqual([...png.http.body], [...Buffer.from('iVBORw0KGgo=', 'base64')]);
    assert.deepEqual(png.http.headers.find(([n]) => n === 'content-type'), ['content-type', 'image/png']);
  });
  check('HTTP/2: the reason a status has, Host from :authority, no pseudo-header, WARC-Protocol h2', () => {
    const response = httpOf(S, `${ORIGIN}/h2`);
    assert.equal(response.http.line, 'HTTP/1.1 200 OK');
    assert.equal(response.record.headers.get('warc-protocol'), 'h2');
    const request = httpOf(S, `${ORIGIN}/h2`, 'request');
    assert.equal(request.http.line, 'GET /h2 HTTP/1.1');
    assert.deepEqual(request.http.headers, [['Host', 'blog.example.com']]);
  });
  check('a binary request body is written as its bytes, and keyed by its text as a page\'s request gives it', () => {
    const { http, line } = httpOf(S, `${ORIGIN}/api/upload`, 'request');
    assert.deepEqual([...http.body], [0, 1, 2, 253, 254, 255]);
    assert.equal(line.json.method, 'PUT');
    assert.equal(line.json.requestBody, '__wb_post_data=');
  });
  check('a request body not kept: the request record says it is truncated, its Content-Length its own', () => {
    const { record, http } = httpOf(S, `${ORIGIN}/api/large-post`, 'request');
    assert.equal(record.headers.get('warc-truncated'), 'length');
    assert.deepEqual(http.headers.find(([n]) => n === 'Content-Length'), ['Content-Length', '0']);
    assert.equal(stripped.summary.truncated, 1);
  });
  const secretsIn = (w, ...words) => {
    const plain = plainOf(w);
    return words.filter((word) => plain.includes(Buffer.from(word)));
  };
  check('--secrets strip: the secret headers left out, and a request body masked again, its key with it', () => {
    const page = httpOf(S, `${ORIGIN}/admin`);
    const names = page.http.headers.map(([n]) => n.toLowerCase());
    assert.ok(!names.includes('set-cookie') && !names.includes('x-csrf-token'));
    const request = httpOf(S, `${ORIGIN}/admin`, 'request');
    assert.deepEqual(request.http.headers.map(([n]) => n), ['Host']);
    const login = httpOf(S, `${ORIGIN}/api/login`, 'request');
    assert.equal(login.http.body.toString(), '{"user":"ada","password":"[masked:password]"}');
    assert.deepEqual(login.http.headers.find(([n]) => n === 'Content-Length'), ['Content-Length', String(login.http.body.length)]);
    assert.equal(login.line.json.requestBody, 'user=ada&password=[masked%3Apassword]');
    assert.equal(stripped.summary.remasked, 1);
    assert.deepEqual(secretsIn(S, 's3cr3t-session', 'tok-made-456', 'csrf-made-123', 'hunter2-made', 'nc-secret-1', 'nc-secret-2'), []);
  });
  // Machine-issued tokens are no credential a person types (design §6.1): the masker leaves them, and the WACZ says so.
  const tokenLog = logOf([entry(0, `${ORIGIN}/oauth/token`, { method: 'POST', postData: { mimeType: 'application/x-www-form-urlencoded', text: 'grant_type=refresh_token&refresh_token=rt-oauth-1&client_secret=cs-oauth-2' }, requestHeaders: [ct('application/x-www-form-urlencoded')], text: '{"access_token":"at-oauth-3"}', headers: [ct('application/json')] })]);
  const tokens = await exportLog('tokens', tokenLog);
  check('--secrets strip keeps the tokens a server issued, in a request\'s body too, and the WACZ and the CLI say so', () => {
    const w = readWacz(tokens.bytes);
    assert.deepEqual(secretsIn(w, 'rt-oauth-1', 'cs-oauth-2', 'at-oauth-3'), ['rt-oauth-1', 'cs-oauth-2', 'at-oauth-3']);
    assert.match(w.datapackage.description, /tokens a server issued[^.]* may still be in requests, responses and URLs/);
    assert.equal(summaryLines(tokens.summary, { out: 'tokens.wacz', secrets: 'strip', events: 'network' }).at(-2), '             tokens a server issued may still be in requests, responses and URLs');
  });
  check('--secrets keep: the headers and the body as recorded, but never netcapture\'s own secret', () => {
    assert.deepEqual(secretsIn(K, 's3cr3t-session', 'tok-made-456', 'csrf-made-123', 'hunter2-made', 'nc-secret-1', 'nc-secret-2'), ['s3cr3t-session', 'tok-made-456', 'csrf-made-123', 'hunter2-made']);
    const request = httpOf(K, `${ORIGIN}/admin`, 'request');
    assert.deepEqual(request.http.headers.map(([n]) => n), ['Host', 'Cookie', 'Authorization']);
    assert.match(K.datapackage.description, /credential/);
  });
  // Recorded with Mask credentials off: what was typed is in its URLs, headers and events as it was typed.
  const offPolicy = { v: 1, actions: true, outlines: true, maskCredentials: false };
  const signIn = `${ORIGIN}/session?user=ada&password=hunter2-get`;
  const offEntries = [
    entry(0, `${ORIGIN}/login`, { type: 'Document', mime: 'text/html', text: '<title>Sign in</title>', headers: [ct('text/html')] }),
    entry(10, signIn, { type: 'Document', status: 302, mime: '', headers: [{ name: 'Location', value: '/login?retry=1&password=hunter2-get' }], requestHeaders: [{ name: 'Referer', value: `${ORIGIN}/login` }] }),
    entry(20, `${ORIGIN}/api/me`, { text: '{}', headers: [ct('application/json')], requestHeaders: [{ name: 'Referer', value: signIn }] }),
    entry(30, `${ORIGIN}/api/verify`, { method: 'POST', postData: { mimeType: 'application/json', text: '{"otp":"914302"}' }, requestHeaders: [ct('application/json'), { name: 'X-OTP', value: '914302' }], text: '{}', headers: [ct('application/json')] }),
    entry(40, `${ORIGIN}/welcome?password=hunter2-get`, { status: 0, _error: 'net::ERR_ABORTED' }),
    entry(50, `${ORIGIN}/account?pin=7311-title`, { type: 'Document', mime: 'text/html', text: '<p>no title</p>', headers: [ct('text/html')] }),
  ];
  for (const e of offEntries.slice(5)) e.pageref = 'page_2';
  const envelope = { tab: 1, top: true, url: `${ORIGIN}/login`, page: 'page_1' };
  const offEvents = [
    { id: 'o.1', kind: 'session', t: T0, boot: 'o', detail: { policy: offPolicy } },
    { id: 'o.2', kind: 'navigate', t: T0 + 11, ...envelope, url: signIn, how: 'load', title: 'Sign in' },
    { id: 'o.3', kind: 'input', t: T0 + 5, ...envelope, state: 'commit', value: 'hunter2-typed', role: 'textbox', name: 'Password', field: 'pw', detail: { target: { role: 'textbox', name: 'Password', tag: 'input', type: 'password', field: 'pw', form: { method: 'GET', action: signIn } } } },
    { id: 'o.4', kind: 'input', t: T0 + 6, ...envelope, state: 'commit', value: 'Answer-hunter2-option', via: 'option', optionValue: 'hunter2-option-value', role: 'combobox', name: 'Secret answer', detail: { target: { role: 'combobox', name: 'Secret answer' }, option: { role: 'option', name: 'Answer-hunter2-option' } } },
    { id: 'o.5', kind: 'input', t: T0 + 7, ...envelope, state: 'commit', value: 'hunter2-choice', selected: ['hunter2-choice'], role: 'combobox', name: 'Question', detail: { target: { role: 'combobox', name: 'Question', tag: 'select' }, selected: ['hunter2-choice'] } },
    { id: 'o.6', kind: 'dialog', t: T0 + 8, ...envelope, dialog: 'prompt', message: 'Your PIN', result: true, value: 'hunter2-prompt' },
    { id: 'o.7', kind: 'submit', t: T0 + 9, ...envelope, method: 'GET', action: '/session?user=ada&password=hunter2-get', detail: { target: { role: 'form', form: { method: 'GET', action: signIn } }, submitter: { role: 'button', name: 'Sign in', form: { action: signIn } } } },
    { id: 'o.8', kind: 'outline', t: T0 + 9, ...envelope, title: 'Sign in', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'form', action: '/session?password=hunter2-get' }, { d: 1, role: 'textbox', name: 'Password', field: 'pw', type: 'password', value: 'hunter2-typed' }, { d: 1, role: 'textbox', name: 'Empty', value: '' }, { d: 1, role: 'link', name: 'Again', href: '/session?password=hunter2-get' }, { d: 1, role: 'iframe', frame: `${ORIGIN}/frame?password=hunter2-get` }] } },
  ];
  const offLog = logOf(offEntries, {
    pages: [
      { id: 'page_1', startedDateTime: offEntries[0].startedDateTime, title: 'Sign in' },
      { id: 'page_2', startedDateTime: offEntries[5].startedDateTime, title: `${ORIGIN}/account?pin=7311-title` },
    ],
    events: offEvents,
    capture: { id: '20261027-090000-off', project: 'blog', policy: offPolicy },
  });
  const offStrip = await exportLog('mask-off', offLog);
  const offKeep = await exportLog('mask-off-secrets-keep', offLog, { secrets: 'keep' });
  const offOn = await exportLog('mask-on-events', { ...offLog, _capture: { ...offLog._capture, policy: { ...offPolicy, maskCredentials: true, maskRules: 1 } } });
  const typed = ['hunter2-get', 'hunter2-typed', 'hunter2-option', 'hunter2-choice', 'hunter2-prompt', '914302', '7311-title'];
  check('--secrets strip, of a capture recorded with Mask credentials off: what was typed is in no file, its URLs, headers and events\' values masked', () => {
    const w = readWacz(offStrip.bytes);
    assert.deepEqual(secretsIn(w, ...typed), []);
    const events = eventsOf(offStrip.bytes);
    const left = { masked: 'export' };
    assert.deepEqual(events.find((e) => e.id === 'o.3').value, left);
    assert.deepEqual(events.find((e) => e.id === 'o.4').detail.option, { role: 'option' });
    assert.ok(!('optionValue' in events.find((e) => e.id === 'o.4')));
    assert.ok(!('selected' in events.find((e) => e.id === 'o.5')) && !('selected' in events.find((e) => e.id === 'o.5').detail));
    assert.deepEqual(events.find((e) => e.id === 'o.6').value, left);
    assert.equal(events.find((e) => e.id === 'o.6').message, 'Your PIN', 'what the page wrote is kept');
    const nodes = events.find((e) => e.id === 'o.8').detail.nodes;
    assert.deepEqual(nodes[1].value, left);
    assert.equal(nodes[2].value, '', 'an empty field holds nothing typed');
    assert.equal(nodes[3].href, '/session?password=%5Bmasked%3Apassword%5D');
    assert.equal(events.find((e) => e.id === 'o.2').url, `${ORIGIN}/session?user=ada&password=%5Bmasked%3Apassword%5D`);
    assert.deepEqual(events.find((e) => e.id === 'o.1'), offEvents[0]);
    const redirect = httpOf(w, `${ORIGIN}/session?user=ada&password=%5Bmasked%3Apassword%5D`);
    assert.deepEqual(redirect.http.headers.find(([n]) => n === 'Location'), ['Location', '/login?retry=1&password=%5Bmasked%3Apassword%5D']);
    const verify = httpOf(w, `${ORIGIN}/api/verify`, 'request');
    assert.deepEqual(verify.http.headers.find(([n]) => n === 'X-OTP'), ['X-OTP', '[masked:one-time-code]']);
    assert.equal(skippedOf(offStrip.bytes)[0].url, `${ORIGIN}/welcome?password=%5Bmasked%3Apassword%5D`);
    assert.deepEqual(w.pages.slice(1).map((p) => p.title), ['Sign in', `${ORIGIN}/account?pin=%5Bmasked%3Apin%5D`]);
    assert.equal(offStrip.summary.eventsMasked, 7);
    assert.ok(summaryLines(offStrip.summary, { out: 'off.wacz', secrets: 'strip', events: 'network' }).some((line) => line.includes('what was typed left out of 7 events, recorded with Mask credentials off')));
  });
  check('--secrets keep writes such a capture as it was recorded, and says it is a credential', () => {
    const w = readWacz(offKeep.bytes);
    assert.deepEqual(secretsIn(w, ...typed), typed);
    assert.deepEqual(eventsOf(offKeep.bytes), offEvents);
    assert.match(w.datapackage.description, /credential/);
  });
  check('of a capture recorded with Mask credentials on, the events are written as recorded', () => {
    assert.deepEqual(eventsOf(offOn.bytes), offEvents);
  });
  check('pages: a page whose document is a redirect is not listed', () => {
    assert.deepEqual(S.pages.slice(1).map((p) => p.id), ['page_1']);
  });
  // Which document is a page's: the one that started with it, never another of its documents.
  const html = (ms, url, extra = {}) => entry(ms, url, { type: 'Document', mime: 'text/html', text: '<p>a page</p>', headers: [ct('text/html')], ...extra });
  const facts = (id, frame = 'F-top') => ({ _requestId: id, _loaderId: id, _frameId: frame, _tabId: 7 });
  const pageAt = (id, ms, title, extra = {}) => ({ id, startedDateTime: new Date(T0 + ms).toISOString(), title, _tabId: 7, ...extra });
  const tooLarge = html(200, `${ORIGIN}/reports/q3`, { pageref: 'page_2', ...facts('L2') });
  tooLarge.response.content = { size: 3_000_000, mimeType: 'text/html', _bodySkipped: 'too-large' };
  const framed = await exportLog('pages-frames', logOf(
    [
      html(100, 'https://ads.example.net/frame?slot=1', { pageref: 'page_1', ...facts('L1', 'F-ad') }),
      tooLarge,
      html(300, 'https://www.youtube-nocookie.example/embed/abc', { pageref: 'page_2', ...facts('L3', 'F-embed') }),
      html(400, `${ORIGIN}/posts`, { pageref: 'page_3', ...facts('L4') }),
      html(500, 'https://ads.example.net/frame?slot=2', { pageref: 'page_3', ...facts('L5', 'F-ad2') }),
    ],
    { pages: [pageAt('page_1', 0, 'Blog admin', { _baseline: true }), pageAt('page_2', 200, 'Quarterly report'), pageAt('page_3', 400, 'Posts')] },
  ));
  check('pages: a page whose own document is not written is not listed at a frame\'s, a tab open at Start\'s or one too large', () => {
    const w = readWacz(framed.bytes);
    assert.deepEqual(w.pages.slice(1).map((p) => [p.id, p.url]), [['page_3', `${ORIGIN}/posts`]]);
    assert.equal(w.datapackage.mainPageUrl, `${ORIGIN}/posts`);
  });
  // Release 1.0.0 started a page when Chrome committed its document, titled it with the frame's URL, and filed
  // the document under the page before it, the first under none: each page holds the next one's document.
  const old = await exportLog('pages-1.0.0', logOf(
    [
      html(0, `${ORIGIN}/a`, { pageref: undefined, _frameId: 'F-top', _tabId: 7 }),
      html(100, `${ORIGIN}/b`, { pageref: 'page_1', _frameId: 'F-top', _tabId: 7 }),
      html(200, `${ORIGIN}/c#top`, { pageref: 'page_2', _frameId: 'F-top', _tabId: 7 }),
      html(210, 'https://ads.example.net/frame?slot=3', { pageref: 'page_2', _frameId: 'F-ad', _tabId: 7 }),
    ],
    { pages: [pageAt('page_1', 30, `${ORIGIN}/a`), pageAt('page_2', 130, `${ORIGIN}/b`), pageAt('page_3', 230, `${ORIGIN}/c#top`)] },
  ));
  check('pages: a capture of release 1.0.0 lists each page at its own document, found by the URL it is titled with', () => {
    const w = readWacz(old.bytes);
    assert.deepEqual(w.pages.slice(1).map((p) => [p.id, p.url, p.ts]), [
      ['page_1', `${ORIGIN}/a`, new Date(T0).toISOString()],
      ['page_2', `${ORIGIN}/b`, new Date(T0 + 100).toISOString()],
      ['page_3', `${ORIGIN}/c`, new Date(T0 + 200).toISOString()],
    ]);
    assert.equal(w.datapackage.mainPageUrl, `${ORIGIN}/a`);
  });
  // A DevTools HAR files a navigation's redirect under its page, at the page's start.
  const devtools = await exportLog('pages-devtools', logOf(
    [
      entry(0, 'http://blog.example.com/', { type: 'Document', status: 301, mime: '', headers: [{ name: 'Location', value: 'https://blog.example.com/' }] }),
      html(40, 'https://blog.example.com/'),
      html(60, 'https://blog.example.com/embed/frame'),
      entry(100, `${ORIGIN}/sign-in`, { type: 'Document', status: 302, mime: '', headers: [{ name: 'Location', value: '/sign-in/' }], pageref: 'page_2' }),
      entry(110, `${ORIGIN}/sign-in/`, { type: 'Document', status: 302, mime: '', headers: [{ name: 'Location', value: '/gone' }], pageref: 'page_2' }),
      html(120, `${ORIGIN}/sign-in/frame`, { pageref: 'page_2' }),
    ],
    { pages: [{ id: 'page_1', startedDateTime: new Date(T0).toISOString(), title: 'http://blog.example.com/' }, { id: 'page_2', startedDateTime: new Date(T0 + 100).toISOString(), title: `${ORIGIN}/sign-in` }] },
  ));
  check('pages: a page that began with a redirect is listed at the document it led to, and not at another when it led to none', () => {
    const w = readWacz(devtools.bytes);
    assert.deepEqual(w.pages.slice(1).map((p) => [p.id, p.url]), [['page_1', 'https://blog.example.com/']]);
  });
  // A page sent again in a later seq, as the extension sends it once its document's title is read.
  const retitled = await exportLog('retitled', { ...madeLog, pages: [{ ...madeLog.pages[0], title: made[0].request.url }, ...madeLog.pages, { ...madeLog.pages[0], title: 'Admin, read later' }] });
  check('pages: of a page given more than once, the last version counts, as a server keeps it', () => {
    assert.deepEqual(readWacz(retitled.bytes).pages.slice(1).map((p) => [p.id, p.title]), [['page_1', 'Admin, read later']]);
  });

  // --- what the page showed: snapshots and thumbnails --------------------------------
  // Blobs as a server keeps them, by digest; a snapshot's documents and parts,
  // in the resource layout, and screenshots, as the extension records them.
  const blobs = new Map();
  const asked = [];
  const put = (bytes) => {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    const digest = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    blobs.set(digest, buf);
    return { digest, bytes: buf.length };
  };
  const readBlob = async (digest, bytes) => {
    asked.push([digest, bytes]);
    return blobs.get(digest) ?? null;
  };
  const webp = (n) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16, n)]);
  const sheet = put('.big{background:url("../w/https/cdn.example.com/img/bg.png%3Fv=3")}');
  const canvas = put(webp(7));
  const card = put('<!DOCTYPE html><html><body><p>Pay with card</p><input data-nc-masked="card" value="••••••••"></body></html>');
  const snapHead = '<!DOCTYPE html><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=https://blog.example.com/admin/posts; t=1">';
  const topDoc = (words) =>
    put(
      `${snapHead}<html><head><title>Posts</title><link rel="stylesheet" href="../w/https/blog.example.com/assets/app.css%3Fv=2"><link rel="stylesheet" href="../b/${sheet.digest.slice(7)}.css"></head>` +
        `<body><h1>${words}</h1><a data-nc-href="https://blog.example.com/admin/posts/42">Spring update</a><img src="../w/https/blog.example.com/img/logo.png">` +
        `<canvas style="background-image:url(&quot;../b/${canvas.digest.slice(7)}.webp&quot;)"></canvas><iframe src="../s/${card.digest.slice(7)}"></iframe><style>h1{}</style></body></html>`,
    );
  const firstDoc = topDoc('All posts');
  const laterDoc = topDoc('Posts after the dialog');
  const shotA = put(webp(1));
  const shotB = put(webp(2));
  const shotC = put(webp(3));
  const snapPages = [
    { id: 'page_1', startedDateTime: new Date(T0).toISOString(), title: 'Posts' },
    { id: 'page_2', startedDateTime: new Date(T0 + 5000).toISOString(), title: 'Post 42' },
  ];
  const snapEntries = [
    entry(0, `${ORIGIN}/admin/posts`, { type: 'Document', mime: 'text/html', text: '<title>Posts</title>', headers: [ct('text/html')] }),
    entry(100, `${ORIGIN}/assets/app.css?v=2`, { type: 'Stylesheet', mime: 'text/css', text: 'h1{color:red}', headers: [ct('text/css')] }),
    { ...entry(5000, `${ORIGIN}/admin/posts/42`, { type: 'Document', mime: 'text/html', text: '<title>Post 42</title>', headers: [ct('text/html')] }), pageref: 'page_2' },
  ];
  const snapshotEvent = (id, t, reason, doc, page = 'page_1', url = `${ORIGIN}/admin/posts`) => ({
    id,
    kind: 'snapshot',
    t,
    tab: 3,
    top: true,
    url,
    page,
    reason,
    title: 'Posts',
    detail: {
      format: 'snapshot/1',
      doc: { mimeType: 'text/html', _blob: doc },
      frames: [{ path: [0], url: 'https://pay.example.test/card', doc: { mimeType: 'text/html', _blob: card } }],
      parts: [{ mimeType: 'text/css', _blob: sheet }, { mimeType: 'image/webp', encoding: 'base64', _blob: canvas }],
      resources: [{ url: `${ORIGIN}/assets/app.css?v=2`, mimeType: 'text/css', _blob: put('h1{color:red}') }],
    },
  });
  const shotEvent = (id, t, image, page = 'page_1', extra = {}) => ({ id, kind: 'screenshot', t, tab: 3, top: true, url: `${ORIGIN}/admin/posts`, page, reason: 'load', w: 1280, h: 800, detail: { image: { mimeType: 'image/webp', encoding: 'base64', _blob: image } }, ...extra });
  const snapEvents = [
    snapshotEvent('a.1', T0 + 1000, 'load', firstDoc),
    shotEvent('a.2', T0 + 1010, shotA),
    shotEvent('a.3', T0 + 900, shotB, 'page_1', { skipped: 'hidden', detail: undefined }),
    snapshotEvent('a.4', T0 + 3000, 'action', laterDoc),
    shotEvent('a.5', T0 + 3010, shotB),
    shotEvent('a.6', T0 + 6000, shotC, 'page_2', { url: `${ORIGIN}/admin/posts/42` }),
    { id: 'a.7', kind: 'snapshot', t: T0 + 7000, tab: 3, top: true, url: `${ORIGIN}/admin/posts/42`, page: 'page_2', reason: 'stop', skipped: 'timeout' },
  ];
  const masked = { id: '20261027-090000-shots', project: 'blog', label: 'shots', policy: { preset: 'full', maskCredentials: true } };
  const shotsLog = logOf(snapEntries, { pages: snapPages, events: snapEvents, capture: masked });
  const shots = await exportLog('snapshots', shotsLog, { blob: readBlob });
  const W = readWacz(shots.bytes);
  const resourceLinesOf = (w) => w.index.map(parseCdx).filter((l) => l.json.url.startsWith('urn:'));
  const resourceLines = resourceLinesOf(W);
  const resourceOf = (uri) => resourceLines.filter((l) => l.json.url === uri).map((l) => recordAt(W.warc, l));
  check('a DOM snapshot: a resource record of each of its documents at urn:netcapture:dom:<url>, of HTML, dated when it was taken', () => {
    const tops = resourceOf(`urn:netcapture:dom:${ORIGIN}/admin/posts`);
    assert.equal(tops.length, 2, 'both snapshots of the page, the one not taken left out');
    assert.deepEqual(tops.map((r) => r.headers.get('warc-date')).sort(), [new Date(T0 + 1000).toISOString(), new Date(T0 + 3000).toISOString()]);
    for (const r of tops) {
      assert.equal(r.headers.get('warc-type'), 'resource');
      assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(r.headers.get('warc-page-id'), 'page_1');
      assert.ok(digestsHold(r));
    }
    assert.equal(resourceOf('urn:netcapture:frame:0:https://pay.example.test/card').length, 2, "each snapshot's frame, at its path and URL");
    assert.equal(resourceLines.filter((l) => l.json.url.startsWith('urn:netcapture:dom:')).length, 2, 'only top documents at urn:netcapture:dom:');
    const line = resourceLines.find((l) => l.json.url === `urn:netcapture:dom:${ORIGIN}/admin/posts`);
    assert.deepEqual([line.json.mime, line.json.status, line.urlkey], ['text/html', '200', line.json.url]);
    assert.equal(shots.summary.snapshots, 2);
    assert.equal(shots.summary.snapshotDocs, 4);
  });
  const domHtml = resourceOf(`urn:netcapture:dom:${ORIGIN}/admin/posts`).find((r) => r.headers.get('warc-date') === new Date(T0 + 1000).toISOString()).block.toString('utf8');
  check("a DOM snapshot's resources are named by their absolute URLs again, its query back after ?, so that a replay tool answers them from the archive", () => {
    assert.ok(!domHtml.includes('../w/'), domHtml);
    assert.ok(domHtml.includes('href="https://blog.example.com/assets/app.css?v=2"'), domHtml);
    assert.ok(domHtml.includes('src="https://blog.example.com/img/logo.png"'), domHtml);
    // Links stay where the serializer moved them: nothing in the archive navigates.
    assert.ok(domHtml.includes('<a data-nc-href="https://blog.example.com/admin/posts/42">'), domHtml);
    assert.ok(domHtml.startsWith(snapHead.slice(0, 40)));
  });
  check("a DOM snapshot's parts are put back where they are named, as data: URLs, a stylesheet's own URLs absolute; its frames named by their documents' URNs", () => {
    const css = /href="data:text\/css;base64,([A-Za-z0-9+/=]+)"/.exec(domHtml);
    assert.ok(css, domHtml);
    assert.equal(Buffer.from(css[1], 'base64').toString('utf8'), '.big{background:url("https://cdn.example.com/img/bg.png?v=3")}');
    const image = /url\(&quot;data:image\/webp;base64,([A-Za-z0-9+/=]+)&quot;\)/.exec(domHtml);
    assert.ok(image, domHtml);
    assert.ok(Buffer.from(image[1], 'base64').equals(webp(7)));
    assert.ok(domHtml.includes('<iframe src="urn:netcapture:frame:0:https://pay.example.test/card"></iframe>'), domHtml);
    assert.ok(!domHtml.includes('../b/') && !domHtml.includes('../s/'), domHtml);
    const frame = resourceOf('urn:netcapture:frame:0:https://pay.example.test/card')[0].block.toString('utf8');
    assert.ok(frame.includes('value="••••••••"'), 'the frame as recorded, masked');
  });
  check("pages.jsonl: a page snapshotted has the text its latest snapshot showed, and the header says there is text", () => {
    assert.deepEqual(W.pages[0], { format: 'json-pages-1.0', id: 'pages', title: 'All Pages', hasText: true });
    const [first, second] = W.pages.slice(1);
    assert.equal(first.id, 'page_1');
    assert.equal(first.text, 'Posts after the dialog Spring update Pay with card');
    assert.equal(second.id, 'page_2');
    assert.equal(second.text, undefined, 'a page with no snapshot has no text');
    assert.equal(shots.summary.texts, 1);
  });
  // A stylesheet part of 4.2 MB, which as a data: URL alone is more than the 5,000,000 characters a document's text is read within.
  const bigSheet = put(`.x{content:"${'a'.repeat(4_200_000)}"}`);
  const bigDoc = put(`${snapHead}<html><head><title>Big</title><link rel="stylesheet" href="../b/${bigSheet.digest.slice(7)}.css"></head><body><h1>Visible heading words</h1></body></html>`);
  const bigEvent = { ...snapshotEvent('b.1', T0 + 1000, 'load', bigDoc), detail: { format: 'snapshot/1', doc: { mimeType: 'text/html', _blob: bigDoc }, parts: [{ mimeType: 'text/css', _blob: bigSheet }] } };
  const big = await exportLog('snapshot-big-part', logOf([snapEntries[0]], { pages: [snapPages[0]], events: [bigEvent], capture: masked }), { blob: readBlob });
  check("pages.jsonl: a page's text is read from its snapshot as recorded, before a large stylesheet part is put back in it as a data: URL", () => {
    const bigWacz = readWacz(big.bytes);
    const html = resourceLinesOf(bigWacz).map((l) => recordAt(bigWacz.warc, l).block.toString('utf8')).find((t) => t.includes('Visible heading words'));
    assert.ok(html && html.length > 5_000_000 && html.includes('href="data:text/css;base64,'), 'the record has the part put back');
    assert.equal(bigWacz.pages[1].text, 'Visible heading words');
    assert.equal(big.summary.texts, 1);
  });
  check('a page\'s first screenshot is its thumbnail, at urn:thumbnail:<url> as its page line names it, an image/webp of its bytes', () => {
    const thumbs = resourceLines.filter((l) => l.json.url.startsWith('urn:thumbnail:'));
    assert.deepEqual(thumbs.map((l) => l.json.url).sort(), [`urn:thumbnail:${W.pages[1].url}`, `urn:thumbnail:${W.pages[2].url}`].sort());
    const [one] = resourceOf(`urn:thumbnail:${ORIGIN}/admin/posts`);
    assert.ok(one.block.equals(webp(1)), 'the first taken, not the one skipped nor the later one');
    assert.equal(one.headers.get('content-type'), 'image/webp');
    assert.equal(one.headers.get('warc-date'), new Date(T0 + 1010).toISOString());
    assert.equal(one.headers.get('warc-page-id'), 'page_1');
    assert.ok(digestsHold(one));
    assert.deepEqual([shots.summary.thumbnails, shots.summary.screenshots], [2, 3]);
  });
  check('every blob is read by the size its reference says, and checked against its digest by the reader that gives it', () => {
    for (const [digest, bytes] of asked) assert.equal(blobs.get(digest)?.length, bytes, digest);
    assert.ok(asked.length >= 8);
  });
  check("the events are kept as recorded, their blobs as references, and the summary says what the archive holds of the page", () => {
    const written = W.files.get('netcapture/events.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(written.map((e) => e.id), snapEvents.map((e) => e.id));
    assert.equal(written[0].detail.doc._blob.digest, firstDoc.digest);
    const said = summaryLines(shots.summary, { out: 'x.wacz', secrets: 'strip', events: 'network' });
    assert.ok(said.includes('  extras     2 DOM snapshots (urn:netcapture:dom), the text of 1 page · 2 thumbnails'), said.join('\n'));
  });
  // From a local HAR, which holds no blob: nothing of the page, said.
  const noBlobs = await exportLog('snapshots-no-blobs', shotsLog);
  check('without blobs to read, as from a local HAR, no snapshot or thumbnail is written, the pages have no text, and the summary says why', () => {
    const w = readWacz(noBlobs.bytes);
    assert.equal(w.index.map(parseCdx).filter((l) => l.json.url.startsWith('urn:')).length, 0);
    assert.equal(w.pages[0].hasText, false);
    assert.deepEqual([noBlobs.summary.snapshotsUnread, noBlobs.summary.thumbnailsUnread], [2, 2]);
    const said = summaryLines(noBlobs.summary, { out: 'x.wacz', secrets: 'strip', events: 'network', unread: 'file' });
    assert.ok(said.includes('  extras     2 snapshots and 2 thumbnails not written: they are blobs of the server, which a HAR does not hold; export the capture by its id'), said.join('\n'));
  });
  // A blob the server lacks: a part is left where it was named, a frame keeps its path, the top document leaves the snapshot out.
  const gone = new Set([sheet.digest, card.digest, laterDoc.digest]);
  const partial = await exportLog('snapshots-partial', shotsLog, { blob: async (digest) => (gone.has(digest) ? null : blobs.get(digest) ?? null) });
  check("a blob the server lacks: a part or a frame's document stays as the snapshot named it, and a snapshot whose own document is gone is not written", () => {
    const w = readWacz(partial.bytes);
    const tops = w.index.map(parseCdx).filter((l) => l.json.url === `urn:netcapture:dom:${ORIGIN}/admin/posts`);
    assert.equal(tops.length, 1);
    const text = recordAt(w.warc, tops[0]).block.toString('utf8');
    assert.ok(text.includes(`href="../b/${sheet.digest.slice(7)}.css"`) && text.includes(`src="../s/${card.digest.slice(7)}"`), text);
    assert.ok(text.includes('data:image/webp;base64,'));
    assert.equal(partial.summary.snapshotsUnread, 1);
    assert.equal(w.pages[1].text, 'All posts Spring update');
  });
  // Recorded with Mask credentials off: what was typed is in the snapshots as it was typed.
  const unmaskedLog = { ...shotsLog, _capture: { ...masked, policy: { preset: 'full', maskCredentials: false } } };
  const unmaskedStrip = await exportLog('snapshots-unmasked', unmaskedLog, { blob: readBlob });
  const unmaskedKeep = await exportLog('snapshots-unmasked-keep', unmaskedLog, { blob: readBlob, secrets: 'keep' });
  check('--secrets strip leaves out the snapshots of a capture recorded with Mask credentials off, and keep writes them', () => {
    const strip = readWacz(unmaskedStrip.bytes);
    assert.equal(strip.index.map(parseCdx).filter((l) => /^urn:netcapture:(dom|frame):/.test(l.json.url)).length, 0);
    assert.equal(strip.pages[0].hasText, false);
    assert.equal(unmaskedStrip.summary.snapshotsLeftOut, 2);
    assert.ok(summaryLines(unmaskedStrip.summary, { out: 'x', secrets: 'strip', events: 'network' }).some((l) => l.includes('2 snapshots left out, recorded with Mask credentials off (--secrets keep includes them)')));
    // Screenshots are never masked, whatever the setting: thumbnails are written either way.
    assert.equal(unmaskedStrip.summary.thumbnails, 2);
    const keep = readWacz(unmaskedKeep.bytes);
    assert.equal(keep.index.map(parseCdx).filter((l) => /^urn:netcapture:(dom|frame):/.test(l.json.url)).length, 4);
  });

  // --- a large index ----------------------------------------------------------------
  const many = Array.from({ length: 2100 }, (_, i) => entry(i, `https://shop.example.com/item/${String(i).padStart(5, '0')}?q=${i % 7}`, { text: `{"i":${i}}`, headers: [ct('application/json')] }));
  const large = readWacz((await exportLog('large-index', logOf(many))).bytes);
  check('2,048 lines or more: index.cdx.gz in gzip blocks of 1,024 lines, and index.idx to find each', () => {
    assert.ok(!large.files.has('indexes/index.cdx'));
    const idx = large.files.get('indexes/index.idx').toString().trim().split('\n');
    assert.equal(idx[0], '!meta 0 {"format":"cdxj-gzip-1.0","filename":"index.cdx.gz"}');
    assert.equal(idx.length, 4);
    const gz = large.files.get('indexes/index.cdx.gz');
    const all = [];
    for (const [k, line] of idx.slice(1).entries()) {
      const { offset, length, digest } = JSON.parse(line.slice(line.indexOf(' {') + 1));
      const block = gz.subarray(offset, offset + length);
      assert.equal(digest, `sha256:${createHash('sha256').update(block).digest('hex')}`);
      const blockLines = zlib.gunzipSync(block).toString().trim().split('\n');
      assert.equal(blockLines.length, k < 2 ? 1024 : 52);
      assert.equal(line.slice(0, line.indexOf(' {')), blockLines[0].slice(0, blockLines[0].indexOf(' {')));
      all.push(...blockLines);
    }
    assert.equal(all.length, 2100);
    assert.deepEqual(all, large.index);
    assert.deepEqual(large.datapackage.resources.map((r) => r.name).slice(0, 3), ['data.warc.gz', 'index.cdx.gz', 'index.idx']);
  });

  // --- zip64 ------------------------------------------------------------------------
  const tiny = await exportLog('zip64', NETWORK.log, { zip64Limit: 1000 });
  const tinyTested = unzipTest(tiny.path);
  check('a WACZ whose offsets and sizes are written as zip64 reads back the same', () => {
    const w = readWacz(tiny.bytes);
    assert.ok(w.zip.zip64End);
    for (const [name, bytes] of w.files) if (name !== 'datapackage.json' && name !== 'datapackage-digest.json') assert.ok(bytes.equals(wacz.files.get(name)), name);
    if (tinyTested) assert.equal(tinyTested.status, 0, tinyTested.stdout + tinyTested.stderr);
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('wacz');
console.log(results.join('\n'));
