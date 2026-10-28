// Two uploads of the same chunk at the same time, against a real server with
// filesystem storage. This happens when an acknowledgement is lost (a proxy
// timeout, a dropped connection) while the server is still writing: the
// client resends the seq, usually with a few more entries in it, and both
// writes overlap. Each must store a whole file and succeed; the later one wins.
//
// With the blobs feature, the seq's references must outlast the overlap too:
// whichever upload's chunk and events end up stored, the refs the server
// keeps for the seq must list every blob they refer to, or a sweep would free
// a blob a stored chunk still needs. Here the resend has other references,
// and leaves once the original's are stored, while the original is still
// writing its chunk, which is large so that it is stored after the resend's.
// A server that keeps one refs file per seq, rewritten by each upload, then
// ends with the original's chunk and the resend's references.
//
//   node reference-server/tests/write-race.test.mjs
//   node reference-server/tests/write-race.test.mjs <base-url> <data-dir>
//
// With no arguments it starts the reference server on a free port of
// 127.0.0.1, with the blobs feature listed, in a temporary directory it
// removes. Given the address of a running server and the directory it stores
// captures in (NETCAPTURE_DIR for the application), it tests that server
// instead, with the secret in NETCAPTURE_SECRET, the references only when it
// advertises blobs, and deletes the captures it wrote. CI runs it this way
// against the application, whose files are laid out as the reference
// server's are.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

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
if (given && !givenDir) {
  console.error('usage: write-race.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const ID = '20261014T000000Z-race';
const ROUNDS = 10;
/** The capture whose seqs are sent with references, one seq a round. */
const REFS_ID = '20261014T000001Z-race-refs';
const REFS_ROUNDS = 8;
/** In every digest, so that no two runs, and no real data, share one. */
const RUN = randomUUID();

/** A batch big enough that writing it takes several turns of the event loop. */
const batch = (tag, count) =>
  Array.from({ length: count }, (_, i) => ({ i, tag, body: 'x'.repeat(1000) }));

let dir = givenDir;
let base = given?.replace(/\/+$/, '');
let server = null;
if (!given) {
  server = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-race-' });
  ({ base, dir } = server);
}

/** POSTs an already gzipped body, so both racers leave at the same moment. */
const post = (body) =>
  fetch(`${base}/api/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-netcapture-secret': SECRET,
      'x-netcapture-protocol': '1',
      'x-netcapture-encoding': 'gzip',
    },
    body,
  }).then(async (res) => {
    await res.arrayBuffer();
    return res.status;
  });
const gzipped = (payload) => gzipSync(JSON.stringify(payload));
const pad = (seq) => String(seq).padStart(6, '0');

/** A stored file's JSON, gzipped at rest or not; null when there is no such file. */
async function storedJson(path) {
  const bytes = await readFile(path).catch(() => null);
  if (!bytes) return null;
  return JSON.parse((bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString('utf8'));
}

const digestOf = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const reference = (digest) => ({ size: 12, mimeType: 'text/css', _blob: { digest, bytes: 12 } });

/**
 * The digests the references of stored entries and events name: an entry's
 * response.content and request.postData, and any object under an event's
 * detail. The uploads below have no other _blob, so this needs none of the
 * rest of the definition (docs/protocol.md, Feature `blobs`).
 */
function referenced(entries, events) {
  const found = new Set();
  const add = (value) => {
    if (value && typeof value === 'object' && value._blob && !('text' in value)) found.add(value._blob.digest);
  };
  for (const entry of entries ?? []) {
    add(entry?.response?.content);
    add(entry?.request?.postData);
  }
  for (const event of events ?? []) {
    const stack = [event?.detail];
    while (stack.length) {
      const value = stack.pop();
      if (!value || typeof value !== 'object') continue;
      add(value);
      stack.push(...Object.values(value));
    }
  }
  return [...found];
}

/**
 * Every digest the server keeps for a seq: what each file below refs/ whose
 * path there begins with the seq lists, however the server names them.
 */
async function keptRefs(capture, seq) {
  const root = join(capture, 'refs');
  const names = (await readdir(root, { recursive: true }).catch(() => [])).filter((name) => name.startsWith(pad(seq)) && name.endsWith('.json'));
  const kept = new Set();
  for (const name of names) for (const digest of (await storedJson(join(root, name)).catch(() => null)) ?? []) kept.add(digest);
  return kept;
}

/**
 * One upload of `seq` in REFS_ID: its first entry refers to a blob, as does
 * its one event, both of their own, and `filler` entries more follow.
 */
function upload(seq, tag, filler) {
  const [entryBlob, eventBlob] = ['entry', 'event'].map((what) => digestOf(`${RUN} ${seq} ${tag} ${what}`));
  const body = gzipped({
    op: 'chunk',
    captureId: REFS_ID,
    project: PROJECT,
    seq,
    pages: [],
    entries: [
      {
        startedDateTime: new Date(Date.UTC(2026, 9, 14, 0, 0, seq)).toISOString(),
        request: { method: 'GET', url: `https://shop.example.com/${tag}.css`, headers: [] },
        response: { status: 200, headers: [], content: reference(entryBlob) },
        tag,
      },
      ...batch(tag, filler),
    ],
    events: [{ id: `${tag}.${seq}`, kind: 'snapshot', t: seq, detail: { doc: reference(eventBlob) } }],
  });
  return { body, entryBlob };
}

