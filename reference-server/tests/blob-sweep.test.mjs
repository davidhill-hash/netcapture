// The blobs feature's reports and sweeps, on a real server with filesystem
// storage. GET /api/captures?view=blobs walks a project a page at a time, its
// blobs and then the digests the refs files of its captures list, for a
// client to join, or without a project every project that has blobs, and no
// page reads more than a bounded number of refs files; DELETE with view=blobs
// sweeps a project, removing the blobs no refs file lists that were uploaded
// more than `grace` seconds before (a day unless it says), and nothing when
// the project is written while it runs, which it answers with 409.
//
//   node reference-server/tests/blob-sweep.test.mjs
//   node reference-server/tests/blob-sweep.test.mjs <base-url> <data-dir>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes, with the feature listed,
// and without it; and, when it has been built (`npm run build`), the
// application, the same way. Given the address of a running server that
// advertises the feature, and the directory it stores captures in
// (NETCAPTURE_DIR for the application), it tests that server instead, with
// the secret in NETCAPTURE_SECRET, in projects whose names are unique to the
// run, which it sweeps empty and deletes. CI runs it against the application.
//
// The races are made to happen, not hoped for. A sweep reads every refs file
// its first listing names before it lists the project again, so the test puts
// a named pipe (a FIFO) where a refs file would be: the sweep's read of it
// waits until the test has written to the project, which a writer that can
// open the pipe without blocking shows the sweep is waiting for. The test then
// removes the pipe's name, so that it is not in the second listing, writes a
// refs list into it and closes it, and the sweep goes on to its check. A sweep
// paused so while nothing is written removes what it chose; one paused while
// a chunk, a start, a finish or a blob upload is stored removes nothing.
// Those paused sweeps are what tests the write check: each fails without it.
// Sweeps that run while clients upload, beside each other, are checked too,
// for what load does: every sweep answers, with 200 or 409, every blob a
// stored chunk refers to is kept, and the old blobs go once the clients
// stop. The blobs those clients send are kept by the grace and by the rule
// that a sweep never chooses a blob stored after it began, so that check
// passes with the write check removed.
//
// A sweep then removes the directories it left empty, which an upload to the
// project may be making at that moment. The servers this test starts are
// given dir-race-preload.mjs, which makes that happen to an upload on
// demand: the upload must make them again and store its blob.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { applicationBuilt, makeUnreadable, startApplication, startReferenceServer, waitUp } from './helpers.mjs';

/** Makes the first mkdir() of each blob directory of a project named dir-race-* fail as a sweep's removal of it would. */
const DIR_RACE = new URL('./dir-race-preload.mjs', import.meta.url).href;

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
  console.error('usage: blob-sweep.test.mjs [<base-url> <data-dir>]');
  process.exit(2);
}
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}

/** In every project's name and every blob's content, so that no two runs, and no real data, share either. */
const RUN = randomUUID().slice(0, 8);
const DAY = 86_400;
const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const utf8 = (text) => Buffer.from(text, 'utf8');
/** Bytes unique to the run and to `name`. */
const content = (name, size = 2000) => utf8(`${name} ${RUN} `.padEnd(size, name.slice(0, 1)));

/** When the test's last write was answered, by the clock, in milliseconds. */
let lastWrite = 0;
/**
 * Waits until the clock has passed the millisecond of the last write: a
 * sweep that begins in the millisecond of a write takes that write for one
 * made while it runs, as a store's time is no finer than that.
 */
async function afterWrites() {
  while (Date.now() <= lastWrite) await new Promise((done) => setTimeout(done, 1));
}

