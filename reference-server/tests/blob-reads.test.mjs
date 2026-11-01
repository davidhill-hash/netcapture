// The blobs feature's reads, on a real server with filesystem storage: a
// blob served whole by view=blob; the references of an entry's
// response.content and request.postData put back in the HAR download and in
// view=entry, which a client of release 1.0 reads bodies from, and left as
// stored by view=entry&blobs=refs and the chunk views; index rows that say a
// body is a blob's; and view=search&blobs=on, which searches text blobs too,
// each once, at most 200 and 50 MB of them a request, only for entries that
// can still be rows:
//
//   GET /api/captures/<id>?project=<p>&view=blob&digest=sha256:<hex>
//   GET /api/captures/<id>?project=<p>&view=entry&n=<n>[&blobs=refs]
//   GET /api/captures/<id>?project=<p>&view=search&q=<q>&blobs=on
//
//   node reference-server/tests/blob-reads.test.mjs
//   node reference-server/tests/blob-reads.test.mjs <base-url> <data-dir>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes, with the feature listed,
// and as it starts, without it; and, when it has been built (`npm run
// build`), the application, the same way. Given the address of a running
// server that advertises the feature, and the directory it stores captures
// in (NETCAPTURE_DIR for the application), it tests that server instead,
// with the secret in NETCAPTURE_SECRET. No request removes a blob, so it
// then removes the files of the blobs it uploaded itself, which hold content
// unique to the run. CI runs it against the application.
//
// What is put back is a body's content as a text: the UTF-8 the blob holds,
// a byte order mark and characters cut across the pieces a blob is read in
// included, or its bytes in base64 when the body says it is base64 (a
// response's `encoding`, a request's `_encoding`); the reference keeps its
// `_blob`, and one to a blob the project lacks says `_blobMissing: true`.
// Events' references are never put back, and a chunk with no reference is
// spliced into the download as it is stored. The conformance suite checks
// what it can of this with blobs a run may leave on a server
// (cli/verify.mjs, "blobs"); this test adds blobs of every kind, and what
// these servers store on disk.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { applicationBuilt, startApplication, startReferenceServer, waitUp } from './helpers.mjs';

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
  console.error('usage: blob-reads.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const OTHER = 'blog';
const RUN = randomUUID();
const ID = `20261028T100000Z-blob-reads-${RUN.slice(0, 8)}`;
/** A capture of one entry a blob, more than one search reads. */
const MANY_ID = `20261028T100001Z-blob-cap-${RUN.slice(0, 8)}`;
/** A capture whose first entry matches inline, and whose others match by their blobs. */
const LIMIT_ID = `20261028T100003Z-blob-limit-${RUN.slice(0, 8)}`;
/** A capture of one entry whose body is inline, in base64. */
const B64_ID = `20261028T100005Z-blob-b64-${RUN.slice(0, 8)}`;
/** A capture whose blobs come to more than a search reads. */
const BYTES_ID = `20261028T100004Z-blob-bytes-${RUN.slice(0, 8)}`;
/** The size of each of its blobs: three fit in the 50 MB a search reads, and four do not. */
const LARGE = 15_000_000;
/** A capture in OTHER, through which a blob of PROJECT is not served. */
const OTHER_ID = `20261028T100002Z-blob-other-${RUN.slice(0, 8)}`;
/** The most text blobs one search reads. */
const SEARCHES = 200;

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const utf8 = (text) => Buffer.from(text, 'utf8');
/** `n` bytes that are no text, the same for every run but for the run's id at their start. */
function binary(n) {
  const out = Buffer.alloc(n);
  let block = createHash('sha256').update(RUN).digest();
  for (let at = 0; at < n; at += block.length) {
    block.copy(out, at);
    block = createHash('sha256').update(block).digest();
  }
  return out;
}

/** What each word of the long text spells, in mixed case, cut across the 64 KB and 16 KB pieces a blob is read in. */
const NEEDLE = 'Needle-Across-Pieces';
/** In a binary blob's bytes, which no search reads. */
const BASE64_NEEDLE = 'needle-in-base64';

// The blobs, each content unique to the run.
const TEXT = `{"run":"${RUN}","note":"café \u{1F600} \\ \"quoted\" \u0001\u001f\n\t  end"}`;
const BOM = `﻿<!doctype html><title>${RUN}</title>`;
const POST = `title=Spring+update&run=${RUN}&body=caf%C3%A9`;
// Its needle across byte 65536, where the 64 KB pieces of a file and the 16
// KB ones gunzip writes end; its characters of 3 and 4 bytes, in 9 bytes
// that repeat, cut across the pieces after it at every offset.
const LONG = (() => {
  const before = 'x'.repeat(65536 - 7);
  const filler = '€😀ab'.repeat(40_000);
  return `${before}${NEEDLE}${filler}${RUN}`;
})();
const BINARY = Buffer.concat([binary(100_000), Buffer.from(BASE64_NEEDLE)]); // 100,016 bytes: not a multiple of 3
const POSTED_BYTES = binary(4099);
const GZIP_FILE = gzipSync(utf8(`a body that is a gzip file ${RUN}`));
const EMPTY = Buffer.alloc(0);
/** A digest no one uploads. */
const MISSING = sha(utf8(`never uploaded ${RUN}`));

const BLOBS = {
  text: utf8(TEXT),
  bom: utf8(BOM),
  post: utf8(POST),
  long: utf8(LONG),
  binary: BINARY,
  posted: POSTED_BYTES,
  gzip: GZIP_FILE,
  empty: EMPTY,
};
const D = Object.fromEntries(Object.entries(BLOBS).map(([name, bytes]) => [name, sha(bytes)]));

function client(base) {
  const ingest = async (payload) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify(payload)),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const get = (path, { secret = SECRET } = {}) => fetch(`${base}${path}`, { headers: secret ? { 'x-netcapture-secret': secret } : {} });
  const json = async (path) => {
    const res = await get(path);
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const capture = (query, id = ID, project = PROJECT) => `/api/captures/${id}?project=${project}${query}`;
  return { ingest, get, json, capture };
}

/** A reference to blob `name` in a body of `mimeType`, with the members it is given. */
const ref = (name, extra = {}) => ({ size: BLOBS[name]?.length ?? 1, ...extra, _blob: { digest: name === 'missing' ? MISSING : D[name], bytes: BLOBS[name]?.length ?? 1 } });

const T0 = Date.UTC(2026, 9, 28, 10);
const entry = (n, { content = { size: 2, mimeType: 'application/json', text: '{}' }, postData, url = `https://shop.example.com/api/${n}`, extra = {} } = {}) => ({
  startedDateTime: new Date(T0 + n * 1000).toISOString(),
  time: 12,
  request: { method: postData ? 'POST' : 'GET', url, headers: [], ...(postData ? { postData } : {}) },
  response: { status: 200, headers: [], content },
  _resourceType: 'Fetch',
  ...extra,
});

// Seq 1: no `_blob` anywhere, spliced into the download as stored.
const SEQ1 = [entry(0, { content: { size: 13, mimeType: 'application/json', text: '{"plain":"é"}' } }), entry(1)];
// Seq 2: references of every kind, and what is not one.
const SEQ2 = [
  entry(2, { content: ref('text', { mimeType: 'application/json' }), postData: ref('post', { mimeType: 'application/x-www-form-urlencoded' }) }),
  entry(3, { content: ref('binary', { mimeType: 'image/png', encoding: 'base64' }) }),
  entry(4, { content: ref('long', { mimeType: 'text/html' }) }),
  entry(5, { content: ref('missing', { mimeType: 'application/json' }), postData: ref('posted', { mimeType: 'application/octet-stream', _encoding: 'base64' }) }),
  // Not a reference: a `_blob` next to a text.
  entry(6, { content: { size: 6, mimeType: 'text/plain', text: 'inline', _blob: { digest: D.text, bytes: 6 } } }),
  entry(7, { content: ref('empty', { mimeType: 'text/plain' }) }),
  entry(8, { content: ref('gzip', { mimeType: 'application/gzip', encoding: 'base64' }) }),
  entry(9, { content: ref('bom', { mimeType: 'text/html' }) }),
  // The same blob a second time, in an entry with a member named __proto__.
  JSON.parse(JSON.stringify(entry(10, { content: ref('text', { mimeType: 'application/json' }) })).replace('{', '{"__proto__":{"polluted":true},')),
  // Not a reference: a `_blob` without its length.
  entry(11, { content: { size: 1, mimeType: 'text/plain', _blob: { digest: D.text } } }),
];
// Seq 3: events whose details refer to blobs, never put back.
const EVENTS = [{ id: `${RUN}.1`, kind: 'snapshot', t: T0 + 20_000, tab: 1, detail: { doc: ref('text', { mimeType: 'text/html' }), parts: [{ sheet: ref('long') }] } }];
// Seq 4: a `_blob` where no reference is, on an entry itself, and none where
// one is: spliced as stored, though it holds the member's name.
const SEQ4 = [entry(12, { extra: { _blob: { digest: D.text, bytes: BLOBS.text.length } } })];

/** `entry` with the bodies it refers to put back, as a read with the feature gives it. */
function rehydrated(stored) {
  const copy = JSON.parse(JSON.stringify(stored));
  for (const [at, member] of [['request', 'postData'], ['response', 'content']]) {
    const holder = copy[at]?.[member];
    if (!holder || Object.hasOwn(holder, 'text') || !holder._blob || !Number.isInteger(holder._blob.bytes)) continue;
    const name = Object.keys(D).find((key) => D[key] === holder._blob.digest);
    if (!name) holder._blobMissing = true;
    else holder.text = holder.encoding === 'base64' || holder._encoding === 'base64' ? BLOBS[name].toString('base64') : BLOBS[name].toString('utf8');
  }
  return copy;
}

/** JSON with every object's members sorted, so that two values compare whatever the order of their members. */
const canonical = (value) =>
  JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));

