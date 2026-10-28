// WACZ export (cli/wacz.mjs), without a server: CRC-32 vectors; the ZIP
// read back by a reader of its own and by Info-ZIP's `unzip -t` when the
// machine has it, written in place and to a stream, and with zip64; each
// index line's offset and length a gzip member that holds one complete
// record, its digests right; the index sorted and keyed as warcio.js keys
// it, a POST's and a PUT's by the golden vectors warcio.js and wabac.js
// gave; the pages and their header line; why each entry left out was left
// out; a revalidated 304 written as the 200 it stands for; a live
// channel's segments joined and listed once; secret headers removed and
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
async function exportLog(name, log, { secrets, events, stream = false, zip64Limit, capture } = {}) {
  const path = join(dir, `export-${++fileSeq}.wacz`);
  let sink;
  let out = null;
  if (stream) {
    out = createWriteStream(path);
    sink = streamSink(out);
  } else {
    sink = await fileSink(path);
  }
  const writer = await createWaczWriter({ sink, capture: capture ?? log._capture ?? { id: 'made' }, secrets, events, software: 'netcapture test', created: CREATED, zip64Limit });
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
  const lines = wacz.index.map(parseCdx);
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
    assert.equal(wacz.records.length, lines.length * 2);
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
    assert.equal(by('websocket').length, 3, 'one line per channel, its segments joined');
    assert.equal(by('eventsource').length, 3);
    assert.match(by('websocket')[0].detail, /^2 segments, 3 frames$/);
    assert.equal(by('websocket')[0].url, 'ws://blog.example.test:8790/ws?quiet=1&feed=shop&token=walk-shop');
    assert.equal(by('websocket')[0].n, 9);
    assert.match(by('eventsource')[0].detail, /^2 segments, 3 frames$/);
    for (const s of skipped) assert.deepEqual(Object.keys(s), ['n', 'method', 'url', 'status', 'type', 'reason', 'detail']);
    assert.equal(skipped.length + lines.length, NETWORK.log.entries.length - 6, 'every entry once: the channels\' 12 entries as 6 lines');
    assert.deepEqual(network.summary.skippedBy, { binary: 3, ping: 3, websocket: 3, eventsource: 3 });
  });
  check('capture.json: the capture\'s metadata and policy, and what the export did', () => {
    const json = JSON.parse(wacz.files.get('netcapture/capture.json').toString());
    assert.equal(json.capture.id, '20261027-141752-shop-network');
    assert.equal(json.capture.policy.preset, 'network');
    assert.deepEqual(json.export, { software: 'netcapture test', created: '2026-10-27T15:00:00Z', secrets: 'strip', events: 'network', written: { pages: 5, responses: lines.length, skipped: skipped.length, events: 0, eventsLeftOut: 0 } });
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