function client(base) {
  const headers = { 'x-netcapture-secret': SECRET };
  const ingest = async (payload) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { ...headers, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify(payload)),
    });
    const body = await res.json().catch(() => null);
    if (payload.op !== 'have') lastWrite = Date.now();
    return { status: res.status, body };
  };
  const call = async (method, query) => {
    const res = await fetch(`${base}/api/captures?${query}`, { method, headers });
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };
  /** Uploads `bytes` to `project` as a blob, as text when they are UTF-8 and as data otherwise. */
  const upload = async (project, bytes, { asData = false } = {}) => {
    const text = bytes.toString('utf8');
    const asText = !asData && Buffer.from(text, 'utf8').equals(bytes);
    const reply = await ingest({
      op: 'blob',
      captureId: 'blob-sweep',
      project,
      digest: sha(bytes),
      bytes: bytes.length,
      ...(asText ? { text } : { data: bytes.toString('base64') }),
    });
    assert.equal(reply.status, 200, `blob upload: ${JSON.stringify(reply.body)}`);
    return sha(bytes);
  };
  /** Which of `digests` the project lacks, asked 100 at a time, as many as one `have` takes. */
  const have = async (project, digests) => {
    const missing = [];
    for (let i = 0; i < digests.length || i === 0; i += 100) {
      const reply = await ingest({ op: 'have', captureId: 'blob-sweep', project, digests: digests.slice(i, i + 100) });
      assert.equal(reply.status, 200, `have: ${JSON.stringify(reply.body)}`);
      missing.push(...reply.body.missing);
    }
    return missing;
  };
  const start = (project, id) => ingest({ op: 'start', captureId: id, project, label: 'blob sweep', startedAt: new Date().toISOString() });
  const chunk = (project, id, seq, entries, events) => ingest({ op: 'chunk', captureId: id, project, seq, entries, pages: [], ...(events ? { events } : {}) });
  const finish = (project, id) => ingest({ op: 'finish', captureId: id, project, entries: 1, chunks: 1 });
  /** One page of view=blobs, `query` after the view. */
  const page = (query, cursor) => call('GET', `view=blobs${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  /** Every page of a walk, or the first answer that is no page: { status, headers, pages, body }, where a refusal's body is its own. */
  const walk = async (query) => {
    const pages = [];
    let res;
    do {
      res = await page(query, pages.at(-1)?.cursor);
      if (res.status !== 200) return { ...res, pages };
      pages.push(res.body);
    } while (res.body.cursor);
    return { ...res, pages };
  };
  /**
   * What a client makes of a whole walk of `project`: the digests its
   * captures refer to joined with its blobs, and those no capture refers to
   * that were uploaded at least `grace` seconds ago.
   */
  const report = async (project, grace = DAY, limit) => {
    const walked = await walk(`&project=${project}${limit ? `&limit=${limit}` : ''}`);
    if (walked.status !== 200) return walked;
    const size = (blobs) => blobs.reduce((sum, blob) => sum + blob.bytes, 0);
    const blobs = walked.pages.flatMap((one) => one.blobs);
    const refs = new Set(walked.pages.flatMap((one) => one.refs));
    const unreferenced = blobs.filter((blob) => !refs.has(blob.digest));
    const removable = unreferenced.filter((blob) => blob.age >= grace);
    return {
      ...walked,
      body: {
        project,
        blobs: blobs.length,
        bytes: size(blobs),
        referenced: blobs.length - unreferenced.length,
        unreferenced: unreferenced.length,
        unreferencedBytes: size(unreferenced),
        grace,
        removable: removable.length,
        removableBytes: size(removable),
      },
    };
  };
  /** Every project that has blobs, its rows of every page added up, by name. */
  const totals = async (limit) => {
    const walked = await walk(limit ? `&limit=${limit}` : '');
    const rows = new Map();
    for (const { project, blobs, bytes } of walked.pages.flatMap((one) => one.projects)) {
      const row = rows.get(project) ?? { project, blobs: 0, bytes: 0 };
      rows.set(project, { project, blobs: row.blobs + blobs, bytes: row.bytes + bytes });
    }
    return { ...walked, body: { projects: [...rows.values()].sort((a, b) => (a.project < b.project ? -1 : 1)) } };
  };
  const sweep = async (project, grace) => {
    await afterWrites();
    return call('DELETE', `view=blobs&project=${project}${grace === undefined ? '' : `&grace=${grace}`}`);
  };
  const remove = async (project, id) => {
    const res = await call('DELETE', `id=${id}&project=${project}`);
    lastWrite = Date.now();
    return res;
  };
  const download = async (project, id) => {
    const res = await fetch(`${base}/api/captures/${id}?project=${project}`, { headers });
    return res.json();
  };
  return { ingest, upload, have, start, chunk, finish, page, walk, report, totals, sweep, remove, download };
}

/** An entry whose response refers to blob `digest` of `bytes` bytes, or holds a short text with no digest. */
const entry = (n, digest, bytes) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 28, 12, 0, n)).toISOString(),
  time: 5,
  request: { method: 'GET', url: `https://shop.example.com/assets/${n}.js`, headers: [] },
  response: {
    status: 200,
    headers: [],
    content: digest ? { size: bytes, mimeType: 'application/javascript', _blob: { digest, bytes } } : { size: 2, mimeType: 'text/plain', text: 'hi' },
  },
});

/** The file of a project's blob, under the data directory. */
const blobFile = (dir, project, digest) => join(dir, 'blobs', project, 'sha256', digest.slice(7, 9), digest.slice(7));
const exists = (path) => stat(path).then(() => true, () => false);
/** Makes a blob look uploaded `seconds` ago. */
async function age(dir, project, digest, seconds) {
  const when = new Date(Date.now() - seconds * 1000);
  await utimes(blobFile(dir, project, digest), when, when);
  lastWrite = Date.now();
}

/** Every file under `path`, relative to it, sorted. */
async function filesUnder(path) {
  const items = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []);
  return items.filter((item) => !item.isDirectory()).map((item) => join(item.parentPath, item.name).slice(path.length + 1)).sort();
}

/**
 * Starts a sweep of `project` and holds it at its read of the refs files:
 * a FIFO in a capture of the project of its own, named as a refs file is,
 * which the sweep's first listing names and its read waits on. Resolves,
 * once the sweep is waiting, to { release, reply }: release() takes the
 * FIFO's name away, so that the second listing does not have it, writes a
 * list of no digests into it and closes it, which lets the sweep go on;
 * reply is the sweep's response.
 */
async function pausedSweep(api, dir, project, grace = 0) {
  const fifo = join(dir, 'captures', project, 'zzzz-pause', 'refs', '000001', `${'0'.repeat(64)}.json`);
  await mkdir(join(fifo, '..'), { recursive: true });
  execFileSync('mkfifo', [fifo]);
  const reply = api.sweep(project, grace);
  let fd;
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      // With O_NONBLOCK, opening a FIFO to write fails with ENXIO until a
      // reader has it open, or is opening it: the sweep, here.
      fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
      break;
    } catch (err) {
      if (err.code !== 'ENXIO') throw err;
      if (Date.now() > deadline) {
        await unlink(fifo).catch(() => {});
        throw new Error(`the sweep did not read the refs files within 15 s: ${JSON.stringify((await reply).body)}`);
      }
      await new Promise((done) => setTimeout(done, 5));
    }
  }
  const release = async () => {
    await unlink(fifo);
    writeSync(fd, '[]');
    closeSync(fd);
    await rm(join(dir, 'captures', project, 'zzzz-pause'), { recursive: true, force: true });
  };
  return { release, reply };
}

/** The `_blobMissing` and `text` of each entry's response in a download, in order. */
const bodiesOf = (har) => (har?.log?.entries ?? []).map((e) => ({ text: e.response?.content?.text, missing: e.response?.content?._blobMissing === true }));