/** Where a blob of `project` is stored under the data directory. */
const addressOf = (dir, project, digest) => join(dir, 'blobs', project, 'sha256', digest.slice(7, 9), digest.slice(7));

/** Every blob uploaded to `project` by this run, so that the run removes them, as no request does. */
const uploaded = new Set();

async function upload(api, project, name, bytes) {
  const asText = name !== 'binary' && name !== 'posted' && name !== 'gzip';
  const reply = await api.ingest({
    op: 'blob',
    captureId: ID,
    project,
    digest: sha(bytes),
    bytes: bytes.length,
    ...(asText ? { text: bytes.toString('utf8') } : { data: bytes.toString('base64') }),
  });
  uploaded.add(`${project}/${sha(bytes)}`);
  if (reply.status !== 200) throw new Error(`blob ${name}: ${reply.status} ${JSON.stringify(reply.body)}`);
}

async function removeUploaded(dir) {
  for (const at of uploaded) {
    const [project, digest] = at.split('/');
    const path = addressOf(dir, project, digest);
    await rm(path, { force: true });
    for (let parent = dirname(path); parent !== join(dir, 'blobs'); parent = dirname(parent)) await rmdir(parent).catch(() => {});
    await rmdir(join(dir, 'blobs', project, 'tmp')).catch(() => {});
    await rmdir(join(dir, 'blobs', project)).catch(() => {});
  }
  uploaded.clear();
  await rmdir(join(dir, 'blobs')).catch(() => {});
}

