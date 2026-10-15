// `netcapture import` of a HAR that a netcapture server wrote: its
// log._capture.policy, the recording settings of the capture it came from,
// is sent with the new capture's start, but only to a server that lists the
// policy feature.
//
//   node cli/tests/import-policy.test.mjs
//
// Against a stand-in server on 127.0.0.1 that answers the handshake as told
// and records every upload, so that what was sent is seen, not only what a
// server kept; and against the reference server, which keeps it. The CLI runs
// with the server and the secret in an otherwise empty environment, so it
// reads no .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the import before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'test-secret';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const POLICY = { v: 1, preset: 'network', bodies: 'text', pages: ['blog.example.test'], server: { features: ['policy'] } };

const har = (capture) => ({
  log: {
    version: '1.2',
    creator: { name: 'netcapture', version: '1.0.1', _protocol: 1 },
    browser: { name: 'Chrome', version: '141' },
    pages: [],
    entries: [
      {
        startedDateTime: '2026-10-15T12:00:00.000Z',
        time: 5,
        request: { method: 'GET', url: 'https://blog.example.com/', headers: [] },
        response: { status: 200, headers: [], content: { size: 2, mimeType: 'text/html', text: 'hi' } },
      },
    ],
    ...(capture === undefined ? {} : { _capture: capture }),
  },
});

/** A server that answers the handshake with `caps` and records each upload's body. */
async function standIn(caps) {
  const uploads = [];
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    if (req.method === 'GET' && req.url === '/api/ingest') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-netcapture-protocol': '1' });
      return res.end(JSON.stringify(caps));
    }
    const raw = Buffer.concat(pieces);
    const body = JSON.parse((req.headers['x-netcapture-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
    uploads.push(body);
    res.writeHead(200, { 'content-type': 'application/json', 'x-netcapture-protocol': '1' });
    res.end(JSON.stringify(body.op === 'chunk' ? { ok: true, seq: body.seq, entries: body.entries.length } : { ok: true, capture: { id: body.captureId } }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    uploads,
    close: () => new Promise((done) => server.close(done)),
  };
}

const dir = await mkdtemp(join(tmpdir(), 'netcapture-import-policy-'));
/** Runs `netcapture import` of `file` against `url`; resolves to its output, or rejects. */
const importFile = (file, url) =>
  promisify(execFile)(process.execPath, [CLI, 'import', file, '--project', 'blog'], {
    env: { PATH: process.env.PATH, NETCAPTURE_URL: url, NETCAPTURE_SECRET: SECRET },
    timeout: 60_000,
  });

try {
  const files = {};
  for (const [name, capture] of [
    ['with-policy', { id: '20261015-120000-walkthrough', project: 'acme-shop', status: 'finished', policy: POLICY }],
    ['without-policy', { id: '20261015-120000-walkthrough', project: 'acme-shop', status: 'finished' }],
    ['not-netcapture', undefined],
    ['policy-not-object', { id: '20261015-120000-walkthrough', policy: 'full' }],
  ]) {
    files[name] = join(dir, `${name}.har`);
    await writeFile(files[name], JSON.stringify(har(capture)));
  }

  for (const [label, caps, file, expected] of [
    ['a server listing the policy feature, a HAR with a policy', { protocol: 1, maxChunkBytes: 1_000_000, features: ['policy'] }, 'with-policy', POLICY],
    ['a server without features, a HAR with a policy', { protocol: 1, maxChunkBytes: 1_000_000 }, 'with-policy', undefined],
    ['a server listing other features, a HAR with a policy', { protocol: 1, maxChunkBytes: 1_000_000, features: ['acme.audit'] }, 'with-policy', undefined],
    ['a server listing the policy feature, a HAR without one', { protocol: 1, maxChunkBytes: 1_000_000, features: ['policy'] }, 'without-policy', undefined],
    ['a server listing the policy feature, a HAR from elsewhere', { protocol: 1, maxChunkBytes: 1_000_000, features: ['policy'] }, 'not-netcapture', undefined],
    ['a server listing the policy feature, a policy that is not an object', { protocol: 1, maxChunkBytes: 1_000_000, features: ['policy'] }, 'policy-not-object', undefined],
  ]) {
    const server = await standIn(caps);
    try {
      await importFile(files[file], server.base);
      const start = server.uploads.find((u) => u.op === 'start');
      check(`${label}: the start ${expected ? 'carries the policy' : 'carries no policy'}`, () => {
        assert.ok(start, JSON.stringify(server.uploads.map((u) => u.op)));
        if (expected) assert.deepEqual(start.policy, expected);
        else assert.equal('policy' in start, false, JSON.stringify(start.policy));
        assert.deepEqual(server.uploads.map((u) => u.op), ['start', 'chunk', 'finish']);
      });
    } finally {
      await server.close();
    }
  }

  // End to end: the reference server keeps the imported policy.
  const reference = await startReferenceServer({ secret: SECRET, name: 'netcapture-import-policy-' });
  try {
    const { stdout } = await importFile(files['with-policy'], reference.base);
    const id = stdout.match(/^(\S+)\s+\[blog\]/m)?.[1];
    const res = await fetch(`${reference.base}/api/captures?project=blog`, { headers: { 'x-netcapture-secret': SECRET } });
    const row = (await res.json()).captures.find((c) => c.id === id);
    check('the reference server keeps the policy of an imported capture', () => {
      assert.ok(id, stdout);
      assert.deepEqual(row?.policy, POLICY);
    });
  } finally {
    await reference.stop();
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('import policy');
console.log(results.join('\n'));