async function featureChecks(label, base, dir, { events }) {
  const api = client(base);
  const P = `sweep-${RUN}`;
  const Q = `sweep-other-${RUN}`;
  const A = '20261028T120000Z-sweep-a';
  const projects = [P, Q];
  /** A project of the run's own, for one race, swept empty and deleted at the end. */
  const newProject = (name) => {
    const full = `sweep-${name}-${RUN}`;
    projects.push(full);
    return full;
  };
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    check(`${label}: the handshake lists view=blobs with view=blob`, () => assert.ok(caps.views.includes('blob') && caps.views.includes('blobs'), JSON.stringify(caps.views)));

    // P: a capture whose chunks refer to R1 and R2, two blobs no capture
    // refers to, U1 uploaded two days ago and U2 now, and in Q the same
    // bytes as U1, two days old, in a project with no capture.
    const B = Object.fromEntries(['r1', 'r2', 'u1', 'u2'].map((name) => [name, content(name)]));
    const D = {};
    for (const [name, bytes] of Object.entries(B)) D[name] = await api.upload(P, bytes, { asData: name === 'r2' });
    await api.upload(Q, B.u1);
    await age(dir, P, D.u1, 2 * DAY);
    await age(dir, Q, D.u1, 2 * DAY);
    await api.start(P, A);
    const c1 = await api.chunk(P, A, 1, [entry(0, D.r1, B.r1.length)]);
    // R2 from an event's detail on a server with the events feature, from a request's body otherwise.
    const c2 = events
      ? await api.chunk(P, A, 2, [entry(1)], [{ id: `${RUN}.1`, kind: 'snapshot', t: 1, detail: { doc: { _blob: { digest: D.r2, bytes: B.r2.length } } } }])
      : await api.chunk(P, A, 2, [{ ...entry(1), request: { ...entry(1).request, postData: { mimeType: 'application/octet-stream', _encoding: 'base64', _blob: { digest: D.r2, bytes: B.r2.length } } } }]);
    check(`${label}: the chunks that refer to blobs are stored`, () => assert.ok(c1.body?.refs === 1 && c2.body?.refs === 1, JSON.stringify([c1.body, c2.body])));

    const size = async (project, digest) => (await stat(blobFile(dir, project, digest))).size;
    const stored = {};
    for (const name of Object.keys(B)) stored[name] = await size(P, D[name]);

    const r = await api.report(P);
    check(`${label}: a project's report counts its blobs, those its captures refer to, and those a sweep would remove, by their stored size`, () => {
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-netcapture-protocol'), '1');
      assert.deepEqual(r.body, {
        project: P,
        blobs: 4,
        bytes: stored.r1 + stored.r2 + stored.u1 + stored.u2,
        referenced: 2,
        unreferenced: 2,
        unreferencedBytes: stored.u1 + stored.u2,
        grace: DAY,
        removable: 1,
        removableBytes: stored.u1,
      });
    });
    const r0 = await api.report(P, 0);
    check(`${label}: with grace=0, the report counts every unreferenced blob as one a sweep would remove`, () =>
      assert.deepEqual([r0.body?.grace, r0.body?.removable, r0.body?.removableBytes], [0, 2, stored.u1 + stored.u2]));
    const all = await api.totals();
    check(`${label}: without a project, the report lists every project that has blobs, one with no capture included`, () => {
      assert.equal(all.status, 200);
      const rows = all.body.projects.filter((row) => projects.includes(row.project));
      assert.deepEqual(rows, [
        { project: Q, blobs: 1, bytes: stored.u1 },
        { project: P, blobs: 4, bytes: stored.r1 + stored.r2 + stored.u1 + stored.u2 },
      ].sort((a, b) => (a.project < b.project ? -1 : 1)));
      const names = all.body.projects.map((row) => row.project);
      assert.deepEqual(names, [...names].sort(), 'by name');
    });
    const listed = await fetch(`${base}/api/captures?view=projects`, { headers: { 'x-netcapture-secret': SECRET } }).then((res) => res.json());
    check(`${label}: a project that has blobs and no capture is still not a project in view=projects`, () => assert.ok(!listed.projects.some((p) => p.project === Q), JSON.stringify(listed)));

    const bySingles = await api.report(P, DAY, 1);
    const singleTotals = await api.totals(1);
    check(`${label}: with limit=1, no page holds more than one blob, or more than the digests of one refs file, and the walk comes to the same`, () => {
      assert.equal(bySingles.status, 200);
      assert.deepEqual(bySingles.body, r.body);
      for (const one of bySingles.pages) {
        assert.ok(one.blobs.length <= 1, JSON.stringify(one));
        assert.ok(one.refs.length <= 1, JSON.stringify(one));
      }
      assert.ok(bySingles.pages.length >= 6, `${bySingles.pages.length} pages`);
    });
    check(`${label}: a page holds blobs or references, the blobs first, and the last alone has no cursor`, () => {
      const kinds = r.pages.map((one) => (one.blobs.length ? 'blobs' : one.refs.length ? 'refs' : 'none'));
      assert.ok(kinds.lastIndexOf('blobs') < kinds.indexOf('refs'), kinds.join());
      assert.ok(r.pages.every((one) => one.project === P && Array.isArray(one.blobs) && Array.isArray(one.refs)), JSON.stringify(r.pages));
      assert.ok(r.pages.slice(0, -1).every((one) => typeof one.cursor === 'string' && one.cursor));
      assert.equal(r.pages.at(-1).cursor, undefined);
    });
    check(`${label}: a blob in a page says its digest, its stored size and its age in whole seconds`, () => {
      const rows = r.pages.flatMap((one) => one.blobs);
      const u1 = rows.find((row) => row.digest === D.u1);
      assert.deepEqual(Object.keys(u1).sort(), ['age', 'bytes', 'digest']);
      assert.equal(u1.bytes, stored.u1);
      assert.ok(u1.age >= 2 * DAY && u1.age < 2 * DAY + 3600, String(u1.age));
      assert.ok(rows.find((row) => row.digest === D.u2).age < 3600);
    });
    check(`${label}: without a project, limit=1 pages the list too, and a project's rows add up across its pages`, () => {
      assert.ok(singleTotals.pages.length >= 5, `${singleTotals.pages.length} pages`);
      assert.deepEqual(singleTotals.body.projects.filter((row) => projects.includes(row.project)), all.body.projects.filter((row) => projects.includes(row.project)));
    });

    const refused = [];
    const otherCursor = (await api.page(`&project=${Q}&limit=1`)).body.cursor;
    const listCursor = (await api.page('&limit=1')).body.cursor;
    for (const [method, query] of [
      ['GET', 'view=blobs&project=..'],
      ['GET', 'view=blobs&project=.'],
      ['GET', `view=blobs&project=${P}&limit=0`],
      ['GET', `view=blobs&project=${P}&limit=-1`],
      ['GET', `view=blobs&project=${P}&limit=1.5`],
      ['GET', `view=blobs&project=${P}&limit=`],
      ['GET', `view=blobs&project=${P}&cursor=not-a-cursor`],
      ['GET', `view=blobs&project=${P}&cursor=`],
      ['GET', `view=blobs&project=${P}&cursor=${encodeURIComponent(otherCursor)}`],
      ['GET', `view=blobs&project=${P}&cursor=${encodeURIComponent(listCursor)}`],
      ['GET', `view=blobs&cursor=${encodeURIComponent(otherCursor)}`],
      ['DELETE', 'view=blobs'],
      ['DELETE', 'view=blobs&project='],
      ['DELETE', 'view=blobs&project=..'],
      ['DELETE', 'view=blobs&project=...'],
      ['DELETE', `view=blobs&project=${P}&grace=abc`],
      ['DELETE', `view=blobs&project=${P}&grace=-0`],
    ]) {
      const res = await fetch(`${base}/api/captures?${query}`, { method, headers: { 'x-netcapture-secret': SECRET } });
      if (res.status !== 400) refused.push(`${method} ${query}: ${res.status}`);
    }
    check(`${label}: a page or a sweep with a project made only of dots, a page with a malformed limit or cursor, or the cursor of another walk, and a sweep with a malformed grace or without a project, are 400`, () => assert.deepEqual(refused, []));
    const noSecret = await fetch(`${base}/api/captures?view=blobs&project=${P}`, { method: 'DELETE' });
    check(`${label}: a sweep without the secret is 401`, () => assert.equal(noSecret.status, 401));
    const stillAll = await api.have(P, Object.values(D));
    check(`${label}: ... every blob of the project is still there`, () => assert.deepEqual(stillAll, []));

    const s1 = await api.sweep(P);
    check(`${label}: a sweep removes the unreferenced blobs uploaded more than a day ago, and keeps the rest`, () => {
      assert.equal(s1.status, 200, JSON.stringify(s1.body));
      assert.deepEqual(s1.body, { ok: true, removed: 1, bytes: stored.u1, kept: 3, keptBytes: stored.r1 + stored.r2 + stored.u2 });
    });
    const after1 = await api.have(P, Object.values(D));
    const inQ = await api.have(Q, [D.u1]);
    check(`${label}: ... have then reports the blob it removed missing, and the others present`, () => assert.deepEqual(after1, [D.u1]));
    check(`${label}: ... and the same bytes in another project are still there`, () => assert.deepEqual(inQ, []));
    const s2 = await api.sweep(P, 0);
    check(`${label}: a sweep with grace=0 removes every blob no capture refers to, however new`, () =>
      assert.deepEqual(s2.body, { ok: true, removed: 1, bytes: stored.u2, kept: 2, keptBytes: stored.r1 + stored.r2 }));
    const s3 = await api.sweep(P, 0);
    check(`${label}: a sweep with nothing to remove removes nothing`, () => assert.deepEqual(s3.body, { ok: true, removed: 0, bytes: 0, kept: 2, keptBytes: stored.r1 + stored.r2 }));
    const kept = await api.have(P, [D.r1, D.r2]);
    const har = await api.download(P, A);
    check(`${label}: the blobs a capture refers to stay, from its entries${events ? " and its events' detail" : ''}, and read back`, () => {
      assert.deepEqual(kept, []);
      assert.equal(har.log.entries[0].response.content.text, B.r1.toString('utf8'));
    });

    // A seq sent again without the reference keeps the refs file it had, and with it the blob.
    const resent = await api.chunk(P, A, 1, [entry(0)]);
    const s4 = await api.sweep(P, 0);
    const afterResend = await api.have(P, [D.r1]);
    check(`${label}: a blob a seq referred to before it was sent again without it stays while the capture does`, () => {
      assert.equal(resent.body?.refs, 0);
      assert.equal(s4.body?.removed, 0);
      assert.deepEqual(afterResend, []);
    });

    // A refs file that cannot be read, or holds no list, stops the sweep before it removes anything.
    const U3 = await api.upload(P, content('u3'));
    const refsDir = join(dir, 'captures', P, A, 'refs', '000001');
    const [refsName] = await readdir(refsDir);
    const refsPath = join(refsDir, refsName);
    const restore = await makeUnreadable(refsPath);
    let unreadable;
    let unreadableReport;
    try {
      unreadable = await api.sweep(P, 0);
      unreadableReport = await api.report(P, 0);
    } finally {
      await restore();
    }
    const original = await readFile(refsPath);
    await writeFile(refsPath, '{"not":"a list"}');
    const junk = await api.sweep(P, 0);
    await writeFile(refsPath, original);
    const afterFailures = await api.have(P, [U3, D.r1]);
    check(`${label}: a refs file that cannot be read fails the sweep, and the report, with nothing removed`, () => {
      assert.ok(unreadable.status >= 500, `${unreadable.status} ${JSON.stringify(unreadable.body)}`);
      assert.ok(unreadableReport.status >= 500, `${unreadableReport.status}`);
    });
    check(`${label}: so does one that holds anything but a list of digests`, () => assert.ok(junk.status >= 500, `${junk.status} ${JSON.stringify(junk.body)}`));
    check(`${label}: ... and every blob is still there`, () => assert.deepEqual(afterFailures, []));

    // The capture's deletion leaves its blobs unreferenced, which a sweep then removes.
    await api.remove(P, A);
    const s5 = await api.sweep(P, 0);
    const gone = await api.have(P, [D.r1, D.r2, U3]);
    const totalsAfter = await api.totals();
    check(`${label}: once the capture that refers to blobs is deleted, a sweep removes them`, () => {
      assert.equal(s5.body?.removed, 3, JSON.stringify(s5.body));
      assert.deepEqual(gone.sort(), [D.r1, D.r2, U3].sort());
    });
    check(`${label}: a project whose blobs are all removed is no longer in the report of every project`, () =>
      assert.ok(!totalsAfter.body.projects.some((row) => row.project === P), JSON.stringify(totalsAfter.body)));
    check(`${label}: a sweep of a project leaves another project's blobs as they were`, () => assert.ok(totalsAfter.body.projects.some((row) => row.project === Q && row.blobs === 1)));

    // Names made only of dots never reach outside blobs/: nothing outside the projects swept is removed.
    const before = await filesUnder(dir);
    for (const name of ['.', '..', '...']) {
      await fetch(`${base}/api/captures?view=blobs&project=${name}&grace=0`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } });
      await fetch(`${base}/api/captures?view=blobs&project=${encodeURIComponent(name)}%2F..&grace=0`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } });
    }
    const afterDots = await filesUnder(dir);
    check(`${label}: a sweep with a project made only of dots removes nothing anywhere`, () => assert.deepEqual(afterDots, before));

    // --- races, each in a project of its own --------------------------------
    /** A project with one blob no capture refers to, uploaded two days ago, which a sweep chooses. */
    const chosenIn = async (name) => {
      const project = newProject(name);
      const bytes = content(`chosen ${name}`);
      const digest = await api.upload(project, bytes);
      await age(dir, project, digest, 2 * DAY);
      return { project, digest, bytes };
    };

    {
      const { project: R, digest } = await chosenIn('control');
      const { release, reply } = await pausedSweep(api, dir, R);
      await release();
      const res = await reply;
      const missing = await api.have(R, [digest]);
      check(`${label}: a sweep held at its read of the refs files, while nothing is written, removes what it chose`, () => {
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.removed, 1);
        assert.deepEqual(missing, [digest]);
      });
    }

    const races = [
      [
        'a new capture starts and stores a chunk that refers to the blob the sweep chose',
        async (R, digest, bytes) => {
          await api.start(R, '20261028T130000Z-new');
          return api.chunk(R, '20261028T130000Z-new', 1, [entry(0, digest, bytes.length)]);
        },
      ],
      [
        'a chunk of a capture recording since before the sweep refers to the blob the sweep chose',
        async (R, digest, bytes) => api.chunk(R, '20261028T120000Z-live', 2, [entry(1, digest, bytes.length)]),
        async (R) => {
          await api.start(R, '20261028T120000Z-live');
          await api.chunk(R, '20261028T120000Z-live', 1, [entry(0)]);
        },
      ],
      ['a capture starts', async (R) => api.start(R, '20261028T140000Z-started')],
      [
        'a capture finishes',
        async (R) => api.finish(R, '20261028T120000Z-finished'),
        async (R) => {
          await api.start(R, '20261028T120000Z-finished');
          await api.chunk(R, '20261028T120000Z-finished', 1, [entry(0)]);
        },
      ],
      ['another blob is uploaded', async (R) => ({ status: 200, body: { digest: await api.upload(R, content(`new in ${R}`)) } })],
      ['the blob the sweep chose is uploaded again', async (R, digest, bytes) => ({ status: 200, body: { digest: await api.upload(R, bytes) } })],
    ];
    for (const [i, [what, write, setup]] of races.entries()) {
      const { project: R, digest, bytes } = await chosenIn(`race${i}`);
      if (setup) await setup(R);
      const { release, reply } = await pausedSweep(api, dir, R);
      let wrote;
      try {
        wrote = await write(R, digest, bytes);
      } finally {
        await release();
      }
      const res = await reply;
      const present = await api.have(R, [digest]);
      check(`${label}: a sweep during which ${what} removes nothing, and answers 409 with when to retry`, () => {
        assert.equal(wrote.status, 200, JSON.stringify(wrote.body));
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.error, 'project written during sweep');
        assert.ok(Number.isSafeInteger(res.body.retryAfter) && res.body.retryAfter > 0, JSON.stringify(res.body));
        assert.equal(res.headers.get('retry-after'), String(res.body.retryAfter));
        assert.equal(res.headers.get('x-netcapture-protocol'), '1');
        assert.deepEqual(present, []);
      });
      if (i === 0) {
        const read = await api.download(R, '20261028T130000Z-new');
        check(`${label}: ... and the new capture reads the blob back`, () => assert.deepEqual(bodiesOf(read), [{ text: bytes.toString('utf8'), missing: false }]));
        // Once the project is quiet, the next sweep keeps the blob, which a capture now refers to.
        const again = await api.sweep(R, 0);
        check(`${label}: ... and a sweep after it keeps the blob, which a capture now refers to`, () => assert.deepEqual([again.status, again.body?.removed, again.body?.kept], [200, 0, 1]));
      }
    }

    for (const [what, where] of [
      ['a refs file', (R) => join(dir, 'captures', R, '20261028T180000Z-pending', 'refs', '000001', `${'a'.repeat(64)}.json.${randomUUID()}.tmp`)],
      ['a blob', (R) => join(dir, 'blobs', R, 'tmp', `${randomUUID()}.tmp`)],
    ]) {
      // A write in progress when the sweep checks, its temporary file the
      // same in both listings, as when its flush to disk outlasts the
      // sweep's reads, is renamed into place after the check: the sweep
      // takes it for a write, as it takes one that shows. The temporary
      // file of a write that never finished, over an hour old, stops none.
      const { project: R, digest } = await chosenIn(`pending-${what.split(' ')[1]}`);
      const tmp = where(R);
      await mkdir(join(tmp, '..'), { recursive: true });
      await writeFile(tmp, JSON.stringify([digest]));
      const res = await api.sweep(R, 0);
      const present = await api.have(R, [digest]);
      const old = new Date(Date.now() - 2 * 3600 * 1000);
      await utimes(tmp, old, old);
      const later = await api.sweep(R, 0);
      await rm(tmp, { force: true });
      check(`${label}: a sweep that finds ${what} being written when it checks removes nothing, and answers 409`, () => {
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.deepEqual(present, []);
      });
      check(`${label}: ... and one that finds what a write of ${what} that never finished left, over an hour ago, goes on`, () =>
        assert.deepEqual([later.status, later.body?.removed], [200, 1], JSON.stringify(later.body)));
    }

    {
      // No page reads more than a bounded number of refs files, however
      // many the project has, and it reads them from where the last page
      // ended. The files are written straight into the directory, as
      // uploads leave them, each listing a digest of its own.
      const R = newProject('refs-page');
      const listed = [];
      for (let n = 0; n < 450; n++) {
        const digest = sha(utf8(`refs page ${RUN} ${n}`));
        const name = sha(utf8(`refs file ${n}`)).slice(7);
        const file = join(dir, 'captures', R, `20261028T19${String(n % 7).padStart(4, '0')}Z-pages`, 'refs', String(n + 1).padStart(6, '0'), `${name}.json`);
        await mkdir(join(file, '..'), { recursive: true });
        await writeFile(file, JSON.stringify([digest]));
        listed.push(digest);
      }
      const walked = await api.walk(`&project=${R}`);
      const reached = walked.pages.flatMap((one) => one.refs);
      check(`${label}: 450 refs files take three pages of references, of 200 at most`, () => {
        assert.equal(walked.status, 200, JSON.stringify(walked.body));
        const sizes = walked.pages.filter((one) => one.refs.length).map((one) => one.refs.length);
        assert.deepEqual(sizes, [200, 200, 50]);
      });
      check(`${label}: ... which between them list every digest, each once`, () => assert.deepEqual([...reached].sort(), [...listed].sort()));

      const big = newProject('refs-bytes');
      const many = Array.from({ length: 30_000 }, (_, n) => sha(utf8(`refs bytes ${RUN} ${n}`)));
      for (const seq of ['000001', '000002']) {
        const file = join(dir, 'captures', big, '20261028T200000Z-big', 'refs', seq, `${sha(utf8(seq)).slice(7)}.json`);
        await mkdir(join(file, '..'), { recursive: true });
        await writeFile(file, JSON.stringify(many));
      }
      const bigWalk = await api.walk(`&project=${big}`);
      check(`${label}: two refs files of more than a page's bytes come in a page each`, () => {
        assert.equal(bigWalk.status, 200, JSON.stringify(bigWalk.body));
        assert.deepEqual(bigWalk.pages.filter((one) => one.refs.length).map((one) => one.refs.length), [many.length, many.length]);
      });

      // Captures with no refs still have to be looked at, and no page looks
      // at more than a thousand directories: the walk goes on in the next.
      const sparse = newProject('refs-dirs');
      const empties = [];
      for (let n = 0; n < 1100; n++) empties.push(mkdir(join(dir, 'captures', sparse, `20261028T21${String(n).padStart(5, '0')}Z-none`, 'chunks'), { recursive: true }));
      await Promise.all(empties);
      const lastFile = join(dir, 'captures', sparse, '20261028T23000000Z-last', 'refs', '000001', `${'b'.repeat(64)}.json`);
      await mkdir(join(lastFile, '..'), { recursive: true });
      const farDigest = sha(utf8(`refs dirs ${RUN}`));
      await writeFile(lastFile, JSON.stringify([farDigest]));
      const sparseWalk = await api.walk(`&project=${sparse}`);
      check(`${label}: a project of captures with no refs takes more than one page, empty ones among them, and reaches the refs after them`, () => {
        assert.equal(sparseWalk.status, 200, JSON.stringify(sparseWalk.body));
        assert.ok(sparseWalk.pages.length >= 3, `${sparseWalk.pages.length} pages`);
        assert.ok(sparseWalk.pages.slice(0, -1).some((one) => !one.blobs.length && !one.refs.length && one.cursor));
        assert.deepEqual(sparseWalk.pages.flatMap((one) => one.refs), [farDigest]);
      });
    }

    {
      // A sweep removes at most 1,000 blobs, the oldest it chose, and says
      // there are more, so that the time between its check and its last
      // removal stays short however much a project has to remove: the next
      // checks again. The blobs are written straight into the directory,
      // as uploads leave them, each a second newer than the one before.
      const R = newProject('large');
      const since = Date.now() - 2 * DAY * 1000;
      const made = [];
      for (let n = 0; n < 1500; n++) {
        const bytes = utf8(`large ${RUN} ${n}`);
        const digest = sha(bytes);
        const path = blobFile(dir, R, digest);
        await mkdir(join(path, '..'), { recursive: true });
        await writeFile(path, bytes);
        const when = new Date(since + n * 1000);
        await utimes(path, when, when);
        made.push(digest);
      }
      lastWrite = Date.now();
      const first = await api.sweep(R, DAY);
      const oldestGone = await api.have(R, made.slice(0, 100));
      const newestKept = await api.have(R, made.slice(-100));
      const second = await api.sweep(R, DAY);
      const allGone = await api.have(R, made.slice(-100));
      check(`${label}: a sweep that chose more than 1,000 blobs removes the oldest 1,000, and says there are more`, () => {
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.deepEqual([first.body.removed, first.body.kept, first.body.more], [1000, 500, true]);
        assert.equal(oldestGone.length, 100);
        assert.deepEqual(newestKept, []);
      });
      check(`${label}: ... and the next removes the rest, and says no more`, () => {
        assert.deepEqual([second.status, second.body?.removed, second.body?.kept, second.body?.more], [200, 500, 0, undefined]);
        assert.equal(allGone.length, 100);
      });
    }

    {
      // A blob uploaded once a sweep has begun, before its first listing
      // reaches it, is the same in both of its listings: by its time it was
      // stored while the sweep ran, which with grace=0 too is a write, and
      // it is not a blob the sweep may choose. Its time is set ahead here,
      // as the sweep sees such a blob's.
      const { project: R, digest } = await chosenIn('after-start');
      const late = await api.upload(R, content(`late in ${R}`));
      const ahead = new Date(Date.now() + 60_000);
      await utimes(blobFile(dir, R, late), ahead, ahead);
      const res = await api.sweep(R, 0);
      const present = await api.have(R, [digest, late]);
      await age(dir, R, late, 60).catch(() => {});
      check(`${label}: a sweep that finds a blob stored after it began, by its time, removes nothing, with grace=0 too, and answers 409`, () => {
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.deepEqual(present, []);
      });
    }

    {
      // A capture deleted while a sweep runs is no write that adds a
      // reference: the sweep goes on.
      const { project: R, digest } = await chosenIn('deleted');
      await api.start(R, '20261028T150000Z-deleted');
      await api.chunk(R, '20261028T150000Z-deleted', 1, [entry(0)]);
      const { release, reply } = await pausedSweep(api, dir, R);
      try {
        await api.remove(R, '20261028T150000Z-deleted');
      } finally {
        await release();
      }
      const res = await reply;
      const missing = await api.have(R, [digest]);
      check(`${label}: a sweep during which a capture is deleted goes on, and removes what it chose`, () => {
        assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
        assert.deepEqual(missing, [digest]);
      });
    }

    {
      // The grace counts from a blob's upload, not from when no capture
      // referred to it any more: a blob uploaded two days ago, which a
      // capture referred to until a moment ago, goes with the default grace.
      const R = newProject('dereferenced');
      const bytes = content(`dereferenced in ${R}`);
      const digest = await api.upload(R, bytes);
      await age(dir, R, digest, 2 * DAY);
      await api.start(R, '20261028T153000Z-last');
      await api.chunk(R, '20261028T153000Z-last', 1, [entry(0, digest, bytes.length)]);
      const kept = await api.sweep(R);
      await api.remove(R, '20261028T153000Z-last');
      const res = await api.sweep(R);
      const missing = await api.have(R, [digest]);
      const left = await readdir(join(dir, 'blobs', R), { recursive: true }).catch((err) => (err.code === 'ENOENT' ? null : err.code));
      check(`${label}: a blob uploaded more than the grace ago is removed as soon as the last capture that referred to it is deleted`, () => {
        assert.deepEqual([kept.status, kept.body?.removed, kept.body?.kept], [200, 0, 1], JSON.stringify(kept.body));
        assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
        assert.deepEqual(missing, [digest]);
      });
      check(`${label}: ... and the sweep that removed the project's last blob leaves no directory of its blobs`, () => assert.equal(left, null, JSON.stringify(left)));
      const again = await api.upload(R, bytes);
      const back = await api.have(R, [again]);
      check(`${label}: ... and a blob uploaded to the project then is stored, its directories made again`, () => assert.deepEqual(back, []));
      await age(dir, R, again, 2 * DAY);
    }

    {
      // What no check sees: a `have` writes nothing, so a sweep it runs
      // beside goes on, and a chunk its client sends after the sweep refers
      // to a blob the project no longer has. Its reads say so.
      const { project: R, digest, bytes } = await chosenIn('have');
      const { release, reply } = await pausedSweep(api, dir, R);
      let missingThen;
      try {
        missingThen = await api.have(R, [digest]);
      } finally {
        await release();
      }
      const res = await reply;
      await api.start(R, '20261028T160000Z-late');
      await api.chunk(R, '20261028T160000Z-late', 1, [entry(0, digest, bytes.length)]);
      const read = await api.download(R, '20261028T160000Z-late');
      check(`${label}: a have answered while a sweep runs writes nothing, and the sweep removes the blob it reported present`, () => {
        assert.deepEqual(missingThen, []);
        assert.deepEqual([res.status, res.body?.removed], [200, 1]);
      });
      check(`${label}: ... a chunk sent after it refers to a blob the project lacks, which its download marks _blobMissing, with no text`, () =>
        assert.deepEqual(bodiesOf(read), [{ text: undefined, missing: true }]));
    }

    {
      // Clients upload a blob and a chunk that refers to it, over and over,
      // while sweeps with a grace of ten minutes run beside them, in a
      // project that has old blobs nothing refers to. Every sweep answers,
      // and removes only those, or nothing, and every chunk reads its blob
      // back. This is a check of sweeps under load, not of the write check:
      // the grace is far longer than a blob ever waits for its chunk, on any
      // machine, so the grace alone keeps the clients' blobs, and this
      // passes with the write check removed. The paused sweeps above test
      // the check, each of them failing without it. Making the clients refer
      // to the old blobs instead would not test it either: a chunk stored
      // after a sweep's second listing that refers to a blob the sweep then
      // removes is the race no check sees, and from outside the server a
      // test cannot tell such a chunk from one stored before that listing.
      const GRACE = 600;
      const R = newProject('busy');
      const old = [];
      for (let i = 0; i < 12; i++) {
        const digest = await api.upload(R, content(`old ${i}`));
        await age(dir, R, digest, 2 * DAY);
        old.push(digest);
      }
      // Each uploader sends at least three chunks, and goes on for 2.5 s,
      // so that the check holds however slow the machine: the sweepers run
      // until the last uploader stops.
      const until = Date.now() + 2500;
      const uploaded = [];
      let uploading = 3;
      const uploader = async (u) => {
        const id = `20261028T170000Z-busy-${u}`;
        await api.start(R, id);
        for (let seq = 1; seq <= 3 || Date.now() < until; seq++) {
          const bytes = content(`busy ${u} ${seq}`, 500);
          const digest = await api.upload(R, bytes);
          const reply = await api.chunk(R, id, seq, [entry(seq, digest, bytes.length)]);
          assert.equal(reply.body?.refs, 1);
          uploaded.push({ id, digest, text: bytes.toString('utf8') });
        }
        uploading -= 1;
      };
      const outcomes = [];
      const sweeper = async () => {
        while (uploading > 0) {
          const res = await api.sweep(R, GRACE);
          outcomes.push(res.status === 200 ? `removed ${res.body.removed}` : String(res.status));
        }
      };
      await Promise.all([uploader(1), uploader(2), uploader(3), sweeper(), sweeper()]);
      const last = await api.sweep(R, GRACE);
      const missing = await api.have(R, uploaded.map((u) => u.digest));
      const oldLeft = await api.have(R, old);
      const reads = [];
      for (const u of [1, 2, 3]) reads.push(...bodiesOf(await api.download(R, `20261028T170000Z-busy-${u}`)));
      check(`${label}: sweeps beside clients that upload keep every blob a chunk refers to (${uploaded.length} chunks; sweeps: ${[...new Set(outcomes)].join(', ')})`, () => {
        assert.ok(uploaded.length >= 6, `${uploaded.length} chunks`);
        assert.ok(outcomes.every((o) => o === '409' || /^removed \d+$/.test(o)), outcomes.join(', '));
        assert.deepEqual(missing, []);
        assert.ok(reads.every((read) => !read.missing && typeof read.text === 'string'), JSON.stringify(reads.filter((read) => read.missing)).slice(0, 300));
      });
      check(`${label}: ... and once they stop, the old blobs no capture refers to are removed, and nothing else`, () => {
        assert.equal(last.status, 200);
        assert.deepEqual(oldLeft.sort(), [...old].sort());
        assert.equal(last.body.kept, uploaded.length);
      });
    }
  } finally {
    // Every capture deleted, then every blob, so that a server given to the
    // test is left as it was.
    for (const name of projects) {
      const rows = await fetch(`${base}/api/captures?project=${name}&limit=200`, { headers: { 'x-netcapture-secret': SECRET } })
        .then((res) => res.json())
        .catch(() => ({ captures: [] }));
      for (const c of rows.captures ?? []) await client(base).remove(name, c.id);
      await rm(join(dir, 'captures', name, 'zzzz-pause'), { recursive: true, force: true });
      await client(base).sweep(name, 0);
    }
  }
}