/** Sends the capture ID: its four seqs, and a finish. */
async function sendCapture(api, { events }) {
  await api.ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'blob reads' });
  const sent = [
    await api.ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: 1, entries: SEQ1, pages: [] }),
    await api.ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: 2, entries: SEQ2, pages: [] }),
    await api.ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: 3, entries: [], pages: [], ...(events ? { events: EVENTS } : {}) }),
    await api.ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: 4, entries: SEQ4, pages: [] }),
    await api.ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: SEQ1.length + SEQ2.length + SEQ4.length, chunks: 4 }),
  ];
  const refused = sent.filter((r) => r.status !== 200);
  if (refused.length) throw new Error(`the capture was not stored: ${JSON.stringify(refused)}`);
}

const ALL = [...SEQ1, ...SEQ2, ...SEQ4];
const N = (stored) => ALL.indexOf(stored);

/** The checks of a server that advertises the feature. */
async function featureChecks(label, base, dir, { events }) {
  const api = client(base);
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    check(`${label}: the handshake lists view=blob with the feature`, () => {
      assert.ok(caps.features?.includes('blobs'), JSON.stringify(caps.features));
      assert.ok(caps.views?.includes('blob'), JSON.stringify(caps.views));
    });
    for (const [name, bytes] of Object.entries(BLOBS)) await upload(api, PROJECT, name, bytes);
    await sendCapture(api, { events });

    // --- view=blob ------------------------------------------------------------------
    const served = {};
    for (const name of Object.keys(BLOBS)) {
      const res = await api.get(api.capture(`&view=blob&digest=${D[name]}`));
      served[name] = { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    }
    check(`${label}: view=blob gives each blob's bytes as uploaded: text, binary, a gzip file (one layer unpacked of what is stored), and no bytes`, () => {
      for (const [name, bytes] of Object.entries(BLOBS)) {
        assert.equal(served[name].status, 200, `${name}: ${served[name].status} ${served[name].bytes.toString().slice(0, 100)}`);
        assert.ok(served[name].bytes.equals(bytes), `${name}: ${served[name].bytes.length} bytes, not the ${bytes.length} uploaded`);
      }
    });
    const h = served.text.headers;
    check(`${label}: with octet-stream, nosniff, attachment, a sandbox policy, no-store, Repr-Digest and the protocol's header`, () => {
      assert.equal(h.get('content-type'), 'application/octet-stream');
      assert.equal(h.get('x-content-type-options'), 'nosniff');
      assert.match(h.get('content-disposition') ?? '', /^attachment\b/);
      assert.match(h.get('content-security-policy') ?? '', /(^|[;,]\s*)sandbox\s*(;|,|$)/);
      assert.match(h.get('content-security-policy') ?? '', /default-src 'none'/);
      assert.equal(h.get('cache-control'), 'no-store');
      assert.equal(h.get('repr-digest'), `sha-256=:${createHash('sha256').update(BLOBS.text).digest('base64')}:`);
      assert.equal(h.get('x-netcapture-protocol'), '1');
      assert.equal(served.empty.headers.get('repr-digest'), `sha-256=:${createHash('sha256').update(EMPTY).digest('base64')}:`);
    });

    // A file of no bytes at the address of a blob that has some, as a crash can leave one.
    const crashed = sha(utf8(`left empty ${RUN}`));
    await mkdir(dirname(addressOf(dir, PROJECT, crashed)), { recursive: true });
    await writeFile(addressOf(dir, PROJECT, crashed), '');
    uploaded.add(`${PROJECT}/${crashed}`);
    await api.ingest({ op: 'start', captureId: OTHER_ID, project: OTHER, label: 'other' });
    const refusals = {
      'no digest': await api.get(api.capture('&view=blob')),
      'a digest in capitals': await api.get(api.capture(`&view=blob&digest=${D.text.toUpperCase()}`)),
      'a digest without its prefix': await api.get(api.capture(`&view=blob&digest=${D.text.slice(7)}`)),
      'a short digest': await api.get(api.capture('&view=blob&digest=sha256:abc')),
      'a blob the project lacks': await api.get(api.capture(`&view=blob&digest=${MISSING}`)),
      'a file of no bytes at a blob that has some': await api.get(api.capture(`&view=blob&digest=${crashed}`)),
      "another project's capture": await api.get(api.capture(`&view=blob&digest=${D.text}`, OTHER_ID, OTHER)),
      'a capture that does not exist': await api.get(api.capture(`&view=blob&digest=${D.text}`, `${ID}-none`)),
      'no secret': await api.get(api.capture(`&view=blob&digest=${D.text}`), { secret: null }),
    };
    const statuses = Object.fromEntries(await Promise.all(Object.entries(refusals).map(async ([what, res]) => [what, [res.status, (await res.json().catch(() => ({}))).error !== undefined]])));
    check(`${label}: view=blob refuses a digest that is not one with 400, is 404 for a blob the project lacks, in a capture of another project or none, and 401 without the secret`, () =>
      assert.deepEqual(statuses, {
        'no digest': [400, true],
        'a digest in capitals': [400, true],
        'a digest without its prefix': [400, true],
        'a short digest': [400, true],
        'a blob the project lacks': [404, true],
        'a file of no bytes at a blob that has some': [404, true],
        "another project's capture": [404, true],
        'a capture that does not exist': [404, true],
        'no secret': [401, true],
      }));

    // --- the download -------------------------------------------------------------------
    const download = await api.json(api.capture(''));
    const har = JSON.parse(download.text);
    const got = har.log.entries;
    check(`${label}: the download puts back every reference's content, as UTF-8 text or as base64, keeps _blob, and says _blobMissing for a blob the project lacks`, () => {
      assert.equal(download.status, 200);
      assert.equal(got.length, ALL.length);
      for (const [i, stored] of ALL.entries()) assert.equal(canonical(got[i]), canonical(rehydrated(stored)), `entry ${i}: ${JSON.stringify(got[i]).slice(0, 300)}`);
    });
    check(`${label}: characters cut across the pieces a blob is read in, and a byte order mark, come back whole`, () => {
      assert.equal(got[N(SEQ2[2])].response.content.text, LONG);
      assert.equal(got[N(SEQ2[7])].response.content.text, BOM);
    });
    check(`${label}: a member named __proto__ stays a member`, () => assert.deepEqual(Object.getOwnPropertyDescriptor(got[N(SEQ2[8])], '__proto__')?.value, { polluted: true }));
    check(`${label}: a chunk with no reference is spliced into the download as it is stored, a _blob elsewhere in it or not`, () => {
      assert.ok(download.text.includes(JSON.stringify(SEQ1).slice(1, -1)), 'seq 1 is not in the download as stored');
      assert.ok(download.text.includes(JSON.stringify(SEQ4).slice(1, -1)), 'seq 4 is not in the download as stored');
    });
    if (events) {
      check(`${label}: events' references stay references in the download's _events`, () => assert.equal(canonical(har.log._events), canonical(EVENTS)));
    }

    // --- view=entry ---------------------------------------------------------------------
    const entries = [];
    const refs = [];
    for (const stored of SEQ2) {
      entries.push(JSON.parse((await api.json(api.capture(`&view=entry&n=${N(stored)}`))).text));
      refs.push(JSON.parse((await api.json(api.capture(`&view=entry&n=${N(stored)}&blobs=refs`))).text));
    }
    check(`${label}: view=entry puts back what the download does`, () => {
      for (const [i, stored] of SEQ2.entries()) {
        assert.equal(entries[i].n, N(stored));
        assert.equal(entries[i].capture, ID);
        assert.equal(canonical(entries[i].entry), canonical(rehydrated(stored)), `entry ${N(stored)}`);
      }
    });
    check(`${label}: and with blobs=refs, gives the entry as stored`, () => {
      for (const [i, stored] of SEQ2.entries()) assert.equal(canonical(refs[i]), canonical({ capture: ID, n: N(stored), entry: stored }), `entry ${N(stored)}`);
    });
    const chunk = JSON.parse((await api.json(api.capture('&view=chunk&seq=2'))).text);
    check(`${label}: view=chunk gives references as stored`, () => assert.equal(canonical(chunk.entries), canonical(SEQ2)));

    // --- index rows ---------------------------------------------------------------------
    const index = JSON.parse((await api.json(api.capture('&view=index'))).text);
    const row = (stored) => index.entries[N(stored)];
    check(`${label}: index rows say a body a blob holds is there, and blob: true, and nothing of its content`, () => {
      assert.deepEqual([row(SEQ2[0]).hasBody, row(SEQ2[0]).posted, row(SEQ2[0]).blob], [true, true, true]);
      assert.deepEqual([row(SEQ2[1]).hasBody, row(SEQ2[1]).posted, row(SEQ2[1]).blob], [true, false, true]);
      assert.deepEqual([row(SEQ2[3]).hasBody, row(SEQ2[3]).posted, row(SEQ2[3]).blob], [true, true, true]);
      for (const stored of [SEQ1[0], SEQ2[4], SEQ2[9], SEQ4[0]]) assert.equal('blob' in row(stored), false, JSON.stringify(row(stored)));
      assert.equal(row(SEQ2[9]).hasBody, false, 'a malformed _blob is no body');
      assert.ok(!JSON.stringify(index).includes(RUN), 'no blob content in the index');
    });

    // --- search -------------------------------------------------------------------------
    const search = async (query) => JSON.parse((await api.json(api.capture(`&view=search&${query}`))).text);
    const without = await search(`q=${NEEDLE.toLowerCase()}`);
    const withBlobs = await search(`q=${NEEDLE.toUpperCase()}&blobs=on`);
    const inBody = await search(`q=${NEEDLE.toLowerCase()}&blobs=on&in=body`);
    const inUrl = await search(`q=${NEEDLE.toLowerCase()}&blobs=on&in=url`);
    const base64 = await search(`q=${BASE64_NEEDLE}&blobs=on`);
    const inline = await search(`q=plain&blobs=on`);
    check(`${label}: search reads no blob without blobs=on`, () => {
      assert.deepEqual(without.entries.map((r) => r.n), []);
      assert.equal('blobsSearched' in without, false, JSON.stringify(without));
    });
    check(`${label}: with blobs=on it finds text inside a blob, whatever its case, across the pieces it is read in`, () => {
      assert.deepEqual(withBlobs.entries.map((r) => r.n), [N(SEQ2[2])]);
      assert.deepEqual(inBody.entries.map((r) => r.n), [N(SEQ2[2])]);
    });
    check(`${label}: reading each text blob once, a blob the project lacks counted as skipped, and no base64 body`, () => {
      // text (twice), post, long, empty, bom; missing skipped; binary, posted and gzip not read.
      assert.deepEqual([withBlobs.blobsSearched, withBlobs.blobsSkipped], [5, 1]);
      assert.deepEqual(base64.entries, []);
    });
    check(`${label}: with in=url it reads none`, () => assert.deepEqual([inUrl.entries.length, inUrl.blobsSearched, inUrl.blobsSkipped], [0, 0, 0]));
    check(`${label}: inline bodies are searched as before`, () => assert.deepEqual(inline.entries.map((r) => r.n), [N(SEQ1[0])]));

    // An inline body in base64 is searched as its text, as release 1.0
    // searched it, blobs=on or not; only a blob in base64 is not.
    const encoded = Buffer.from(`inline base64 ${RUN}`).toString('base64');
    const piece = encoded.slice(4, 16);
    await api.ingest({ op: 'start', captureId: B64_ID, project: PROJECT, label: 'base64' });
    await api.ingest({ op: 'chunk', captureId: B64_ID, project: PROJECT, seq: 1, entries: [entry(0, { content: { size: 20, mimeType: 'application/octet-stream', encoding: 'base64', text: encoded } })], pages: [] });
    const b64Plain = JSON.parse((await api.json(api.capture(`&view=search&q=${encodeURIComponent(piece)}&in=body`, B64_ID))).text);
    const b64Blobs = JSON.parse((await api.json(api.capture(`&view=search&q=${encodeURIComponent(piece)}&in=body&blobs=on`, B64_ID))).text);
    check(`${label}: an inline body in base64 is searched as its text, blobs=on or not, as in 1.0`, () => assert.deepEqual([b64Plain.hits, b64Blobs.hits], [1, 1]));

    // At most 200 blobs a search: 201 entries, each with a blob of its own.
    const tiny = Array.from({ length: SEARCHES + 1 }, (_, i) => utf8(`tiny ${i} ${RUN}`));
    for (const [i, bytes] of tiny.entries()) await upload(api, PROJECT, `tiny ${i}`, bytes);
    await api.ingest({ op: 'start', captureId: MANY_ID, project: PROJECT, label: 'many' });
    const many = tiny.map((bytes, i) => entry(i, { content: { size: bytes.length, mimeType: 'text/plain', _blob: { digest: sha(bytes), bytes: bytes.length } } }));
    await api.ingest({ op: 'chunk', captureId: MANY_ID, project: PROJECT, seq: 1, entries: many, pages: [] });
    const capped = JSON.parse((await api.json(api.capture(`&view=search&q=${RUN}&blobs=on&limit=500`, MANY_ID))).text);
    const first = JSON.parse((await api.json(api.capture(`&view=search&q=${encodeURIComponent(`tiny 0 ${RUN}`)}&blobs=on`, MANY_ID))).text);
    check(`${label}: a search reads at most 200 blobs, and counts the others as skipped`, () => {
      assert.deepEqual([capped.blobsSearched, capped.blobsSkipped, capped.hits, capped.scanned], [SEARCHES, 1, SEARCHES, SEARCHES + 1]);
      assert.deepEqual(first.entries.map((r) => r.n), [0]);
    });

    // Blobs are read only for entries that can still be rows: an entry
    // whose URL matches, then entries whose blobs all hold the needle.
    await api.ingest({ op: 'start', captureId: LIMIT_ID, project: PROJECT, label: 'limit' });
    const limited = [entry(0, { url: `https://shop.example.com/api/${RUN}` }), ...tiny.slice(0, 20).map((bytes, i) => entry(i + 1, { content: { size: bytes.length, mimeType: 'text/plain', _blob: { digest: sha(bytes), bytes: bytes.length } } }))];
    await api.ingest({ op: 'chunk', captureId: LIMIT_ID, project: PROJECT, seq: 1, entries: limited, pages: [] });
    const one = JSON.parse((await api.json(api.capture(`&view=search&q=${RUN}&blobs=on&limit=1`, LIMIT_ID))).text);
    const three = JSON.parse((await api.json(api.capture(`&view=search&q=${RUN}&blobs=on&limit=3`, LIMIT_ID))).text);
    check(`${label}: a search whose inline matches fill its limit reads no blob`, () =>
      assert.deepEqual([one.hits, one.entries.map((r) => r.n), one.blobsSearched, one.blobsSkipped, one.scanned], [1, [0], 0, 0, 21]));
    check(`${label}: and one that blobs fill reads those of the entries up to the limit, and no more than a few read ahead`, () => {
      assert.deepEqual([three.hits, three.entries.map((r) => r.n), three.scanned], [3, [0, 1, 2], 21]);
      assert.ok(three.blobsSearched >= 2 && three.blobsSearched <= 2 + 2 * 3, `${three.blobsSearched} blobs searched`);
    });

    // At most 50 MB of blobs a search, by what their references say, and
    // no blob read further than its reference says: a reference that says
    // the long text holds no bytes, then four of 15 MB, of which three fit.
    // Once a server, as they are large.
    if (events) {
      const large = Array.from({ length: 4 }, (_, i) => utf8(`${'x'.repeat(LARGE - 48)}${`large ${i} ${RUN}`.padStart(48, ' ')}`));
      for (const [i, bytes] of large.entries()) await upload(api, PROJECT, `large ${i}`, bytes);
      await api.ingest({ op: 'start', captureId: BYTES_ID, project: PROJECT, label: 'bytes' });
      const says = (bytes, n, said = bytes.length) => entry(n, { content: { size: bytes.length, mimeType: 'text/plain', _blob: { digest: sha(bytes), bytes: said } } });
      await api.ingest({ op: 'chunk', captureId: BYTES_ID, project: PROJECT, seq: 1, entries: [says(BLOBS.long, 0, 0), ...large.map((bytes, i) => says(bytes, i + 1))], pages: [] });
      const budget = JSON.parse((await api.json(api.capture(`&view=search&q=${RUN}&blobs=on`, BYTES_ID))).text);
      check(`${label}: a search reads at most 50 MB of blobs, by what their references say, and skips the rest`, () => {
        assert.equal(large[0].length, LARGE);
        assert.deepEqual([budget.hits, budget.entries.map((r) => r.n), budget.blobsSearched, budget.blobsSkipped], [3, [1, 2, 3], 3, 2]);
      });
      check(`${label}: and a blob that holds more than its reference says is skipped, not searched`, () => assert.equal(budget.entries.some((r) => r.n === 0), false));
    }
  } finally {
    for (const [project, id] of [[PROJECT, ID], [PROJECT, MANY_ID], [PROJECT, LIMIT_ID], [PROJECT, BYTES_ID], [PROJECT, B64_ID], [OTHER, OTHER_ID]]) {
      await fetch(`${base}/api/captures?id=${id}&project=${project}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
    }
    await removeUploaded(dir);
  }
}

/**
 * The checks of a server that implements the feature and does not list it,
 * with blob files stored by hand at their addresses: it behaves as a server
 * without the feature, whose reads give a `_blob` as any member.
 */
async function offChecks(label, base, dir) {
  const api = client(base);
  try {
    for (const [name, bytes] of Object.entries(BLOBS)) {
      await mkdir(dirname(addressOf(dir, PROJECT, D[name])), { recursive: true });
      await writeFile(addressOf(dir, PROJECT, D[name]), bytes);
      uploaded.add(`${PROJECT}/${D[name]}`);
    }
    await sendCapture(api, { events: false });
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    const har = JSON.parse((await api.json(api.capture(''))).text);
    const one = JSON.parse((await api.json(api.capture(`&view=entry&n=${N(SEQ2[0])}`))).text);
    const index = JSON.parse((await api.json(api.capture('&view=index'))).text);
    const search = JSON.parse((await api.json(api.capture(`&view=search&q=${NEEDLE}&blobs=on`))).text);
    const asBlob = await api.get(api.capture(`&view=blob&digest=${D.text}`));
    const blobBody = await asBlob.text();
    check(`${label}: the handshake lists no view=blob`, () => assert.equal(caps.views.includes('blob'), false, JSON.stringify(caps.views)));
    check(`${label}: the download and view=entry give references as stored`, () => {
      assert.equal(canonical(har.log.entries), canonical(ALL));
      assert.equal(canonical(one.entry), canonical(SEQ2[0]));
    });
    check(`${label}: index rows say no body of a reference, and have no blob`, () => {
      const row = index.entries[N(SEQ2[0])];
      assert.deepEqual([row.hasBody, row.posted, 'blob' in row], [false, false, false]);
    });
    check(`${label}: search reads no blob, blobs=on or not`, () => {
      assert.deepEqual(search.entries, []);
      assert.equal('blobsSearched' in search, false);
    });
    check(`${label}: view=blob is a view it does not know, answered with the HAR download`, () => {
      assert.equal(asBlob.status, 200);
      assert.match(asBlob.headers.get('content-disposition') ?? '', /\.har"/);
      assert.ok(JSON.parse(blobBody).log, blobBody.slice(0, 100));
    });
  } finally {
    await fetch(`${base}/api/captures?id=${ID}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
    await removeUploaded(dir);
  }
}

try {
  if (given) {
    const base = given.replace(/\/+$/, '');
    await waitUp(base);
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    await featureChecks(given, base, givenDir, { events: caps.features.includes('events') });
  } else {
    const listed = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
    for (const [label, env, events] of [
      ['reference server', listed, true],
      ['reference server, blobs without events', { NETCAPTURE_FEATURES: 'blobs' }, false],
    ]) {
      const server = await startReferenceServer({ secret: SECRET, env, name: 'netcapture-blob-reads-' });
      try {
        await featureChecks(label, server.base, server.dir, { events });
        // The snapshot viewer is the application's, and no part of the protocol.
        const caps = await (await fetch(`${server.base}/api/ingest`)).json();
        const token = await fetch(`${server.base}/view-token?project=blog&id=x&seq=1&event=e1`, { headers: { 'x-netcapture-secret': SECRET } });
        const view = await fetch(`${server.base}/view/a.b/s/${'0'.repeat(64)}`);
        check(`${label}: it has no snapshot viewer: /view-token and /view are 404, and the handshake names no viewOrigin`, () => {
          assert.equal(token.status, 404);
          assert.equal(view.status, 404);
          assert.equal('viewOrigin' in caps, false);
        });
      } finally {
        await server.stop();
      }
    }
    const off = await startReferenceServer({ secret: SECRET, name: 'netcapture-blob-reads-' });
    try {
      await offChecks('reference server, NETCAPTURE_FEATURES unset', off.base, off.dir);
    } finally {
      await off.stop();
    }
    if (applicationBuilt()) {
      const app = await startApplication({ secret: SECRET, env: listed, name: 'netcapture-blob-reads-app-' });
      try {
        await featureChecks('application', app.base, app.dir, { events: true });
      } finally {
        await app.stop();
      }
      const appOff = await startApplication({ secret: SECRET, name: 'netcapture-blob-reads-app-' });
      try {
        await offChecks('application, NETCAPTURE_FEATURES unset', appOff.base, appOff.dir);
      } finally {
        await appOff.stop();
      }
    } else {
      results.push('  skip the application: it is not built (npm run build)');
    }
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
}

console.log(`blob reads (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
