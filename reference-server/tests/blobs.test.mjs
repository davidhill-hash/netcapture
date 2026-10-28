// The blobs feature's uploads, on a real server with filesystem storage. A
// client asks which of a list of SHA-256 digests a project lacks (`have`),
// and uploads each missing one once (`blob`), as text or as base64 data. The
// server checks the bytes against the length and the digest they claim
// before it stores them, and stores them at their address, beside the
// captures, never under one:
//
//   <data>/blobs/<project>/sha256/<hh>/<hex>
//   <data>/blobs/<project>/tmp/<random>        while one is being written
//
//   node reference-server/tests/blobs.test.mjs
//   node reference-server/tests/blobs.test.mjs <base-url> <data-dir>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes, once as it is and once for
// each NETCAPTURE_FEATURES setting below; and, when it has been built (`npm
// run build`), the application, the same way. Given the address of a running
// server that advertises the feature, and the directory it stores captures
// in (NETCAPTURE_DIR for the application), it tests that server instead, with
// the secret in NETCAPTURE_SECRET. No request removes a blob, so it then
// removes the files of the blobs it uploaded itself, which hold content
// unique to the run. CI runs it against the application.
//
// The conformance suite checks what it can of every server with the feature
// without leaving a blob behind (cli/verify.mjs, "blobs"). This test adds the
// uploads themselves, and what these servers store on disk: where, in what
// form, written whole, and per project.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rm, rmdir } from 'node:fs/promises';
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
    check(`${label}: an empty blob uploads`, () => assert.deepEqual(sentEmpty.body, { ok: true, digest: empty, bytes: 0 }));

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
    const large = Buffer.from(`${RUN} `.repeat(Math.floor((limit * 0.6) / (RUN.length + 1))));
    const largeDigest = sha(large);
    const racing = await Promise.all(Array.from({ length: 8 }, () => api.data(large)));
    uploaded.add(`${PROJECT}/${largeDigest}`);
    const raced = await readFile(addressOf(dir, PROJECT, largeDigest));
    check(`${label}: concurrent uploads of one digest all succeed, and leave it stored whole`, () => {
      assert.deepEqual(racing.map((r) => r.status), Array(8).fill(200));
      assert.deepEqual(raced, large);
    });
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
 * The checks of a server that implements the feature and does not list it:
 * it behaves as a server without it, which does not know the ops.
 */
async function offChecks(label, base, dir) {
  const api = client(base);
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  const replies = [await api.have([sha(Buffer.from(RUN))]), await api.text(TEXT), await api.data(BINARY)];
  const files = await filesUnder(join(dir, 'blobs'));
  check(`${label}: the handshake does not list the feature`, () => assert.equal(caps.features.includes('blobs'), false, JSON.stringify(caps.features)));
  check(`${label}: have and blob are answered as ops the server does not know, and store nothing`, () => {
    assert.deepEqual(replies.map((r) => [r.status, r.body]), Array(3).fill([400, { error: 'unknown op' }]));
    assert.deepEqual(files, []);
  });
}

try {
  if (given) {
    const base = given.replace(/\/+$/, '');
    await waitUp(base);
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    // A text blob is stored gzipped by the application, as it is by the reference server.
    await featureChecks(given, base, givenDir, { textAtRest: caps.server === 'netcapture' ? 'gzip' : 'plain', limit: caps.maxChunkBytes });
  } else {
    const env = { NETCAPTURE_MAX_CHUNK_BYTES: String(LIMIT) };
    const server = await startReferenceServer({ secret: SECRET, env, name: 'netcapture-blobs-' });
    try {
      await featureChecks('reference server', server.base, server.dir, { textAtRest: 'plain', limit: LIMIT });
    } finally {
      await server.stop();
    }

    // --- NETCAPTURE_FEATURES --------------------------------------------------
    for (const [setting, features] of [
      ['', ['policy', 'events', 'blobs']],
      ['blobs', ['blobs']],
      ['policy,events', ['policy', 'events']],
      ['none', []],
    ]) {
      const server = await startReferenceServer({ secret: SECRET, env: { ...env, NETCAPTURE_FEATURES: setting }, name: 'netcapture-blobs-' });
      try {
        const caps = await (await fetch(`${server.base}/api/ingest`)).json();
        check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: advertises ${JSON.stringify(features)}`, () => assert.deepEqual(caps.features, features));
        if (features.includes('blobs')) {
          const reply = await client(server.base).text(TEXT);
          check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: stores a blob`, () => assert.equal(reply.status, 200, JSON.stringify(reply.body)));
        } else {
          await offChecks(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}`, server.base, server.dir);
        }
      } finally {
        await server.stop();
      }
    }

    // --- the application ------------------------------------------------------
    if (applicationBuilt()) {
      const app = await startApplication({ secret: SECRET, env, name: 'netcapture-blobs-app-' });
      try {
        await featureChecks('application', app.base, app.dir, { textAtRest: 'gzip', limit: LIMIT });
      } finally {
        await app.stop();
      }
      const off = await startApplication({ secret: SECRET, env: { ...env, NETCAPTURE_FEATURES: 'policy,events' }, name: 'netcapture-blobs-app-' });
      try {
        await offChecks('application, NETCAPTURE_FEATURES="policy,events"', off.base, off.dir);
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
