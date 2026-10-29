// The blobs feature, on a real server with filesystem storage. A client asks
// which of a list of SHA-256 digests a project lacks (`have`), and uploads
// each missing one once (`blob`), as text or as base64 data. The server
// checks the bytes against the length and the digest they claim before it
// stores them, and stores them at their address, beside the captures, never
// under one. A chunk's entries and events then refer to blobs, and the
// server keeps the digests each seq references, which a chunk's reply counts:
//
//   <data>/blobs/<project>/sha256/<hh>/<hex>
//   <data>/blobs/<project>/tmp/<random>        while one is being written
//   <data>/captures/<project>/<id>/refs/<seq>/<hex>.json
//                                              one for each set of references
//                                              the seq is sent with
//
//   node reference-server/tests/blobs.test.mjs
//   node reference-server/tests/blobs.test.mjs <base-url> <data-dir>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes, with the feature listed and
// once for each NETCAPTURE_FEATURES setting below; and, when it has been built
// (`npm run build`), the application, the same way. Both list blobs only when
// NETCAPTURE_FEATURES names them: they do not read blobs back yet. Given the
// address of a running server that advertises the feature, and the directory
// it stores captures in (NETCAPTURE_DIR for the application), it tests that
// server instead, with the secret in NETCAPTURE_SECRET. No request removes a
// blob, so it then removes the files of the blobs it uploaded itself, which
// hold content unique to the run. CI runs it against the application.
//
// The conformance suite checks what it can of every server with the feature
// without leaving a blob behind (cli/verify.mjs, "blobs"). This test adds the
// uploads themselves, and what these servers store on disk: where, in what
// form, written whole, and per project, and the refs files, added to when a
// seq is sent again, never replaced, and removed with their capture.
// write-race.test.mjs checks the refs of two uploads of one seq that overlap.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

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
  console.error('usage: blobs.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
/** The servers this test starts accept chunks of up to this many bytes, so that a request over it is small to build. */
const LIMIT = 1_000_000;
const PROJECT = 'acme-shop';
const OTHER = 'blog';
/** Never started: blobs need no capture. */
const ID = '20261028T000000Z-blobs';
/** Sent chunks that reference blobs. */
const REFS_ID = '20261028T000001Z-blobs-refs';
/** In every blob's content, so that no two runs, and no real data, share a digest. */
const RUN = randomUUID();

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const gzipped = (bytes) => bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

/** Content a page might send, unique to the run. */
const TEXT = `{"run":"${RUN}","note":"café \u{1F600}","items":[${'1,'.repeat(2000)}0]}`;
/** Bytes that are not UTF-8. */
const BINARY = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]), Buffer.from(RUN)]);
/** A body that is itself a gzip file. */
const GZIP_FILE = gzipSync(Buffer.from(`a gzip file ${RUN}`));

function client(base) {
  const ingest = async (payload, { raw = false } = {}) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(raw ? payload : JSON.stringify(payload)),
    });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
  const read = async (path) => {
    const res = await fetch(`${base}${path}`, { headers: { 'x-netcapture-secret': SECRET } });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const have = (digests, project = PROJECT) => ingest({ op: 'have', captureId: ID, project, digests });
  const blob = (fields, project = PROJECT) => ingest({ op: 'blob', captureId: ID, project, ...fields });
  const text = (value, project) => {
    const bytes = Buffer.from(value, 'utf8');
    return blob({ digest: sha(bytes), bytes: bytes.length, text: value }, project);
  };
  const data = (bytes, project) => blob({ digest: sha(bytes), bytes: bytes.length, data: Buffer.from(bytes).toString('base64') }, project);
  return { ingest, read, have, blob, text, data };
}

/** Where a blob of `project` is stored under the data directory. */
const addressOf = (dir, project, digest) => join(dir, 'blobs', project, 'sha256', digest.slice(7, 9), digest.slice(7));

