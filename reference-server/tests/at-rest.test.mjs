// Objects at rest, gzipped or not. The application stores a capture's chunks
// and events gzip-compressed while it offers the blobs feature, and as they
// are without it, and the reference server stores them as they are; a data
// directory can hold both, as one written before compression at rest, or by
// the other server, does. Every read of either server must give the same
// capture whichever form each file is in: a stored object that begins with
// gzip's magic number, 1f 8b, is the gzip of its text, and any other is the
// text. JSON never begins so.
//
//   node reference-server/tests/at-rest.test.mjs
//   node reference-server/tests/at-rest.test.mjs <base-url> <data-dir>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes; and, when it has been built
// (`npm run build`), the application, the same way, with the blobs feature
// listed and as it is, without it. Given the address of a
// running server and the directory it stores captures in (NETCAPTURE_DIR for
// the application), it tests that server instead, with the secret in
// NETCAPTURE_SECRET, and deletes the capture it wrote.
//
// It uploads a capture, checks the form each of its files was stored in,
// reads it through every view, then compresses some of its files in place,
// and the others, and then none, reading it again each time.

import assert from 'node:assert/strict';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
  console.error('usage: at-rest.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const ID = '20261028T000000Z-at-rest';

const entry = (n, body) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 28, 12, 0, n)).toISOString(),
  time: n,
  request: { method: n % 2 ? 'POST' : 'GET', url: `https://shop.example.com/api/items/${n}`, headers: [], ...(n % 2 ? { postData: { mimeType: 'application/json', text: `{"q":${n}}` } } : {}) },
  response: { status: 200, headers: [], content: { size: body.length, mimeType: 'application/json', text: body } },
  _resourceType: 'Fetch',
  _tabId: 3,
});
const page = (id, onLoad) => ({ id, startedDateTime: new Date(Date.UTC(2026, 9, 28, 12)).toISOString(), title: `https://shop.example.com/${id}`, pageTimings: { onLoad }, _tabId: 3 });
const event = (i) => ({ id: `q7m2xa.${i}`, kind: 'click', t: Date.UTC(2026, 9, 28, 12, 0, i), tab: 3, detail: { text: `café ${i}` } });
const CHUNKS = [
  { seq: 1, entries: [entry(0, '{"items":[]}'), entry(1, '{"saved":true,"note":"café"}')], pages: [page('page_1', 900)], events: [event(0), event(1)] },
  { seq: 2, entries: [entry(2, '{"items":[1,2]}')], pages: [], events: [event(2)] },
  { seq: 3, entries: [entry(3, '{"items":[3]}')], pages: [page('page_1', 1200), page('page_2', 400)] },
];

