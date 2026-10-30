// Names made only of dots, on every route of a real server with filesystem
// storage. The name pattern admits ".", ".." and "...", and a server that took
// them as path segments could be made to read, write or delete outside the
// capture it was asked for: DELETE /api/captures?project=..&id=captures
// removed every project's captures, and the data directory with them. Each
// such request must be refused with 400, and leave the stored files as they
// were.
//
//   node reference-server/tests/dot-names.test.mjs
//   node reference-server/tests/dot-names.test.mjs <base-url> <data-dir>
//
// With no arguments it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes. Given the address of a running server and
// the directory it stores captures in (NETCAPTURE_DIR for the application),
// it tests that server instead, with the secret in NETCAPTURE_SECRET, and
// deletes the captures it wrote. CI runs it this way against the application.
//
// A server that does not refuse these names loses its captures to this test,
// so a given server is first sent a read that changes nothing, and is tested
// no further if that read is not refused. Even so, give it only a server whose
// captures can be lost, as CI does. The test also puts a capture under the
// project "..." in the data directory, as 1.0.0 stored one, to check that it
// is not listed, and removes it.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  console.error('usage: dot-names.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
/** Two projects, so that a request that reaches the other one shows. */
const CAPTURES = [
  ['acme-shop', '20261015T000000Z-dot-names'],
  ['blog', '20261015T000001Z-dot-names'],
];
const [[PROJECT, ID]] = CAPTURES;
const DOTS = ['.', '..', '...'];

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

let dir = givenDir;
let base = given?.replace(/\/+$/, '');
let server = null;
if (!given) {
  dir = await mkdtemp(join(tmpdir(), 'netcapture-dot-names-'));
  base = `http://127.0.0.1:${await freePort()}`;
  server = spawn(process.execPath, [SERVER, dir, '--host', '127.0.0.1', '--port', new URL(base).port], {
    // Blobs listed, which the server does only when named, so that their ops are tried.
    env: { ...process.env, NETCAPTURE_SECRET: SECRET, NETCAPTURE_FEATURES: 'policy,events,blobs' },
    stdio: 'ignore',
  });
}

/**
 * One request, with the path sent exactly as given. fetch() would resolve a
 * "." or ".." segment in the path before sending it, and the server would
 * then never see the name this test is about.
 */