/**
 * On a server started with dir-race-preload.mjs: an upload whose directories
 * are removed while it makes them, as a sweep removes those it left empty,
 * its shard's first and then its tmp/. It makes them again, three times at
 * most, and stores the blob, rather than failing with 500.
 */
async function dirRaceChecks(label, base) {
  const api = client(base);
  const R = `dir-race-${RUN}`;
  const bytes = content('dir race');
  const reply = await api.ingest({ op: 'blob', captureId: 'blob-sweep', project: R, digest: sha(bytes), bytes: bytes.length, text: bytes.toString('utf8') });
  const missing = await api.have(R, [sha(bytes)]);
  check(`${label}: an upload whose directories are removed while it makes them, as a sweep removes those it left empty, makes them again and stores its blob`, () => {
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.deepEqual(missing, []);
  });
}

/** A server without the feature knows no view=blobs: GET is the listing, and DELETE a delete that names no capture. */
async function offChecks(label, base) {
  const caps = await (await fetch(`${base}/api/ingest`)).json();
  const headers = { 'x-netcapture-secret': SECRET };
  const get = await fetch(`${base}/api/captures?view=blobs&project=acme-shop`, { headers });
  const del = await fetch(`${base}/api/captures?view=blobs&project=acme-shop`, { method: 'DELETE', headers });
  const body = await get.json();
  check(`${label}: the handshake lists no view=blobs`, () => assert.ok(!caps.views.includes('blobs'), JSON.stringify(caps.views)));
  check(`${label}: GET view=blobs is the listing of captures`, () => assert.ok(get.status === 200 && Array.isArray(body.captures), JSON.stringify(body)));
  check(`${label}: DELETE view=blobs is a delete without an id: 400`, () => assert.equal(del.status, 400));
}

