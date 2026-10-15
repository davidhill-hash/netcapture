// A chunk the server refuses as too large, then the client's next request on
// the same keep-alive connection, as Chrome sends it. The 413 is answered
// before the request body has been read, and what is left of that body must
// not leave the connection unusable: the next request has to be answered at
// once, not after the server's keep-alive timeout.
//
//   node reference-server/tests/too-large.test.mjs
//
// Starts the reference server on a free port with a small chunk limit, in a
// temporary directory it removes.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const SECRET = 'test-secret';
const LIMIT = 10_000;
const ID = '20261015T000000Z-too-large';

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

const dir = await mkdtemp(join(tmpdir(), 'netcapture-too-large-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [SERVER, dir, '--port', String(port)], {
  env: { ...process.env, NETCAPTURE_SECRET: SECRET, NETCAPTURE_MAX_CHUNK_BYTES: String(LIMIT) },
  stdio: 'ignore',
});

// One connection, kept alive between requests, as a browser keeps one.
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const post = (payload) =>
  new Promise((resolve) => {
    const started = Date.now();
    const req = request(`${base}/api/ingest`, {
      method: 'POST',
      agent,
      headers: {
        'content-type': 'application/octet-stream',
        'x-netcapture-secret': SECRET,
        'x-netcapture-protocol': '1',
        'x-netcapture-encoding': 'gzip',
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started }));
    });
    req.on('error', (err) => resolve({ error: err.code || err.message, ms: Date.now() - started }));
    req.end(gzipSync(JSON.stringify(payload)));
  });

try {
  const deadline = Date.now() + 10_000;
  while (!(await fetch(`${base}/api/ingest`).then((r) => r.ok, () => false))) {
    if (Date.now() > deadline) throw new Error(`no server answered at ${base}`);
    await new Promise((r) => setTimeout(r, 50));
  }

  // Far over the limit, and incompressible, so most of it is still unread
  // when the limit trips.
  const entries = [{ body: randomBytes(600_000).toString('base64') }];
  const refused = await post({ op: 'chunk', captureId: ID, project: 'acme-shop', seq: 1, entries });
  const next = await post({ op: 'start', captureId: ID, project: 'acme-shop' });

  check('a chunk over the limit is refused with 413', () => assert.equal(refused.status, 413));
  check('and the next request is answered at once', () => {
    assert.equal(next.status, 200, `got ${JSON.stringify(next)}`);
    assert.ok(next.ms < 1000, `took ${next.ms} ms`);
  });
} finally {
  agent.destroy();
  server.kill();
  await rm(dir, { recursive: true, force: true });
}

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