try {
  await waitUp(base);
  assert.equal(await post(gzipped({ op: 'start', captureId: ID, project: PROJECT })), 200);

  const chunk = { op: 'chunk', captureId: ID, project: PROJECT, seq: 4, pages: [] };
  const original = gzipped({ ...chunk, entries: batch('a', 3000) });
  const resend = gzipped({ ...chunk, entries: batch('b', 3100) });

  const statuses = [];
  const stored = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    statuses.push(await Promise.all([post(original), post(resend)]));
    // The application stores a chunk gzipped while it offers blobs.
    stored.push(await storedJson(join(dir, 'captures', PROJECT, ID, 'chunks', '000004.json')).catch(() => null));
  }

  check('both overlapping writes of a chunk succeed', () => {
    const failed = statuses.filter(([a, b]) => a !== 200 || b !== 200);
    assert.equal(failed.length, 0, `${failed.length} of ${ROUNDS} pairs: ${JSON.stringify(failed)}`);
  });
  check('the chunk on disk always parses, gzipped or not', () => {
    const torn = stored.filter((s) => s === null).length;
    assert.equal(torn, 0, `${torn} of ${ROUNDS} rounds left a chunk that is not JSON`);
  });
  check('the chunk is one whole upload, never a mix of two', () => {
    for (const entries of stored) {
      if (entries === null) continue;
      const whole =
        (entries.length === 3000 && entries.every((e) => e.tag === 'a')) ||
        (entries.length === 3100 && entries.every((e) => e.tag === 'b'));
      assert.ok(whole, `found ${entries.length} entries`);
    }
  });

  // --- references, with the blobs feature ------------------------------------
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  if (!caps.features?.includes('blobs')) {
    results.push('  skip overlapping uploads with references: the server does not advertise blobs');
  } else {
    assert.equal(await post(gzipped({ op: 'start', captureId: REFS_ID, project: PROJECT })), 200);
    const capture = join(dir, 'captures', PROJECT, REFS_ID);
    // About 8 MB of entries at first, and more after a round whose original
    // was stored before the resend, up to what a chunk may hold.
    const most = Math.min(24_000, Math.floor((caps.maxChunkBytes * 0.8) / 1040));
    let filler = Math.min(8000, most);
    const rounds = [];
    for (let seq = 1; seq <= REFS_ROUNDS; seq += 1) {
      const original = upload(seq, 'original', filler);
      const resend = upload(seq, 'resend', 1);
      const first = post(original.body);
      // The resend leaves once the original's references are kept, as it
      // would when the original's acknowledgement is lost while its chunk is
      // still being written.
      const deadline = Date.now() + 10_000;
      let listed = false;
      while (!(listed = (await keptRefs(capture, seq)).has(original.entryBlob)) && Date.now() < deadline) {
        await new Promise((done) => setImmediate(done));
      }
      const replies = await Promise.all([first, listed ? post(resend.body) : null]);
      const entries = await storedJson(join(capture, 'chunks', `${pad(seq)}.json`));
      const events = await storedJson(join(capture, 'events', `${pad(seq)}.json`));
      const kept = await keptRefs(capture, seq);
      const outlasted = entries?.[0]?.tag === 'original';
      rounds.push({ seq, replies, listed, outlasted, unlisted: referenced(entries, events).filter((digest) => !kept.has(digest)) });
      if (!outlasted) filler = Math.min(most, Math.ceil(filler * 1.5));
    }

    check('an upload of a seq with references, and its resend with others while it is written, both succeed', () => {
      const failed = rounds.filter((r) => !r.listed || r.replies.some((status) => status !== 200));
      assert.deepEqual(failed.map((r) => `seq ${r.seq}: ${r.listed ? r.replies.join(' ') : "the original's references were never kept"}`), []);
    });
    check("whichever upload's chunk and events are stored, the seq's refs list every blob they refer to", () => {
      const lost = rounds.filter((r) => r.unlisted.length);
      assert.deepEqual(
        lost.map((r) => `seq ${r.seq}${r.outlasted ? " (the original's chunk)" : ''}: ${r.unlisted.join(', ')} not listed`),
        [],
        `${lost.length} of ${rounds.length} rounds`,
      );
    });
    check("the original's chunk was stored after the resend's in some round, the order the check above is about", () =>
      assert.ok(rounds.some((r) => r.outlasted), `the resend's chunk was stored last in all ${rounds.length} rounds`));
  }
} finally {
  if (server) {
    await server.stop();
  } else {
    for (const id of [ID, REFS_ID]) {
      await fetch(`${base}/api/captures?id=${id}&project=${PROJECT}`, {
        method: 'DELETE',
        headers: { 'x-netcapture-secret': SECRET },
      }).catch(() => {});
    }
  }
}

console.log(results.join('\n'));
console.log(
  process.exitCode
    ? '\nsome checks failed'
    : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`,
);