const send = (method, path, body = null) =>
  new Promise((resolve, reject) => {
    const req = request(
      `${base}${path}`,
      {
        method,
        headers: {
          'x-netcapture-secret': SECRET,
          'x-netcapture-protocol': '1',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (piece) => (text += piece));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
const ingest = (payload) => send('POST', '/api/ingest', payload);
const q = encodeURIComponent;

/** Every file under the data directory, relative to it, with what it holds. */
async function tree() {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((item) => item.isFile() && !item.name.endsWith('.tmp'))
    .map((item) => relative(dir, join(item.parentPath, item.name)));
  return files.sort();
}

/** The requests that must be refused, by the name each one carries. */
function refusals(name) {
  const capture = { captureId: ID, project: PROJECT };
  const rows = [];
  // A blob of the blobs feature, whose project names a directory under
  // blobs/: the empty one, which a server that took the name would store,
  // under blobs/acme-shop/ for a dot-only captureId and under <data>/sha256/
  // for the project "..", which the tree check would find. A digest it does
  // not have would be refused for that alone, whatever the name.
  const blob = { digest: 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', bytes: 0, text: '' };
  for (const op of ['start', 'chunk', 'finish', 'have', 'blob']) {
    const extra = {
      chunk: { seq: 1, entries: [{ dots: name }], pages: [], events: [{ id: 'dots', kind: 'click', t: 1 }] },
      have: { digests: [blob.digest] },
      blob,
    }[op] ?? {};
    rows.push([`POST ${op} with captureId ${JSON.stringify(name)}`, () => ingest({ op, ...capture, ...extra, captureId: name })]);
    rows.push([`POST ${op} with project ${JSON.stringify(name)}`, () => ingest({ op, ...capture, ...extra, project: name })]);
  }
  for (const view of ['', '&view=index', '&view=entry&n=0', '&view=search&q=x', '&view=chunks', '&view=chunk&seq=1', '&view=events', '&view=event&n=0']) {
    rows.push([
      `GET a capture${view ? ` (${view.slice(1)})` : ''} with project ${JSON.stringify(name)}`,
      () => send('GET', `/api/captures/${ID}?project=${q(name)}${view}`),
    ]);
  }
  rows.push([`GET the listing with project ${JSON.stringify(name)}`, () => send('GET', `/api/captures?project=${q(name)}`)]);
  rows.push([`GET the listing with before ${JSON.stringify(name)}`, () => send('GET', `/api/captures?before=${q(name)}`)]);
  rows.push([
    `DELETE with project ${JSON.stringify(name)}`,
    () => send('DELETE', `/api/captures?id=${ID}&project=${q(name)}`),
  ]);
  rows.push([`DELETE with id ${JSON.stringify(name)}`, () => send('DELETE', `/api/captures?id=${q(name)}&project=${PROJECT}`)]);
  // "." and ".." are resolved out of a URL's path before routing, so only a
  // longer run of dots arrives as a capture id there.
  if (name.length > 2) {
    rows.push([`GET a capture with id ${JSON.stringify(name)}`, () => send('GET', `/api/captures/${q(name)}?project=${PROJECT}`)]);
  }
  return rows;
}

try {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const up = await fetch(`${base}/api/ingest`).then((r) => r.ok, () => false);
    if (up) break;
    if (Date.now() > deadline) throw new Error(`no server answered at ${base}`);
    await new Promise((r) => setTimeout(r, 50));
  }

  for (const [project, captureId] of CAPTURES) {
    assert.equal((await ingest({ op: 'start', captureId, project })).status, 200);
    const entries = [{ request: { method: 'GET', url: `https://example.com/${project}` } }];
    assert.equal((await ingest({ op: 'chunk', captureId, project, seq: 1, entries, pages: [] })).status, 200);
  }
  const before = await tree();

  // A read, which changes nothing whatever the server does with it. A server
  // that takes ".." as a path segment looks for the capture outside the
  // project and answers 404.
  const probe = await send('GET', `/api/captures/${ID}?project=..&view=index`);
  check('a read with project ".." is refused with 400', () => assert.equal(probe.status, 400, `got ${probe.status}`));

  if (given && probe.status !== 400) {
    results.push('       not testing further: the requests below delete every capture on a server that takes ".." as a path');
  } else {
    // The request that deleted everything.
    const wiped = await send('DELETE', '/api/captures?project=..&id=captures');
    check('DELETE ?project=..&id=captures is refused with 400', () =>
      assert.equal(wiped.status, 400, `got ${wiped.status} ${wiped.text.slice(0, 120)}`));

    for (const name of DOTS) {
      for (const [what, run] of refusals(name)) {
        const res = await run();
        check(`${what} is refused with 400`, () =>
          assert.equal(res.status, 400, `got ${res.status} ${res.text.slice(0, 120)}`));
      }
    }

    const after = await tree();
    check('no stored file was removed, and none was written outside its capture', () =>
      assert.deepEqual(after, before));
    for (const [project, captureId] of CAPTURES) {
      const read = await send('GET', `/api/captures/${captureId}?project=${project}&view=index`);
      check(`${project}/${captureId} still reads back`, () => {
        assert.equal(read.status, 200, `got ${read.status}`);
        assert.equal(JSON.parse(read.text).count, 1);
      });
    }

    // A capture 1.0.0 stored under the project "...", which it accepted, is on
    // disk a directory like any other. Every route refuses the name now, so
    // listed it would show as a project nothing can open, filter or delete.
    const legacyId = '20261001T000000Z-dot-names';
    const legacy = join(dir, 'captures', '...', legacyId);
    await mkdir(join(legacy, 'chunks'), { recursive: true });
    try {
      await writeFile(join(legacy, 'meta.json'), JSON.stringify({ id: legacyId, project: '...', status: 'finished' }));
      await writeFile(join(legacy, 'chunks', '000001.json'), '[]');
      const projects = await send('GET', '/api/captures?view=projects');
      const listing = await send('GET', '/api/captures?limit=200');
      check('a capture stored under a dot-only project is not listed among the projects', () => {
        assert.equal(projects.status, 200, `got ${projects.status}`);
        const names = JSON.parse(projects.text).projects.map((p) => p.project);
        assert.ok(!names.includes('...'), JSON.stringify(names));
      });
      check('or among the captures', () => {
        assert.equal(listing.status, 200, `got ${listing.status}`);
        const rows = JSON.parse(listing.text).captures.map((c) => `${c.project}/${c.id}`);
        assert.ok(!rows.includes(`.../${legacyId}`), JSON.stringify(rows));
      });
    } finally {
      await rm(join(dir, 'captures', '...'), { recursive: true, force: true });
    }
  }
} finally {
  if (server) {
    server.kill();
    await rm(dir, { recursive: true, force: true });
  } else {
    for (const [project, captureId] of CAPTURES) {
      await send('DELETE', `/api/captures?id=${captureId}&project=${project}`).catch(() => {});
    }
  }
}

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
