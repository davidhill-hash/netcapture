// Two uploads of the same chunk at the same time, against a real server with
// filesystem storage. This happens when an acknowledgement is lost (a proxy
// timeout, a dropped connection) while the server is still writing: the
// client resends the seq, usually with a few more entries in it, and both
// writes overlap. Each must store a whole file and succeed; the later one wins.
//
//   node reference-server/tests/write-race.test.mjs
//   node reference-server/tests/write-race.test.mjs <base-url> <data-dir>
//
// With no arguments it starts the reference server on a free port, in a
// temporary directory it removes. Given the address of a running server and
// the directory it stores captures in (NETCAPTURE_DIR for the application),
// it tests that server instead, with the secret in NETCAPTURE_SECRET, and
// deletes the capture it wrote. CI runs it this way against the application,
// whose chunk files are laid out as the reference server's are.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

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

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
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

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

/** A batch big enough that writing it takes several turns of the event loop. */
const batch = (tag, count) =>
  Array.from({ length: count }, (_, i) => ({ i, tag, body: 'x'.repeat(1000) }));

let dir = givenDir;
let base = given?.replace(/\/+$/, '');
let server = null;
if (!given) {
  dir = await mkdtemp(join(tmpdir(), 'netcapture-race-'));
  base = `http://127.0.0.1:${await freePort()}`;
  server = spawn(process.execPath, [SERVER, dir, '--port', new URL(base).port], {
    env: { ...process.env, NETCAPTURE_SECRET: SECRET },
    stdio: 'ignore',
  });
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


try {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const up = await fetch(`${base}/api/ingest`).then((r) => r.ok, () => false);
    if (up) break;
    if (Date.now() > deadline) throw new Error(`no server answered at ${base}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(await post(gzipped({ op: 'start', captureId: ID, project: PROJECT })), 200);

  const chunk = { op: 'chunk', captureId: ID, project: PROJECT, seq: 4, pages: [] };
  const original = gzipped({ ...chunk, entries: batch('a', 3000) });
  const resend = gzipped({ ...chunk, entries: batch('b', 3100) });

  const statuses = [];
  const stored = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    statuses.push(await Promise.all([post(original), post(resend)]));
    // The application stores a chunk gzipped while it offers blobs.
    const bytes = await readFile(join(dir, 'captures', PROJECT, ID, 'chunks', '000004.json'));
    try {
      stored.push(JSON.parse((bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString('utf8')));
    } catch {
      stored.push(null);
    }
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
} finally {
  if (server) {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  } else {
    await fetch(`${base}/api/captures?id=${ID}&project=${PROJECT}`, {
      method: 'DELETE',
      headers: { 'x-netcapture-secret': SECRET },
    }).catch(() => {});
  }
}

console.log(results.join('\n'));
console.log(
  process.exitCode
    ? '\nsome checks failed'
    : `\nall ${results.length} checks passed`,
);