try {
  if (given) {
    const base = given.replace(/\/+$/, '');
    await waitUp(base);
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    if (!caps.features?.includes('blobs')) throw new Error(`${base} does not list the blobs feature`);
    await featureChecks(given, base, givenDir, { events: caps.features.includes('events') });
  } else {
    for (const [label, env, events] of [
      ['reference server', { NETCAPTURE_FEATURES: 'policy,events,blobs' }, true],
      ['reference server, blobs without events', { NETCAPTURE_FEATURES: 'blobs' }, false],
    ]) {
      const server = await startReferenceServer({ secret: SECRET, env, imports: [DIR_RACE], name: 'netcapture-blob-sweep-' });
      try {
        await featureChecks(label, server.base, server.dir, { events });
        await dirRaceChecks(label, server.base);
      } finally {
        await server.stop();
      }
    }
    const off = await startReferenceServer({ secret: SECRET, name: 'netcapture-blob-sweep-' });
    try {
      await offChecks('reference server, NETCAPTURE_FEATURES unset', off.base);
    } finally {
      await off.stop();
    }
    if (applicationBuilt()) {
      const app = await startApplication({
        secret: SECRET,
        env: { NETCAPTURE_FEATURES: 'policy,events,blobs' },
        imports: [DIR_RACE],
        name: 'netcapture-blob-sweep-app-',
      });
      try {
        await featureChecks('application', app.base, app.dir, { events: true });
        await dirRaceChecks('application', app.base);
      } finally {
        await app.stop();
      }
      const appOff = await startApplication({ secret: SECRET, name: 'netcapture-blob-sweep-app-' });
      try {
        await offChecks('application, NETCAPTURE_FEATURES unset', appOff.base);
      } finally {
        await appOff.stop();
      }
    } else {
      results.push('  skip the application: it is not built (npm run build)');
    }
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
}

console.log(`blob sweep (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