/** Every file under `root`, relative to it; [] for a directory that does not exist. */
async function filesUnder(root) {
  return (await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((item) => item.isFile())
    .map((item) => relative(root, join(item.parentPath, item.name)))
    .sort();
}

/** The checks of a server that advertises the feature. `textAtRest` is the form it stores a text blob in. */
async function featureChecks(label, base, dir, { textAtRest, limit }) {
  const api = client(base);
  const uploaded = new Set();
  const capturesBefore = await filesUnder(join(dir, 'captures'));
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    check(`${label}: the handshake lists the blobs feature`, () => assert.ok(caps.features?.includes('blobs'), JSON.stringify(caps.features)));

    // --- have --------------------------------------------------------------------
    const [a, b, c] = ['a', 'b', 'c'].map((x) => sha(Buffer.from(`${x} ${RUN}`)));
    const unknown = await api.have([b, a, b, c]);
    const none = await api.have([]);
    check(`${label}: have reports unknown digests as missing, each once, in the order given`, () => {
      assert.equal(unknown.status, 200, JSON.stringify(unknown.body));
      assert.deepEqual(unknown.body, { ok: true, missing: [b, a, c] });
      assert.deepEqual(none.body, { ok: true, missing: [] });
    });
    const longest = Array.from({ length: 100 }, (_, i) => sha(Buffer.from(`${i} ${RUN}`)));
    const full = await api.have(longest);
    const refusedHave = [];
    for (const digests of [[...longest, a], [a, 'sha256:abc'], [a.toUpperCase()], [null], a, undefined, { 0: a }]) {
      const res = await api.have(digests);
      if (res.status !== 400 || typeof res.body?.error !== 'string') refusedHave.push(`${JSON.stringify(digests)?.slice(0, 60)}: ${res.status}`);
    }
    check(`${label}: have takes 100 digests, and refuses more, or a list that is not one of digests, with 400`, () => {
      assert.deepEqual(full.body, { ok: true, missing: longest });
      assert.deepEqual(refusedHave, []);
    });

    // --- blob --------------------------------------------------------------------
    const textBytes = Buffer.from(TEXT, 'utf8');
    const textDigest = sha(textBytes);
    const sentText = await api.text(TEXT);
    uploaded.add(`${PROJECT}/${textDigest}`);
    const afterText = await api.have([textDigest, a]);
    check(`${label}: a text blob uploads, and have stops reporting it`, () => {
      assert.equal(sentText.status, 200, JSON.stringify(sentText.body));
      assert.deepEqual(sentText.body, { ok: true, digest: textDigest, bytes: textBytes.length });
      assert.deepEqual(afterText.body, { ok: true, missing: [a] });
    });
    const storedText = await readFile(addressOf(dir, PROJECT, textDigest));
    check(`${label}: it is stored at blobs/<project>/sha256/<hh>/<hex>, ${textAtRest === 'gzip' ? 'gzipped' : 'as it is'}`, () => {
      assert.equal(gzipped(storedText), textAtRest === 'gzip');
      assert.deepEqual(textAtRest === 'gzip' ? gunzipSync(storedText) : storedText, textBytes);
    });

    const binaryDigest = sha(BINARY);
    const sentBinary = await api.data(BINARY);
    uploaded.add(`${PROJECT}/${binaryDigest}`);
    const storedBinary = await readFile(addressOf(dir, PROJECT, binaryDigest));
    check(`${label}: a binary blob uploads as base64 data, and is stored as its bytes`, () => {
      assert.deepEqual(sentBinary.body, { ok: true, digest: binaryDigest, bytes: BINARY.length });
      assert.deepEqual(storedBinary, BINARY);
    });

    const gzipDigest = sha(GZIP_FILE);
    const sentGzip = await api.data(GZIP_FILE);
    uploaded.add(`${PROJECT}/${gzipDigest}`);
    const storedGzip = await readFile(addressOf(dir, PROJECT, gzipDigest));
    check(`${label}: a blob that is itself a gzip file is stored gzipped, so that reading it back unpacks one layer and gives the file`, () => {
      assert.equal(sentGzip.status, 200, JSON.stringify(sentGzip.body));
      assert.deepEqual(gunzipSync(storedGzip), GZIP_FILE);
    });

    const empty = sha(Buffer.alloc(0));
    const sentEmpty = await api.text('');
    uploaded.add(`${PROJECT}/${empty}`);
    const sentEmptyData = await api.data(Buffer.alloc(0));
    const haveEmpty = await api.have([empty]);
    check(`${label}: an empty blob uploads, as text or as data, and have then finds it`, () => {
      assert.deepEqual(sentEmpty.body, { ok: true, digest: empty, bytes: 0 });
      assert.deepEqual(sentEmptyData.body, { ok: true, digest: empty, bytes: 0 });
      assert.deepEqual(haveEmpty.body, { ok: true, missing: [] });
    });

    // A file left empty at a blob's address, as a crash can leave one on a
    // filesystem that wrote the rename before the data. No blob but the
    // empty one is stored as no bytes, in either form at rest, so it is
    // missing: reported present, no client would ever upload it again.
    const crashed = Buffer.from(`left empty by a crash ${RUN}`);
    const crashedDigest = sha(crashed);
    const crashedAt = addressOf(dir, PROJECT, crashedDigest);
    await mkdir(dirname(crashedAt), { recursive: true });
    await writeFile(crashedAt, '');
    uploaded.add(`${PROJECT}/${crashedDigest}`);
    const emptyFile = await api.have([crashedDigest]);
    const resent = await api.data(crashed);
    const healed = await readFile(crashedAt);
    const afterResend = await api.have([crashedDigest]);
    check(`${label}: a file of no bytes at the address of a blob that has some is missing, and an upload replaces it`, () => {
      assert.deepEqual(emptyFile.body, { ok: true, missing: [crashedDigest] });
      assert.equal(resent.status, 200, JSON.stringify(resent.body));
      assert.deepEqual(healed, crashed);
      assert.deepEqual(afterResend.body, { ok: true, missing: [] });
    });

    const again = await api.text(TEXT);
    const againData = await api.data(textBytes);
    check(`${label}: a repeated upload returns 200, whether as text or as data`, () => {
      assert.deepEqual(again.body, { ok: true, digest: textDigest, bytes: textBytes.length });
      assert.deepEqual(againData.body, { ok: true, digest: textDigest, bytes: textBytes.length });
    });

    // Refused, each for one reason. The digest claimed by the mismatch is of
    // content no one uploads.
    const claimed = sha(Buffer.from(`never uploaded ${RUN}`));
    const refusals = [
      ['a digest mismatch', { digest: claimed, bytes: textBytes.length, text: TEXT }],
      ['a length mismatch', { digest: textDigest, bytes: textBytes.length + 1, text: TEXT }],
      ['a length in characters', { digest: textDigest, bytes: TEXT.length, text: TEXT }],
      ['a malformed digest', { digest: textDigest.toUpperCase(), bytes: textBytes.length, text: TEXT }],
      ['a digest without its prefix', { digest: textDigest.slice(7), bytes: textBytes.length, text: TEXT }],
      ['no digest', { bytes: textBytes.length, text: TEXT }],
      ['a length that is not a number', { digest: textDigest, bytes: String(textBytes.length), text: TEXT }],
      ['text and data together', { digest: textDigest, bytes: textBytes.length, text: TEXT, data: textBytes.toString('base64') }],
      ['neither text nor data', { digest: textDigest, bytes: textBytes.length }],
      ['text that is not a string', { digest: textDigest, bytes: textBytes.length, text: [TEXT] }],
      ['data that is not base64', { digest: binaryDigest, bytes: BINARY.length, data: `${BINARY.toString('base64').slice(0, 4)}\n${BINARY.toString('base64').slice(4)}` }],
    ];
    const accepted = [];
    for (const [what, fields] of refusals) {
      const res = await api.blob(fields);
      if (res.status !== 400 || typeof res.body?.error !== 'string') accepted.push(`${what}: ${res.status} ${JSON.stringify(res.body)}`);
    }
    // A lone surrogate, which JSON can carry and UTF-8 cannot.
    const lone = await api.ingest(`{"op":"blob","captureId":"${ID}","project":"${PROJECT}","digest":"${sha(Buffer.from('a�b'))}","bytes":5,"text":"a\\ud800b"}`, { raw: true });
    if (lone.status !== 400) accepted.push(`a lone surrogate: ${lone.status} ${JSON.stringify(lone.body)}`);
    const afterMismatch = await api.have([claimed, sha(Buffer.from('a�b'))]);
    check(`${label}: a blob is refused with 400 for a mismatch of digest or length, a malformed digest, text and data together or neither, and text or data that is not what it should be`, () =>
      assert.deepEqual(accepted, []));
    check(`${label}: and a refused blob stays missing`, () =>
      assert.deepEqual(afterMismatch.body, { ok: true, missing: [claimed, sha(Buffer.from('a�b'))] }));

    const big = await api.blob({ digest: claimed, bytes: limit + 1, text: 'a'.repeat(limit + 1) });
    check(`${label}: a blob request over maxChunkBytes is 413, with the limit`, () => {
      assert.equal(big.status, 413, JSON.stringify(big.body));
      assert.equal(big.body?.maxChunkBytes, limit);
    });

    // --- per project ---------------------------------------------------------------
    const elsewhere = await api.have([textDigest, binaryDigest], OTHER);
    const sentOther = await api.data(BINARY, OTHER);
    uploaded.add(`${OTHER}/${binaryDigest}`);
    const inOther = await api.have([textDigest, binaryDigest], OTHER);
    check(`${label}: a blob uploaded to one project is missing in another, and is stored there again when uploaded there`, () => {
      assert.deepEqual(elsewhere.body, { ok: true, missing: [textDigest, binaryDigest] });
      assert.equal(sentOther.status, 200);
      assert.deepEqual(inOther.body, { ok: true, missing: [textDigest] });
    });

    // --- written whole -------------------------------------------------------------
    // Eight uploads of one large blob at once, while its address is looked at
    // as fast as the filesystem answers: a blob written in place would be seen
    // there part written, as each upload truncated it and wrote it again, and
    // `have` would report it present then.
    const large = Buffer.from(`${RUN} `.repeat(Math.floor((limit * 0.6) / (RUN.length + 1))));
    const largeDigest = sha(large);
    const largeAt = addressOf(dir, PROJECT, largeDigest);
    const sizes = new Set();
    const tmpNames = new Set();
    let uploading = true;
    const watching = (async () => {
      let looks = 0;
      while (uploading || looks === 0) {
        const info = await stat(largeAt).catch(() => null);
        if (info) sizes.add(info.size);
        for (const name of await readdir(join(dir, 'blobs', PROJECT, 'tmp')).catch(() => [])) tmpNames.add(name);
        looks += 1;
      }
      return looks;
    })();
    const racing = await Promise.all(Array.from({ length: 8 }, () => api.data(large)));
    uploading = false;
    const looks = await watching;
    uploaded.add(`${PROJECT}/${largeDigest}`);
    const raced = await readFile(largeAt);
    check(`${label}: concurrent uploads of one digest all succeed, and leave it stored whole`, () => {
      assert.deepEqual(racing.map((r) => r.status), Array(8).fill(200));
      assert.deepEqual(raced, large);
    });
    check(`${label}: while they are written, its address holds all of it or nothing, never part`, () =>
      assert.deepEqual([...sizes].filter((size) => size !== large.length), [], `sizes seen in ${looks} looks: ${[...sizes].join(', ')}`));
    check(`${label}: and what is being written is under tmp/, named .tmp`, () =>
      assert.deepEqual([...tmpNames].filter((name) => !name.endsWith('.tmp')), []));
    const tmp = [...(await filesUnder(join(dir, 'blobs', PROJECT, 'tmp'))), ...(await filesUnder(join(dir, 'blobs', OTHER, 'tmp')))];
    check(`${label}: no temporary file is left once uploads are done, refused ones included`, () => assert.deepEqual(tmp, []));
    const stored = await filesUnder(join(dir, 'blobs'));
    const expected = [...uploaded].map((at) => {
      const [project, digest] = at.split('/');
      return relative(join(dir, 'blobs'), addressOf(dir, project, digest));
    });
    check(`${label}: every blob uploaded is a file at its address${given ? '' : ', and nothing else is under blobs/'}`, () => {
      for (const path of expected) assert.ok(stored.includes(path), `${path} is not stored; blobs/ holds ${stored.join(', ')}`);
      if (!given) assert.deepEqual(stored, expected.sort());
    });

    // --- what writes that never finished leave --------------------------------------
    // A process killed between writing a blob under tmp/ and renaming it
    // leaves the whole file there. The first blob written to a project
    // removes those over an hour old, which no write in progress is. In a
    // project of the run's own, which the server has written no blob to.
    const TIDY = `tidy-${RUN.slice(0, 8)}`;
    const tidyTmp = join(dir, 'blobs', TIDY, 'tmp');
    await mkdir(tidyTmp, { recursive: true });
    const twoHoursAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    await writeFile(join(tidyTmp, 'killed.tmp'), BINARY);
    await utimes(join(tidyTmp, 'killed.tmp'), twoHoursAgo, twoHoursAgo);
    await writeFile(join(tidyTmp, 'in-progress.tmp'), BINARY);
    const sentTidy = await api.data(BINARY, TIDY);
    uploaded.add(`${TIDY}/${binaryDigest}`);
    const tidyLeft = (await readdir(tidyTmp).catch(() => [])).sort();
    await rm(join(tidyTmp, 'in-progress.tmp'), { force: true });
    check(`${label}: the first blob written to a project removes what writes left under its tmp/ over an hour ago, and keeps a newer file`, () => {
      assert.equal(sentTidy.status, 200, JSON.stringify(sentTidy.body));
      assert.deepEqual(tidyLeft, ['in-progress.tmp']);
    });

    // --- no capture ------------------------------------------------------------------
    const capturesAfter = await filesUnder(join(dir, 'captures'));
    const projects = await api.read('/api/captures?view=projects');
    const listed = await api.read(`/api/captures?project=${OTHER}`);
    check(`${label}: blobs need no capture, make none, and add no project to the listings`, () => {
      assert.deepEqual(capturesAfter, capturesBefore);
      // A project is listed while it has captures; one with blobs alone has none.
      if (!capturesBefore.some((path) => path.startsWith(OTHER))) {
        assert.ok(!(projects.body?.projects ?? []).some((p) => p.project === OTHER), JSON.stringify(projects.body));
      }
      assert.deepEqual(listed.body?.captures?.filter((c) => c.id === ID), []);
    });

    const dotted = [await api.have([a], '..'), await api.text(TEXT, '..'), await api.text(TEXT, '.'), await api.data(BINARY, '...')];
    check(`${label}: a have or a blob with a project made only of dots is 400`, () => assert.deepEqual(dotted.map((r) => r.status), [400, 400, 400, 400]));
  } finally {
    // No request removes a blob: the ones this run uploaded go by hand.
    for (const at of uploaded) {
      const [project, digest] = at.split('/');
      const path = addressOf(dir, project, digest);
      await rm(path, { force: true });
      for (let parent = dirname(path); parent !== join(dir, 'blobs'); parent = dirname(parent)) await rmdir(parent).catch(() => {});
      await rmdir(join(dir, 'blobs', project, 'tmp')).catch(() => {});
      await rmdir(join(dir, 'blobs', project)).catch(() => {});
    }
    await rmdir(join(dir, 'blobs')).catch(() => {});
  }
}

