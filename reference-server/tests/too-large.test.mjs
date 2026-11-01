// A chunk the server refuses as too large, then the client's next request on
// the same keep-alive connection, as Chrome sends it. The 413 is answered
// before the request body has been read, and what is left of that body must
// not leave the connection unusable: the next request has to be answered at
// once, not after the server's keep-alive timeout.
//
// Tried twice. Gzipped and sent at once, as the extension sends a chunk. And
// plain, which servers must accept too, with only as much sent as trips the
// limit until the server has answered, and the rest after, as a body arrives
// over a slow link. On a local connection a body sent at once is usually all
// there before the server has seen enough of it to refuse it, and a server
// that reads ahead, as Next.js does, then has nothing left unread.
//
//   node reference-server/tests/too-large.test.mjs
//   node reference-server/tests/too-large.test.mjs <base-url>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1 with a small chunk limit, in a temporary directory it removes. Given the address of a
// running server, it tests that server instead, with the secret in
// NETCAPTURE_SECRET and a chunk over the limit the server advertises, and
// deletes the capture it wrote. CI runs it this way against the application.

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
const [given] = process.argv.slice(2);
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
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

let dir = null;
let base = given?.replace(/\/+$/, '');
let server = null;
if (!given) {
  dir = await mkdtemp(join(tmpdir(), 'netcapture-too-large-'));
  base = `http://127.0.0.1:${await freePort()}`;
  server = spawn(process.execPath, [SERVER, dir, '--host', '127.0.0.1', '--port', new URL(base).port], {
    env: { ...process.env, NETCAPTURE_SECRET: SECRET, NETCAPTURE_MAX_CHUNK_BYTES: '10000' },
    stdio: 'ignore',
  });
}

// One connection, kept alive between requests, as a browser keeps one.
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
/**
 * POST `payload`, gzipped unless `plain`. With `first`, only that many bytes
 * of the body go out until the server has answered, or for half a second if
 * it waits for the rest.
 */
const post = (payload, { plain = false, first = 0 } = {}) =>
  new Promise((resolve) => {
    const started = Date.now();
    let answered;
    const answer = new Promise((r) => {
      answered = r;
    });
    const req = request(`${base}/api/ingest`, {
      method: 'POST',
      agent,
      headers: {
        'content-type': 'application/octet-stream',
        'x-netcapture-secret': SECRET,
        'x-netcapture-protocol': '1',
        ...(plain ? {} : { 'x-netcapture-encoding': 'gzip' }),
      },
    }, (res) => {
      answered(res.statusCode);
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started }));
    });
    // A server that closes the connection after answering fails the write of
    // the rest of the body, and the answer stands, as it does for Chrome.
    req.on('error', async (err) => {
      const status = await Promise.race([answer, null]);
      resolve(status ? { status, ms: Date.now() - started } : { error: err.code || err.message, ms: Date.now() - started });
    });
    req.on('socket', (socket) => socket.on('error', () => {}));
    const json = Buffer.from(JSON.stringify(payload));
    const body = plain ? json : gzipSync(json);
    if (!first) return req.end(body);
    req.write(body.subarray(0, first));
    let timer;
    Promise.race([answer, new Promise((r) => (timer = setTimeout(r, 500)))]).then(() => {
      clearTimeout(timer);
      req.end(body.subarray(first));
    });
  });

try {
  const deadline = Date.now() + 10_000;
  let limit = 0;
  while (!limit) {
    limit = await fetch(`${base}/api/ingest`).then((r) => (r.ok ? r.json() : {}), () => ({})).then((caps) => Number(caps.maxChunkBytes) || 0);
    if (limit) break;
    if (Date.now() > deadline) throw new Error(`no server answered at ${base}`);
    await new Promise((r) => setTimeout(r, 50));
  }

  // Far over the limit, and incompressible, so most of it is still unread
  // when the limit trips.
  const entries = [{ body: randomBytes(Math.max(600_000, limit * 1.5)).toString('base64') }];
  const rounds = [
    ['gzipped, sent at once', {}],
    // The server reads all of it, so one that closes the connection then
    // leaves nothing unread, and its answer is not lost to a reset.
    ['plain, the rest sent after the answer', { plain: true, first: limit + 1024 }],
  ];
  for (const [how, options] of rounds) {
    const refused = await post({ op: 'chunk', captureId: ID, project: PROJECT, seq: 1, entries }, options);
    const next = await post({ op: 'start', captureId: ID, project: PROJECT });

    check(`a chunk over the limit, ${how}, is refused with 413`, () =>
      assert.equal(refused.status, 413, `got ${JSON.stringify(refused)}`));
    check('and the next request is answered at once', () => {
      assert.equal(next.status, 200, `got ${JSON.stringify(next)}`);
      assert.ok(next.ms < 1000, `took ${next.ms} ms`);
    });
  }
} finally {
  agent.destroy();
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
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