function client(base) {
  const ingest = async (payload) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify(payload)),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const read = async (path) => {
    const res = await fetch(`${base}${path}`, { headers: { 'x-netcapture-secret': SECRET } });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* checked by the caller */
    }
    return { status: res.status, body };
  };
  const remove = () =>
    fetch(`${base}/api/captures?id=${ID}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => null);
  return { ingest, read, remove };
}

/** Every file of the capture, relative to the data directory. */
async function filesOf(dir) {
  const root = join(dir, 'captures', PROJECT, ID);
  return (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((item) => item.isFile() && !item.name.endsWith('.tmp'))
    .map((item) => join(item.parentPath, item.name))
    .sort();
}

const gzipped = (bytes) => bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

/** Rewrites each of `paths` in the form asked for: its gzip, or its text. */
async function store(paths, form) {
  for (const path of paths) {
    const bytes = await readFile(path);
    if (form === 'gzip' && !gzipped(bytes)) await writeFile(path, gzipSync(bytes));
    if (form === 'plain' && gzipped(bytes)) await writeFile(path, gunzipSync(bytes));
  }
}

/**
 * The capture as every view gives it, sizes aside: the listing row, the
 * index, each entry, a search of the bodies, the download, each chunk, and
 * with the events feature its events, each event, and each seq's events.
 * view=chunks gives sizes as stored, which change with the form; its seqs
 * and whether each seq has pages and events do not.
 */
async function views(api, events) {
  const capture = (query) => api.read(`/api/captures/${ID}?project=${PROJECT}${query}`);
  const listed = await api.read(`/api/captures?project=${PROJECT}&limit=200`);
  const { bytes: _bytes, ...row } = listed.body?.captures?.find((c) => c.id === ID) ?? {};
  const out = {
    row,
    index: await capture('&view=index'),
    entries: await Promise.all([0, 1, 2, 3].map((n) => capture(`&view=entry&n=${n}`))),
    search: await capture('&view=search&q=caf%C3%A9&in=body'),
    download: await capture(''),
    chunks: (await capture('&view=chunks')).body?.chunks?.map((c) => ({ seq: c.seq, pages: c.pages > 0, events: c.events > 0 })),
    chunk: await Promise.all([1, 2, 3].map((seq) => capture(`&view=chunk&seq=${seq}`))),
  };
  if (events) {
    out.events = await capture('&view=events');
    out.event = await Promise.all([0, 1, 2].map((n) => capture(`&view=event&n=${n}`)));
  }
  return out;
}

/** The sizes view=chunks lists for each seq, and those of its files on disk. */
async function sizes(api, dir) {
  const listed = (await api.read(`/api/captures/${ID}?project=${PROJECT}&view=chunks`)).body?.chunks ?? [];
  const onDisk = async (kind, seq) =>
    (await stat(join(dir, 'captures', PROJECT, ID, kind, `${String(seq).padStart(6, '0')}.json`)).catch(() => ({ size: 0 }))).size;
  const disk = [];
  for (const { seq } of listed) disk.push({ seq, bytes: await onDisk('chunks', seq), pages: await onDisk('pages', seq), events: await onDisk('events', seq) });
  return { listed, disk };
}

/**
 * `compressed` is what the server stores gzipped: chunks and events when it
 * is the application and offers blobs, nothing otherwise. `blobs`, when it
 * is given, is whether the server must offer them.
 */
async function serverChecks(label, base, dir, { blobs } = {}) {
  const api = client(base);
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    const events = Array.isArray(caps.features) && caps.features.includes('events');
    if (blobs !== undefined) {
      check(`${label}: the handshake ${blobs ? 'lists' : 'does not list'} the blobs feature`, () =>
        assert.equal(caps.features?.includes('blobs'), blobs, JSON.stringify(caps.features)));
    }
    const compressed = caps.server === 'netcapture' && caps.features?.includes('blobs') ? ['chunks', 'events'] : [];
    await api.ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'at rest', startedAt: new Date(Date.UTC(2026, 9, 28, 12)).toISOString() });
    for (const chunk of CHUNKS) {
      const reply = await api.ingest({ op: 'chunk', captureId: ID, project: PROJECT, ...chunk });
      if (reply.status !== 200) throw new Error(`chunk ${chunk.seq}: ${reply.status} ${JSON.stringify(reply.body)}`);
    }
    await api.ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 4, chunks: 3, events: 3 });
    const files = await filesOf(dir);
    const forms = {};
    for (const path of files) {
      const kind = /[\\/](chunks|pages|events)[\\/]/.exec(path)?.[1] ?? 'meta';
      (forms[kind] ??= new Set()).add(gzipped(await readFile(path)) ? 'gzip' : 'plain');
    }
    check(`${label}: ${compressed.length ? 'chunks and events are stored gzipped, pages and metadata as they are' : 'every file is stored as it is'}`, () =>
      assert.deepEqual(
        Object.fromEntries(Object.entries(forms).map(([kind, set]) => [kind, [...set]])),
        Object.fromEntries(['meta', 'chunks', 'pages', ...(events ? ['events'] : [])].sort().map((kind) => [kind, [compressed.includes(kind) ? 'gzip' : 'plain']])),
      ));
    const first = await views(api, events);
    check(`${label}: the capture reads back whole, as stored`, () => {
      assert.equal(first.index.body?.count, 4, JSON.stringify(first.index.body));
      assert.deepEqual(first.download.body?.log?.entries, CHUNKS.flatMap((c) => c.entries));
      assert.equal(first.search.body?.hits, 1, JSON.stringify(first.search.body));
      if (events) assert.equal(first.events.body?.count, 3, JSON.stringify(first.events.body));
    });

    // Some files of each kind compressed, the others not.
    const some = files.filter((path) => /(chunks[\\/]000002|events[\\/]000001|pages[\\/]000003|meta)\.json$/.test(path));
    await store(files, 'plain');
    await store(some, 'gzip');
    const mixed = await views(api, events);
    check(`${label}: with some of its files gzipped, every view reads the capture as before`, () => assert.deepEqual(mixed, first));
    const mixedSizes = await sizes(api, dir);
    check(`${label}: view=chunks lists the sizes of the files as they are stored`, () => assert.deepEqual(mixedSizes.listed, mixedSizes.disk));

    await store(files, 'gzip');
    const all = await views(api, events);
    check(`${label}: with every file gzipped, too`, () => assert.deepEqual(all, first));

    await store(files, 'plain');
    const none = await views(api, events);
    check(`${label}: and with none`, () => assert.deepEqual(none, first));
  } finally {
    await api.remove();
  }
}

try {
  if (given) {
    const base = given.replace(/\/+$/, '');
    await waitUp(base);
    await serverChecks(given, base, givenDir);
  } else {
    const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-at-rest-' });
    try {
      await serverChecks('reference server', server.base, server.dir);
    } finally {
      await server.stop();
    }
    if (applicationBuilt()) {
      const app = await startApplication({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-at-rest-app-' });
      try {
        await serverChecks('application, NETCAPTURE_FEATURES="policy,events,blobs"', app.base, app.dir, { blobs: true });
      } finally {
        await app.stop();
      }
      // By default the application does not list blobs, with filesystem
      // storage as on Vercel, and so stores everything as it did before
      // compression at rest, which a server of an earlier release still
      // reads: a deployment that has not turned blobs on can be rolled back.
      const off = await startApplication({ secret: SECRET, name: 'netcapture-at-rest-app-' });
      try {
        await serverChecks('application, NETCAPTURE_FEATURES unset', off.base, off.dir, { blobs: false });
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

console.log(`at rest (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