/**
 * A seq's refs files, as { name: digests }, or null when it has none. Each is
 * refs/<seq>/<hex>.json in the capture, the digests sorted, as JSON, and <hex>
 * the SHA-256 of that JSON, which is checked here: a file under another name
 * is listed as `misnamed`.
 */
async function refsOf(dir, seq, id = REFS_ID) {
  const at = join(dir, 'captures', PROJECT, id, 'refs', String(seq).padStart(6, '0'));
  const names = (await readdir(at).catch(() => [])).filter((name) => !name.endsWith('.tmp')).sort();
  if (!names.length) return null;
  const files = {};
  for (const name of names) {
    const text = await readFile(join(at, name), 'utf8');
    files[name === `${createHash('sha256').update(text).digest('hex')}.json` ? name : `misnamed ${name}`] = JSON.parse(text);
  }
  return files;
}
/** Every digest a seq's refs files list, each once, sorted; null when it has none. */
const listedOf = async (dir, seq, id = REFS_ID) => {
  const files = await refsOf(dir, seq, id);
  return files && [...new Set(Object.values(files).flat())].sort();
};
/** The name of the refs file of one set of digests. */
const refsName = (digests) => `${createHash('sha256').update(JSON.stringify([...digests].sort())).digest('hex')}.json`;

