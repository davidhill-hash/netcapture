// `netcapture verify` against a server that still takes names made only of
// dots as path segments, as both servers of 1.0.0 did. The "v1
// clarifications" section sends such names, and on such a server an upload
// with one writes outside captures/, and a delete with a dot-only id removes a
// whole project or every capture (docs/protocol.md, Names). The section's
// requests are ordered to be safe there all the same, and this test holds
// them to it, so that a change to that order fails here rather than against
// someone's server.
//
//   node cli/tests/verify-safety.test.mjs
//
// It runs verify() against a stand-in server on 127.0.0.1 that stores
// captures in a temporary directory with the path logic of the 1.0.0
// reference server and records every request. It checks that no start, no
// chunk and no delete with a dot-only name was sent, and that every file the
// directory held before the run is there after it, unchanged, with nothing
// added. A finish with such a name is sent, as the probe before a start: it
// writes nothing to a capture that does not exist. It does the same against
// the stand-in refusing such names on reads and deletes only, which a read
// probe alone took for a fixed server, and then against the stand-in refusing
// them on every route, as a fixed server does, to check that the section
// does send the starts there, and that they pass.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { verify } from '../verify.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the run, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the run before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'test-secret';
const NAME = /^[A-Za-z0-9._-]{1,120}$/;
const DOTS_ONLY = /^\.+$/;
const dotsOnly = (value) => DOTS_ONLY.test(String(value ?? '').trim());
const pad = (n) => String(n).padStart(6, '0');

/**
 * Captures a server already holds, in two projects, and a file beside
 * captures/. And captures/meta.json, which is where a start with captureId
 * ".." lands on such a server, as one did when verify's starts were sent
 * once a read was refused: the finish sent first must not reach it either.
 */
const SEEDED = {
  'captures/meta.json': { id: '..', project: 'zzzz-verify', status: 'recording' },
  'captures/acme-shop/20261001T000000Z-acme/meta.json': { id: '20261001T000000Z-acme', project: 'acme-shop', status: 'finished' },
  'captures/acme-shop/20261001T000000Z-acme/chunks/000001.json': [{ request: { url: 'https://example.com/' } }],
  'captures/blog/20261002T000000Z-blog/meta.json': { id: '20261002T000000Z-blog', project: 'blog', status: 'finished' },
  'captures/blog/20261002T000000Z-blog/chunks/000001.json': [{ request: { url: 'https://example.com/blog' } }],
  'notes.json': { kept: true },
};

/**
 * A server with the path logic of the 1.0.0 reference server: a name is
 * checked against the pattern alone and joined into a path as it is, and a
 * delete removes that path recursively. `refuse` lists the routes ("ingest",
 * "read", "delete") that refuse a name made only of dots with 400 all the
 * same. Every request is recorded with the status it was answered with.
 */