/**
 * References: what a chunk refers to blobs by, which its reply counts, each
 * digest once, and which the server keeps by seq. The digests are dangling,
 * as a server must accept: nothing is uploaded. `events` is whether the
 * server keeps a chunk's events, whose references count only then.
 */
async function refsChecks(label, base, dir, { events }) {
  const api = client(base);
  const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map((x) => sha(Buffer.from(`ref ${x} ${RUN}`)));
  const ref = (digest, extra = {}) => ({ size: 12, mimeType: 'text/css', _blob: { digest, bytes: 12 }, ...extra });
  const entry = (n, content, postData) => ({
    startedDateTime: new Date(Date.UTC(2026, 9, 28, 12, 0, n)).toISOString(),
    request: { method: 'POST', url: `https://shop.example.com/r/${n}`, headers: [], ...(postData ? { postData } : {}) },
    response: { status: 200, headers: [], content },
  });
  const chunk = (seq, fields) => api.ingest({ op: 'chunk', captureId: REFS_ID, project: PROJECT, seq, pages: [], ...fields });
  const SEQ1 = [
    entry(0, ref(A), ref(B)),
    entry(1, ref(A)),
    // Not references: a text, even "" or null; a malformed _blob.
    entry(2, ref(D, { text: '' }), ref(E, { text: null })),
    entry(3, { _blob: { digest: D.toUpperCase(), bytes: 1 } }, { _blob: { digest: E, bytes: -1 } }),
    { ...entry(4, { text: '{}' }), _blob: { digest: D, bytes: 1 } },
  ];
  const EVENTS = [
    { id: 'r.1', kind: 'snapshot', t: 1, detail: { doc: ref(C), parts: [{ sheet: ref(A) }] } },
    { id: 'r.2', kind: 'click', t: 2, _blob: { digest: E, bytes: 1 }, target: ref(D) },
  ];
  try {
    await api.ingest({ op: 'start', captureId: REFS_ID, project: PROJECT, label: 'refs' });
    const one = await chunk(1, { entries: SEQ1, pages: [{ id: 'page_1', title: 'x', _blob: { digest: D, bytes: 1 } }], events: EVENTS });
    const stored1 = await refsOf(dir, 1);
    const asStored = await api.read(`/api/captures/${REFS_ID}?project=${PROJECT}&view=chunk&seq=1`);
    const two = await chunk(2, { entries: [entry(5, { text: '{}' })] });
    const stored2 = await refsOf(dir, 2);
    const expected = events ? [A, B, C].sort() : [A, B].sort();
    check(`${label}: a chunk's reply counts the blobs it references, each once${events ? ', in its events too' : ''}, and none elsewhere`, () => {
      assert.equal(one.status, 200, JSON.stringify(one.body));
      assert.equal(one.body?.refs, expected.length, JSON.stringify(one.body));
      assert.deepEqual(two.body, { ok: true, seq: 2, entries: 1, ...(events ? { events: 0 } : {}), refs: 0 });
    });
    check(`${label}: the seq's refs file holds those digests, sorted, named by the SHA-256 of its bytes, and a chunk without references has none`, () => {
      assert.deepEqual(stored1, { [refsName(expected)]: expected });
      assert.equal(stored2, null);
    });
    check(`${label}: references to blobs the server does not have are stored as sent`, () =>
      assert.deepEqual(asStored.body?.entries, SEQ1));

    // Sent again, a seq keeps the refs it had: the chunk sent before can
    // still be the one stored, when an upload of it that overlapped this one
    // is written last (write-race.test.mjs).
    const again = await chunk(1, { entries: [entry(0, ref(D))] });
    const added = await refsOf(dir, 1);
    const same = await chunk(1, { entries: [entry(0, ref(D)), entry(1, ref(D))] });
    const unchanged = await refsOf(dir, 1);
    const without = await chunk(1, { entries: [entry(0, { text: 'inline' })] });
    const kept = await refsOf(dir, 1);
    check(`${label}: a seq sent again with other references adds a refs file for them, and keeps the one it had`, () => {
      assert.equal(again.body?.refs, 1);
      assert.deepEqual(added, { [refsName(expected)]: expected, [refsName([D])]: [D] });
    });
    check(`${label}: sent again with the same references, it adds none, and without references, it removes none`, () => {
      assert.equal(same.body?.refs, 1);
      assert.deepEqual(unchanged, added);
      assert.equal(without.body?.refs, 0);
      assert.deepEqual(kept, added);
    });

    // A seq sent again with other references, whose chunk then fails to be
    // stored: the chunk stored before still refers to what it did, and a
    // sweep keeps what the refs files list, so they must list that still.
    await chunk(4, { entries: [entry(7, ref(A))] });
    const chunks = join(dir, 'captures', PROJECT, REFS_ID, 'chunks');
    await rename(chunks, `${chunks}.aside`);
    // A file where the directory was: no chunk can be written, whoever runs the test.
    await writeFile(chunks, 'not a directory');
    const failed = await chunk(4, { entries: [entry(7, ref(B))] });
    const during = await listedOf(dir, 4);
    await rm(chunks);
    await rename(`${chunks}.aside`, chunks);
    const retried = await chunk(4, { entries: [entry(7, ref(B))] });
    const after = await refsOf(dir, 4);
    check(`${label}: a seq sent again whose chunk is not stored still lists the references of the chunk that is, and the new ones`, () => {
      assert.notEqual(failed.status, 200, JSON.stringify(failed.body));
      assert.deepEqual(during, [A, B].sort());
    });
    check(`${label}: and once its chunk is stored, both still, each in a file of its own`, () => {
      assert.equal(retried.body?.refs, 1, JSON.stringify(retried.body));
      assert.deepEqual(after, { [refsName([A])]: [A], [refsName([B])]: [B] });
    });

    await chunk(3, { entries: [entry(6, ref(E))] });
    const before = await listedOf(dir, 3);
    const deleted = await (await fetch(`${base}/api/captures?id=${REFS_ID}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } })).json();
    const left = await filesUnder(join(dir, 'captures', PROJECT, REFS_ID));
    check(`${label}: deleting the capture removes its refs files, and counts them`, () => {
      assert.deepEqual(before, [E]);
      // The meta, four chunks, seq 1's pages, and the refs files: two of
      // seq 1, one of seq 3 and two of seq 4. Seq 1's events went when it
      // was sent again without them.
      assert.equal(deleted.removed, 11, JSON.stringify(deleted));
      assert.deepEqual(left, []);
    });
  } finally {
    await api.ingest({ op: 'start', captureId: REFS_ID, project: PROJECT });
    await fetch(`${base}/api/captures?id=${REFS_ID}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
  }
}

/**
 * The checks of a server that implements the feature and does not list it:
 * it behaves as a server without it, which does not know the ops.
 */
async function offChecks(label, base, dir) {
  const api = client(base);
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  const replies = [await api.have([sha(Buffer.from(RUN))]), await api.text(TEXT), await api.data(BINARY)];
  const files = await filesUnder(join(dir, 'blobs'));
  const digest = sha(Buffer.from(RUN));
  const chunk = await api.ingest({ op: 'chunk', captureId: REFS_ID, project: PROJECT, seq: 1, pages: [], entries: [{ response: { content: { _blob: { digest, bytes: 1 } } } }] });
  const refs = await refsOf(dir, 1);
  await fetch(`${base}/api/captures?id=${REFS_ID}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } });
  check(`${label}: the handshake does not list the feature`, () => assert.equal(caps.features.includes('blobs'), false, JSON.stringify(caps.features)));
  check(`${label}: have and blob are answered as ops the server does not know, and store nothing`, () => {
    assert.deepEqual(replies.map((r) => [r.status, r.body]), Array(3).fill([400, { error: 'unknown op' }]));
    assert.deepEqual(files, []);
  });
  check(`${label}: a chunk's reply has no refs count, and no refs file is kept`, () => {
    assert.equal(chunk.status, 200);
    assert.equal('refs' in chunk.body, false, JSON.stringify(chunk.body));
    assert.equal(refs, null);
  });
}

try {
  if (given) {
    const base = given.replace(/\/+$/, '');
    await waitUp(base);
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    // A text blob is stored gzipped by the application, as it is by the reference server.
    await featureChecks(given, base, givenDir, { textAtRest: caps.server === 'netcapture' ? 'gzip' : 'plain', limit: caps.maxChunkBytes });
    await refsChecks(given, base, givenDir, { events: caps.features.includes('events') });
  } else {
    const env = { NETCAPTURE_MAX_CHUNK_BYTES: String(LIMIT) };
    const listed = { ...env, NETCAPTURE_FEATURES: 'policy,events,blobs' };
    const server = await startReferenceServer({ secret: SECRET, env: listed, name: 'netcapture-blobs-' });
    try {
      await featureChecks('reference server', server.base, server.dir, { textAtRest: 'plain', limit: LIMIT });
      await refsChecks('reference server', server.base, server.dir, { events: true });
    } finally {
      await server.stop();
    }

    // --- NETCAPTURE_FEATURES --------------------------------------------------
    // Unset or blank, blobs are not listed: a client that used them would
    // download captures without those bodies.
    for (const [setting, features] of [
      [undefined, ['policy', 'events']],
      ['', ['policy', 'events']],
      ['blobs', ['blobs']],
      ['policy,events', ['policy', 'events']],
      ['none', []],
    ]) {
      const server = await startReferenceServer({
        secret: SECRET,
        env: setting === undefined ? env : { ...env, NETCAPTURE_FEATURES: setting },
        name: 'netcapture-blobs-',
      });
      try {
        const caps = await (await fetch(`${server.base}/api/ingest`)).json();
        check(`NETCAPTURE_FEATURES ${setting === undefined ? 'unset' : `=${JSON.stringify(setting)}`}: advertises ${JSON.stringify(features)}`, () => assert.deepEqual(caps.features, features));
        if (features.includes('blobs')) {
          const reply = await client(server.base).text(TEXT);
          check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: stores a blob`, () => assert.equal(reply.status, 200, JSON.stringify(reply.body)));
          // Blobs without events: references in a chunk's events, which are not stored, are not counted.
          if (!features.includes('events')) await refsChecks(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}`, server.base, server.dir, { events: false });
        } else {
          await offChecks(`NETCAPTURE_FEATURES ${setting === undefined ? 'unset' : `=${JSON.stringify(setting)}`}`, server.base, server.dir);
        }
      } finally {
        await server.stop();
      }
    }

    // --- the application ------------------------------------------------------
    if (applicationBuilt()) {
      const app = await startApplication({ secret: SECRET, env: listed, name: 'netcapture-blobs-app-' });
      try {
        await featureChecks('application', app.base, app.dir, { textAtRest: 'gzip', limit: LIMIT });
        await refsChecks('application', app.base, app.dir, { events: true });
      } finally {
        await app.stop();
      }
      const off = await startApplication({ secret: SECRET, env, name: 'netcapture-blobs-app-' });
      try {
        const caps = await (await fetch(`${off.base}/api/ingest`)).json();
        check('application, NETCAPTURE_FEATURES unset: advertises ["policy","events"], on the filesystem too', () =>
          assert.deepEqual(caps.features, ['policy', 'events']));
        await offChecks('application, NETCAPTURE_FEATURES unset', off.base, off.dir);
      } finally {
        await off.stop();
      }
    } else {
      results.push('  skip the application: it is not built (npm run build)');
    }
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
}

console.log(`blobs (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