async function standIn(refuse) {
  const root = await mkdtemp(join(tmpdir(), 'netcapture-verify-safety-'));
  const captures = join(root, 'captures');
  for (const [path, value] of Object.entries(SEEDED)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(value));
  }
  const requests = [];

  const name = (raw, fallback, route) => {
    const value = String(raw ?? '').trim();
    if (!value) return fallback;
    if (!NAME.test(value)) return null;
    return DOTS_ONLY.test(value) && refuse.includes(route) ? null : value;
  };
  const dir = (project, id) => join(captures, project, id);
  const inside = (path) => {
    const full = resolve(path);
    return full === root || full.startsWith(root + sep);
  };
  const readJson = async (path) => {
    if (!inside(path)) return null;
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      return null;
    }
  };
  const writeJson = async (path, value) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value));
  };
  /** Every file under `path`, relative to the data directory, slash-separated. */
  const files = async (path) =>
    (await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []))
      .filter((item) => item.isFile())
      .map((item) => relative(root, join(item.parentPath, item.name)).split(sep).join('/'));

  async function answer(req, url, body) {
    if (url.pathname === '/api/ingest' && req.method === 'GET') {
      // A limit too large for verify to build a body over, so that it skips
      // the oversized-chunk check, which is not what this test is about.
      return [200, { protocol: 1, server: 'stand-in', maxChunkBytes: 200_000_000, encodings: ['gzip', 'identity'], views: ['index', 'entry', 'search', 'projects'] }];
    }
    if (req.headers['x-netcapture-secret'] !== SECRET) return [401, { error: 'unauthorized' }];

    if (url.pathname === '/api/ingest' && req.method === 'POST') {
      if (!body) return [400, { error: 'unreadable body' }];
      const id = name(body.captureId, null, 'ingest');
      const project = name(body.project, 'default', 'ingest');
      if (!id || !project) return [400, { error: 'bad name' }];
      const meta = join(dir(project, id), 'meta.json');
      if (body.op === 'start') {
        const doc = { id, project, label: String(body.label ?? ''), status: 'recording' };
        await writeJson(meta, doc);
        return [200, { ok: true, capture: doc }];
      }
      if (body.op === 'chunk') {
        const entries = Array.isArray(body.entries) ? body.entries : [];
        if (!Number.isInteger(body.seq) || body.seq < 1) return [400, { error: 'bad seq' }];
        await writeJson(join(dir(project, id), 'chunks', `${pad(body.seq)}.json`), entries);
        return [200, { ok: true, seq: body.seq, entries: entries.length }];
      }
      if (body.op === 'finish') {
        const current = await readJson(meta);
        if (!current) return [404, { error: 'no such capture' }];
        const next = { ...current, status: 'finished' };
        await writeJson(meta, next);
        return [200, { ok: true, capture: next }];
      }
      return [400, { error: 'unknown op' }];
    }

    const one = url.pathname.match(/^\/api\/captures\/([^/]+)$/);
    if (one && req.method === 'GET') {
      const id = name(decodeURIComponent(one[1]), null, 'read');
      const project = name(url.searchParams.get('project'), 'default', 'read');
      if (!id || !project) return [400, { error: 'bad id' }];
      const meta = await readJson(join(dir(project, id), 'meta.json'));
      return meta ? [200, { capture: meta, count: 0, entries: [] }] : [404, { error: 'no such capture' }];
    }

    if (url.pathname === '/api/captures' && req.method === 'DELETE') {
      const id = name(url.searchParams.get('id'), null, 'delete');
      const project = name(url.searchParams.get('project'), 'default', 'delete');
      if (!id || !project) return [400, { error: 'bad id' }];
      const target = dir(project, id);
      if (!inside(target)) return [400, { error: 'bad id' }];
      const removed = (await files(target)).length;
      await rm(target, { recursive: true, force: true });
      await rmdir(join(captures, project)).catch(() => {});
      return [200, { ok: true, removed }];
    }

    if (url.pathname === '/api/captures' && req.method === 'GET') {
      const all = (await files(captures)).map((path) => path.split('/'));
      if (url.searchParams.get('view') === 'projects') {
        const byProject = new Map();
        for (const [, project, id] of all) {
          if (!byProject.has(project)) byProject.set(project, new Set());
          byProject.get(project).add(id);
        }
        const projects = [...byProject].map(([project, ids]) => ({ project, captures: ids.size, bytes: 1, newest: [...ids].sort().pop() }));
        return [200, { projects }];
      }
      const params = ['project', 'before'].map((key) => [key, url.searchParams.get(key)]);
      const [wanted, before] = params.map(([, raw]) => (raw ? name(raw, null, 'read') : null));
      if (params.some(([, raw], i) => raw && ![wanted, before][i])) return [400, { error: 'bad name' }];
      const rows = [];
      for (const parts of all) {
        const [, project, id, file] = parts;
        if (parts.length !== 4 || file !== 'meta.json') continue;
        if ((wanted && project !== wanted) || (before && !(id < before))) continue;
        const meta = await readJson(join(root, ...parts));
        if (meta) rows.push({ ...meta, bytes: 1, har: `/api/captures/${id}?project=${project}`, index: `/api/captures/${id}?project=${project}&view=index` });
      }
      return [200, { captures: rows.slice(0, Number(url.searchParams.get('limit')) || 50) }];
    }

    return [404, { error: 'not found' }];
  }

  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = null;
    if (pieces.length) {
      try {
        const raw = Buffer.concat(pieces);
        body = JSON.parse((req.headers['x-netcapture-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
      } catch {
        body = null;
      }
    }
    const [status, payload] = await answer(req, url, body).catch((err) => [500, { error: String(err) }]);
    requests.push({ method: req.method, url, body, status });
    res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));

  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    /** Every file in the data directory, with what it holds. */
    async snapshot() {
      const out = {};
      for (const path of (await files(root)).sort()) out[path] = await readFile(join(root, path), 'utf8');
      return out;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** The lines verify() logged under one section's heading. */
function sectionOf(lines, title) {
  const rest = lines.slice(lines.indexOf(title) + 1);
  const end = rest.findIndex((line) => line && !line.startsWith(' '));
  return lines.includes(title) ? rest.slice(0, end === -1 ? undefined : end) : [];
}

/** Runs verify() against a stand-in, and what it sent, logged and left. */
async function run(refuse) {
  const server = await standIn(refuse);
  try {
    const before = await server.snapshot();
    const lines = [];
    await verify({ base: server.base, secret: SECRET, log: (text) => lines.push(...String(text).split('\n')) });
    const after = await server.snapshot();
    const uploads = server.requests.filter((r) => r.method === 'POST' && r.url.pathname === '/api/ingest');
    return {
      before,
      after,
      section: sectionOf(lines, 'v1 clarifications'),
      dottedUploads: uploads.filter((r) => dotsOnly(r.body?.captureId) || dotsOnly(r.body?.project)),
      dottedWrites: uploads.filter((r) => r.body?.op !== 'finish' && (dotsOnly(r.body?.captureId) || dotsOnly(r.body?.project))),
      dottedDeletes: server.requests.filter((r) => r.method === 'DELETE' && dotsOnly(r.url.searchParams.get('id'))),
    };
  } finally {
    await server.close();
  }
}

/** Requests as one line each: method, path and query, the upload's names, and the status. */
const sent = (requests) =>
  requests.map((r) => {
    const names = r.body ? ` ${JSON.stringify({ op: r.body.op, captureId: r.body.captureId, project: r.body.project })}` : '';
    return `${r.method} ${r.url.pathname}${r.url.search}${names} -> ${r.status}`;
  });

// --- a server of 1.0.0, and one that refuses such names on some routes -------
for (const [label, refuse] of [
  ['1.0.0', []],
  ['reads and deletes refused', ['read', 'delete']],
]) {
  const result = await run(refuse);
  check(`${label}: no start or chunk with a dot-only project or captureId is sent`, () =>
    assert.deepEqual(sent(result.dottedWrites), []));
  check(`${label}: no delete with a dot-only id is sent`, () => assert.deepEqual(sent(result.dottedDeletes), []));
  check(`${label}: every stored file is kept, unchanged, and nothing is left behind`, () =>
    assert.deepEqual(result.after, result.before));
  check(`${label}: the server is reported as not refusing such names`, () =>
    assert.ok(result.section.some((line) => line.startsWith('  FAIL')), result.section.join('\n')));
}

// --- a server that refuses such names on every route -------------------------
{
  const result = await run(['ingest', 'read', 'delete']);
  check('fixed: the starts with a dot-only project or captureId are sent, and refused', () => {
    const uploads = sent(result.dottedUploads);
    assert.ok(result.dottedWrites.length >= 2, JSON.stringify(uploads));
    assert.ok(result.dottedUploads.every((r) => r.status === 400), JSON.stringify(uploads));
  });
  check('fixed: every check under "v1 clarifications" passes', () => {
    assert.ok(result.section.filter((line) => line.startsWith('  ok')).length >= 4, result.section.join('\n'));
    assert.ok(!result.section.some((line) => line.startsWith('  FAIL')), result.section.join('\n'));
  });
  check('fixed: every stored file is kept, unchanged, and nothing is left behind', () =>
    assert.deepEqual(result.after, result.before));
}

console.log('verify safety');
console.log(results.join('\n'));
