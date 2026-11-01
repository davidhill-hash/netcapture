// The blobs feature's reports and sweeps, on a real server with filesystem
// storage. GET /api/captures?view=blobs walks a project a page at a time, its
// blobs and then the digests the refs files of its captures list, for a
// client to join, or without a project every project that has blobs, and no
// page reads more than a bounded number of refs files. A sweep is a series of
// requests a client drives: DELETE with view=blobs begins one, which stores a
// mark that whatever can add a reference removes, the client walks, and
// DELETE with the sweep's id removes the blobs it names, while the mark is
// there, and answers 409 when it is not.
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
// The races are made to happen, not hoped for, and every one of them. A sweep
// is a series of requests, so the test makes a write in each gap between
// two of them, one write and one gap to a project, for each kind of write:
// a chunk that refers to a blob the sweep is about to remove, in a new capture
// and in one recording since before it, a blob uploaded, the same blob
// uploaded again, and a `have`. Each must stop the sweep with 409 and lose no
// blob a chunk refers to. Those gaps are what test the mark: each fails
// without it. A start, a finish and a chunk with no references add no
// reference: the sweep goes on past them, and a test says so. Sweeps that run
// while clients upload, beside each other, are checked too, for what load
// does: every sweep answers, with 200 or 409, every blob a stored chunk refers
// to is kept, and the old blobs go once the clients stop. The blobs those
// clients send are kept by the grace, so that check passes without the mark.
//
// What no gap between requests shows is a write already under way when a
// sweep begins, whose first removal of the mark came before there was a mark.
// The servers this test starts are given hold-rename-preload.mjs, which holds
// such a write on demand, for a whole sweep to run beside it.
//
// A sweep then removes the directories it left empty, which an upload to the
// project may be making at that moment. The servers this test starts are
// given dir-race-preload.mjs, which makes that happen to an upload on
// demand: the upload must make them again and store its blob.

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { applicationBuilt, makeUnreadable, startApplication, startReferenceServer, waitUp } from './helpers.mjs';

/** Makes the first mkdir() of each blob directory of a project named dir-race-* fail as a sweep's removal of it would. */
const DIR_RACE = new URL('./dir-race-preload.mjs', import.meta.url).href;
/** Holds the rename of a refs file or a blob of a project on demand, through files in NETCAPTURE_TEST_HOLD. */
const HOLD = new URL('./hold-rename-preload.mjs', import.meta.url).href;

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

function client(base) {
  const headers = { 'x-netcapture-secret': SECRET };
  /** What the last page of each sweep's walk gave, by sweep, which a removal sends back. */
  const proofs = new Map();
  const ingest = async (payload) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { ...headers, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify(payload)),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  };
  const call = async (method, query, body) => {
    const res = await fetch(`${base}/api/captures?${query}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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
  /**
   * Every page of a walk, or the first answer that is no page: { status,
   * headers, pages, body }, where a refusal's body is its own. `gap` runs
   * after each page but the last.
   */
  const walk = async (query, gap) => {
    const pages = [];
    let res;
    for (;;) {
      res = await page(query, pages.at(-1)?.cursor);
      if (res.status !== 200) return { ...res, pages };
      pages.push(res.body);
      if (!res.body.cursor) {
        const sweepId = /&sweep=([^&]+)/.exec(query)?.[1];
        if (sweepId) proofs.set(sweepId, res.body.walked);
        return { ...res, pages };
      }
      await gap?.();
    }
  };
  const size = (blobs) => blobs.reduce((sum, blob) => sum + blob.bytes, 0);
  /**
   * What a client makes of a whole walk of `project`: the digests its
   * captures refer to joined with its blobs, and those no capture refers to
   * that were uploaded at least `grace` seconds ago.
   */
  const report = async (project, grace = DAY, limit, sweepId, gap) => {
    const walked = await walk(`&project=${project}${limit ? `&limit=${limit}` : ''}${sweepId ? `&sweep=${sweepId}` : ''}`, gap);
    if (walked.status !== 200) return walked;
    const blobs = walked.pages.flatMap((one) => one.blobs);
    const refs = new Set(walked.pages.flatMap((one) => one.refs));
    const unreferenced = blobs.filter((blob) => !refs.has(blob.digest));
    const removable = unreferenced.filter((blob) => blob.age >= grace);
    return {
      chosen: [...removable].sort((a, b) => b.age - a.age),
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
  const begin = (project) => call('DELETE', `view=blobs&project=${project}`);
  /** One removal, with what the sweep's walk gave, unless `walked` says otherwise. */
  const removal = (project, id, digests, last, walked = proofs.get(id)) =>
    call('DELETE', `view=blobs&project=${project}&sweep=${id}`, { digests, ...(last ? { last } : {}), ...(walked ? { walked } : {}) });
  /**
   * A whole sweep, as a client makes one: it begins, walks, and removes what
   * it chose, `batch` blobs a request. It stops at the first answer that is
   * not a 200, and gives { status, headers, body }, the body of a whole sweep
   * being what it removed and what the project keeps. `gap`, if given, runs
   * after each request but the last, `between` between two removals, and
   * `limit` is the walk's.
   */
  const sweep = async (project, grace = DAY, { gap, between, limit, batch = 1000 } = {}) => {
    const begun = await begin(project);
    if (begun.status !== 200) return begun;
    await gap?.();
    const found = await report(project, grace, limit, begun.body.sweep, gap);
    if (found.status !== 200) return found;
    await gap?.();
    const removed = [];
    for (let at = 0; at === 0 || at < found.chosen.length; at += batch) {
      const rows = found.chosen.slice(at, at + batch);
      const last = at + batch >= found.chosen.length;
      const res = await removal(project, begun.body.sweep, rows.map((blob) => blob.digest), last);
      if (res.status !== 200) return { ...res, removed };
      removed.push(...rows.filter((blob) => res.body.removed.includes(blob.digest)));
      if (last) break;
      await gap?.();
      await between?.();
    }
    return {
      status: 200,
      body: { ok: true, removed: removed.length, bytes: size(removed), kept: found.body.blobs - removed.length, keptBytes: found.body.bytes - size(removed) },
    };
  };
  const remove = (project, id) => call('DELETE', `id=${id}&project=${project}`);
  const download = async (project, id) => {
    const res = await fetch(`${base}/api/captures/${id}?project=${project}`, { headers });
    return res.json();
  };
  return { call, ingest, upload, have, start, chunk, finish, page, walk, report, totals, begin, removal, sweep, remove, download };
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
}

/** Every file under `path`, relative to it, sorted. */
async function filesUnder(path) {
  const items = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []);
  return items.filter((item) => !item.isDirectory()).map((item) => join(item.parentPath, item.name).slice(path.length + 1)).sort();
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
      ['GET', `view=blobs&project=${P}&sweep=not-a-sweep`],
      ['GET', `view=blobs&sweep=${'a'.repeat(32)}`],
      ['DELETE', `view=blobs&project=${P}&sweep=not-a-sweep`],
      ['DELETE', `view=blobs&project=${P}&sweep=${'a'.repeat(32)}`],
    ]) {
      const res = await fetch(`${base}/api/captures?${query}`, { method, headers: { 'x-netcapture-secret': SECRET } });
      if (res.status !== 400) refused.push(`${method} ${query}: ${res.status}`);
    }
    {
      const open = await api.begin(P);
      for (const body of [{}, { digests: 'nope' }, { digests: ['nope'] }, { digests: [D.u1.slice(0, 40)] }, { digests: Array(1001).fill(D.u1) }]) {
        const res = await api.call('DELETE', `view=blobs&project=${P}&sweep=${open.body.sweep}`, body);
        if (res.status !== 400) refused.push(`removal of ${JSON.stringify(body).slice(0, 60)}: ${res.status}`);
      }
      await api.removal(P, open.body.sweep, [], true);
    }
    check(`${label}: a page or a sweep with a project made only of dots, a page with a malformed limit, cursor or sweep id, or the cursor of another walk, a sweep without a project, and a removal with a malformed id, no body, or more than 1,000 digests or a malformed one, are 400`, () => assert.deepEqual(refused, []));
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
    const nothingNamed = await api.begin(P);
    await api.report(P, 0, undefined, nothingNamed.body.sweep);
    const ghost = sha(utf8(`no such blob ${RUN}`));
    const notThere = await api.removal(P, nothingNamed.body.sweep, [ghost], true);
    check(`${label}: a removal says which of the blobs it names it removed`, () => assert.deepEqual(notThere.body, { ok: true, removed: [] }));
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
      // A sweep is a series of requests, and a write can land in any gap
      // between two of them. In each project of this block: Y and X, old
      // blobs no capture refers to, which the sweep removes in that order,
      // one a request, and K, which a capture recording since before the
      // sweep refers to from two seqs. Each write is made in each gap before
      // the removal of X: the sweep must stop, and X must be there.
      const LIVE = '20261028T120000Z-live';
      const fixture = async (name) => {
        const R = newProject(name);
        const blobs = {};
        for (const [which, ago] of [['y', 3], ['x', 2], ['k', 2]]) {
          blobs[which] = content(`${which} of ${name}`);
          blobs[`${which}Digest`] = await api.upload(R, blobs[which]);
          await age(dir, R, blobs[`${which}Digest`], ago * DAY);
        }
        await api.start(R, LIVE);
        await api.chunk(R, LIVE, 1, [entry(0, blobs.kDigest, blobs.k.length)]);
        await api.chunk(R, LIVE, 2, [entry(1, blobs.kDigest, blobs.k.length), entry(2)]);
        return { R, ...blobs };
      };
      const stepped = (R, gap) => api.sweep(R, DAY, { limit: 1, batch: 1, gap });

      // The same sweep with nothing written: how many gaps it has, and what it removes.
      const quiet = await fixture('gaps');
      let gaps = 0;
      const undisturbed = await stepped(quiet.R, () => {
        gaps += 1;
      });
      const goneQuietly = await api.have(quiet.R, [quiet.yDigest, quiet.xDigest, quiet.kDigest]);
      check(`${label}: a sweep with nothing written, one page and one blob a request, removes what it chose (${gaps} gaps between its requests)`, () => {
        assert.equal(undisturbed.status, 200, JSON.stringify(undisturbed.body));
        assert.equal(undisturbed.body.removed, 2);
        assert.deepEqual(goneQuietly.sort(), [quiet.yDigest, quiet.xDigest].sort());
        assert.ok(gaps >= 7, `${gaps} gaps`);
      });

      const writes = [
        [
          'a new capture starts and stores a chunk that refers to the blob the sweep is about to remove',
          async (f) => {
            await api.start(f.R, '20261028T130000Z-new');
            return api.chunk(f.R, '20261028T130000Z-new', 1, [entry(0, f.xDigest, f.x.length)]);
          },
          '20261028T130000Z-new',
        ],
        [
          'a chunk of a capture recording since before the sweep refers to the blob it is about to remove',
          (f) => api.chunk(f.R, LIVE, 3, [entry(3, f.xDigest, f.x.length)]),
          LIVE,
        ],
        ['another blob is uploaded', async (f) => ({ status: 200, body: { digest: await api.upload(f.R, content(`new in ${f.R}`)) } })],
        ['the blob the sweep is about to remove is uploaded again', async (f) => ({ status: 200, body: { digest: await api.upload(f.R, f.x) } })],
        ['have asks for the blob the sweep is about to remove', async (f) => ({ status: 200, body: { missing: await api.have(f.R, [f.xDigest]) } })],
      ];
      const lost = [];
      const notStopped = [];
      let made = 0;
      for (const [w, [what, write, captureId]] of writes.entries()) {
        for (let gap = 1; gap <= gaps; gap++) {
          const f = await fixture(`w${w}g${gap}`);
          let reached = 0;
          let wrote = null;
          const res = await stepped(f.R, async () => {
            reached += 1;
            if (reached === gap) wrote = await write(f);
          });
          made += 1;
          const present = await api.have(f.R, [f.xDigest, f.kDigest]);
          const read = captureId ? bodiesOf(await api.download(f.R, captureId)) : [];
          if (wrote?.status !== 200) notStopped.push(`${what}, gap ${gap}: the write answered ${wrote?.status}`);
          if (res.status !== 409 || res.body?.error !== 'project written during sweep') notStopped.push(`${what}, gap ${gap}: the sweep answered ${res.status} ${JSON.stringify(res.body)}`);
          if (present.length) lost.push(`${what}, gap ${gap}: ${JSON.stringify(present)}`);
          if (read.some((body) => body.missing)) lost.push(`${what}, gap ${gap}: a body reads as missing`);
          await api.call('DELETE', `id=${LIVE}&project=${f.R}`);
        }
      }
      check(`${label}: every kind of write, in every gap of a sweep, stops it with 409 (${made} sweeps)`, () => assert.deepEqual(notStopped, []));
      check(`${label}: ... and no blob a chunk refers to is removed, and every body reads back`, () => assert.deepEqual(lost, []));

      // What cannot add a reference does not stop a sweep, in any gap.
      const stoppedBy = [];
      let passed = 0;
      for (const [what, write] of [
        ['a capture starts', (f) => api.start(f.R, '20261028T140000Z-started')],
        ['a capture finishes', (f) => api.finish(f.R, LIVE)],
        ['a chunk with no references is stored', (f) => api.chunk(f.R, LIVE, 4, [entry(4)])],
      ]) {
        for (let gap = 1; gap <= gaps; gap++) {
          const f = await fixture(`n${passed}`);
          let reached = 0;
          let wrote = null;
          const res = await stepped(f.R, async () => {
            reached += 1;
            if (reached === gap) wrote = await write(f);
          });
          passed += 1;
          const present = await api.have(f.R, [f.kDigest]);
          if (wrote?.status !== 200 || res.status !== 200 || res.body?.removed !== 2 || present.length) stoppedBy.push(`${what}, gap ${gap}: ${wrote?.status}, ${res.status} ${JSON.stringify(res.body)}, ${JSON.stringify(present)}`);
          await api.call('DELETE', `id=${LIVE}&project=${f.R}`);
        }
      }
      check(`${label}: a start, a finish and a chunk with no references, which add no reference, leave a sweep to go on, in any gap (${passed} sweeps)`, () => assert.deepEqual(stoppedBy, []));

      {
        const f = await fixture('refused');
        let refusal;
        await stepped(f.R, async () => {
          if (refusal) return;
          await api.have(f.R, []);
          refusal = true;
        }).then((res) => (refusal = res));
        check(`${label}: a sweep stopped by a write answers 409 with when to retry`, () => {
          assert.equal(refusal.status, 409, JSON.stringify(refusal.body));
          assert.ok(Number.isSafeInteger(refusal.body.retryAfter) && refusal.body.retryAfter > 0, JSON.stringify(refusal.body));
          assert.equal(refusal.headers.get('retry-after'), String(refusal.body.retryAfter));
          assert.equal(refusal.headers.get('x-netcapture-protocol'), '1');
        });
        const again = await api.sweep(f.R);
        const left = await api.have(f.R, [f.yDigest, f.xDigest, f.kDigest]);
        check(`${label}: ... and the next sweep, with the project quiet, removes what no capture refers to`, () => {
          assert.deepEqual([again.status, again.body?.removed], [200, 2], JSON.stringify(again.body));
          assert.deepEqual(left.sort(), [f.yDigest, f.xDigest].sort());
        });
      }

      {
        // A capture that refers to the blob the sweep stopped short of keeps
        // it through the next sweep: the walk sees its refs file now.
        const f = await fixture('kept');
        let wrote = false;
        await stepped(f.R, async () => {
          if (wrote) return;
          wrote = true;
          await api.start(f.R, '20261028T130000Z-new');
          await api.chunk(f.R, '20261028T130000Z-new', 1, [entry(0, f.xDigest, f.x.length)]);
        });
        const next = await api.sweep(f.R, 0);
        const read = await api.download(f.R, '20261028T130000Z-new');
        check(`${label}: a sweep after the one a chunk stopped keeps the blob, which a capture now refers to, and removes the rest`, () => {
          assert.deepEqual([next.status, next.body?.removed, next.body?.kept], [200, 1, 2], JSON.stringify(next.body));
          assert.deepEqual(bodiesOf(read), [{ text: f.x.toString('utf8'), missing: false }]);
        });
      }
    }

    {
      // A capture deleted while a sweep runs is no write that adds a
      // reference: the sweep goes on, and what only it referred to can go.
      const { project: R, digest } = await chosenIn('deleted');
      await api.start(R, '20261028T150000Z-deleted');
      await api.chunk(R, '20261028T150000Z-deleted', 1, [entry(0)]);
      let deleted = false;
      const res = await api.sweep(R, 0, {
        limit: 1,
        gap: async () => {
          if (deleted) return;
          deleted = true;
          await api.remove(R, '20261028T150000Z-deleted');
        },
      });
      const missing = await api.have(R, [digest]);
      check(`${label}: a sweep during which a capture is deleted goes on, and removes what it chose`, () => {
        assert.deepEqual([res.status, res.body?.removed], [200, 1], JSON.stringify(res.body));
        assert.deepEqual(missing, [digest]);
      });
    }

    {
      // A second sweep's mark replaces the first's, and the first stops.
      const { project: R, digest } = await chosenIn('second');
      const first = await api.begin(R);
      await api.report(R, 0, undefined, first.body.sweep);
      const second = await api.begin(R);
      await api.report(R, 0, undefined, second.body.sweep);
      const walkOfFirst = await api.page(`&project=${R}&sweep=${first.body.sweep}`);
      const stale = await api.removal(R, first.body.sweep, [digest], true);
      const stillThere = await api.have(R, [digest]);
      // That `have` ended the second too.
      const ended = await api.removal(R, second.body.sweep, [digest], true);
      const third = await api.begin(R);
      await api.report(R, 0, undefined, third.body.sweep);
      const removed = await api.removal(R, third.body.sweep, [digest], true);
      const left = await readdir(join(dir, 'blobs', R)).catch((err) => (err.code === 'ENOENT' ? null : err.code));
      check(`${label}: a sweep another sweep's mark replaced answers 409 to its walk and to its removal, and removes nothing`, () => {
        assert.notEqual(first.body.sweep, second.body.sweep);
        assert.deepEqual([walkOfFirst.status, stale.status], [409, 409]);
        assert.deepEqual(stillThere, []);
      });
      check(`${label}: a sweep's walk answers 409 as soon as a write has removed its mark`, () => assert.equal(ended.status, 409));
      check(`${label}: a last removal takes the mark with it, and the project's directory when it has no blob left`, () => {
        assert.deepEqual(removed.body, { ok: true, removed: [digest] });
        assert.equal(left, null, JSON.stringify(left));
      });
    }

    {
      // Which blobs nothing refers to is the client's to find out, by a walk,
      // and what a server can hold it to is having made one: a removal with
      // none behind it, of a blob a capture refers to, removes nothing.
      const { project: R, digest, bytes } = await chosenIn('walked');
      await api.start(R, '20261028T150500Z-walked');
      await api.chunk(R, '20261028T150500Z-walked', 1, [entry(0, digest, bytes.length)]);
      const { sweep: unwalked } = (await api.begin(R)).body;
      const before = await api.removal(R, unwalked, [digest], true);
      const part = await api.page(`&project=${R}&sweep=${unwalked}&limit=1`);
      const partWay = await api.removal(R, unwalked, [digest], true, part.body.walked ?? null);
      await api.report(R, 0, undefined, unwalked);
      const { sweep: other } = (await api.begin(R)).body;
      const walkedOther = await api.removal(R, other, [digest], true, (await api.report(R, 0, undefined, unwalked)).body.walked);
      const present = await api.have(R, [digest]);
      const plain = await api.walk(`&project=${R}`);
      const cursor = plain.pages.at(-2).cursor;
      const { sweep: joined } = (await api.begin(R)).body;
      const offWalk = await api.page(`&project=${R}&sweep=${joined}`, cursor);
      const whole = await api.report(R, 0, undefined, joined);
      check(`${label}: a removal with no walk behind it, or one that stopped part-way, is 400, and removes nothing`, () => {
        assert.equal(before.status, 400, JSON.stringify(before.body));
        assert.ok(part.body.cursor && !part.body.walked, JSON.stringify(part.body));
        assert.equal(partWay.status, 400, JSON.stringify(partWay.body));
        assert.notEqual(walkedOther.status, 200, JSON.stringify(walkedOther.body));
        assert.deepEqual(present, []);
      });
      check(`${label}: a page of a sweep's walk from the cursor of any other walk is 400, and only the last page of a sweep's walk says it was walked`, () => {
        assert.equal(offWalk.status, 400, JSON.stringify(offWalk.body));
        assert.equal(plain.body.walked, undefined);
        assert.equal(typeof whole.pages.at(-1).walked, 'string');
        assert.ok(whole.pages.slice(0, -1).every((one) => one.walked === undefined));
      });
      await api.remove(R, '20261028T150500Z-walked');
    }

    {
      // A client that stops part-way leaves a mark, which a write removes,
      // and which a later sweep replaces: it holds nothing up.
      const { project: R, digest } = await chosenIn('abandoned');
      await api.begin(R);
      const mark = join(dir, 'blobs', R, 'sweep.json');
      const left = await stat(mark).then(() => true, () => false);
      const listed = await api.report(R, 0);
      const blobs = await api.totals();
      await api.have(R, []);
      const gone = await stat(mark).then(() => false, () => true);
      check(`${label}: a mark left by a sweep that stopped is at no blob's address, and a write removes it`, () => {
        assert.ok(left);
        assert.equal(listed.body.blobs, 1);
        assert.equal(blobs.body.projects.find((row) => row.project === R)?.blobs, 1);
        assert.ok(gone);
      });
      await api.begin(R);
      const later = await api.sweep(R, 0);
      const missing = await api.have(R, [digest]);
      check(`${label}: ... and a later sweep goes on as usual`, () => {
        assert.deepEqual([later.status, later.body?.removed], [200, 1], JSON.stringify(later.body));
        assert.deepEqual(missing, [digest]);
      });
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
      // More blobs to remove than one removal takes: the sweep sends more,
      // and each makes its check. The blobs are written straight into the
      // directory, as uploads leave them, each a second newer than the one
      // before. A chunk stored between two removals stops the next, and
      // keeps what it refers to.
      const R = newProject('large');
      const since = Date.now() - 2 * DAY * 1000;
      const made = [];
      const store = async () => {
        for (const [n, { digest, bytes }] of made.entries()) {
          const path = blobFile(dir, R, digest);
          await mkdir(join(path, '..'), { recursive: true });
          await writeFile(path, bytes);
          const when = new Date(since + n * 1000);
          await utimes(path, when, when);
        }
      };
      for (let n = 0; n < 1500; n++) {
        const bytes = utf8(`large ${RUN} ${n}`);
        made.push({ digest: sha(bytes), bytes });
      }
      await store();
      const whole = await api.sweep(R, DAY);
      const allGone = await api.have(R, made.slice(-100).map((blob) => blob.digest));
      check(`${label}: a sweep of more blobs than one removal takes removes them all, a batch at a time`, () => {
        assert.deepEqual([whole.status, whole.body?.removed, whole.body?.kept], [200, 1500, 0], JSON.stringify(whole.body));
        assert.equal(allGone.length, 100);
      });

      await store();
      const newest = made.at(-1);
      const partly = await api.sweep(R, DAY, {
        between: async () => {
          await api.start(R, '20261028T160000Z-between');
          await api.chunk(R, '20261028T160000Z-between', 1, [entry(0, newest.digest, newest.bytes.length)]);
        },
      });
      const oldestGone = await api.have(R, made.slice(0, 1000).map((blob) => blob.digest));
      const newestKept = await api.have(R, made.slice(1000).map((blob) => blob.digest));
      check(`${label}: ... the oldest first, and a chunk stored between two removals stops the next, and keeps what it refers to`, () => {
        assert.equal(partly.status, 409, JSON.stringify(partly.body));
        assert.equal(partly.removed?.length, 1000);
        assert.equal(oldestGone.length, 1000);
        assert.deepEqual(newestKept, []);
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
      // What no check sees: an operation that ends before a sweep begins,
      // and the chunk it leads to, sent after the sweep's last check. A
      // `have` found the blob there before the sweep; a chunk sent after the
      // sweep refers to a blob the project no longer has. Its reads say so.
      const { project: R, digest, bytes } = await chosenIn('have');
      const missingThen = await api.have(R, [digest]);
      const res = await api.sweep(R, 0);
      await api.start(R, '20261028T160000Z-late');
      await api.chunk(R, '20261028T160000Z-late', 1, [entry(0, digest, bytes.length)]);
      const read = await api.download(R, '20261028T160000Z-late');
      check(`${label}: a have answered before a sweep began does not stop it, and the sweep removes the blob it reported present`, () => {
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
      // back. This is a check of sweeps under load, not of the mark: the
      // grace is far longer than a blob ever waits for its chunk, on any
      // machine, so the grace alone keeps the clients' blobs, and this
      // passes without the mark. The gaps above test it, each of them
      // failing without it. Making the clients refer to the old blobs
      // instead would not test it either: a chunk stored after a sweep's last
      // check that refers to a blob the sweep then removes is the race no
      // check sees, and from outside the server a test cannot tell such a
      // chunk from one stored before that check.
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

/** Holds the next rename of a refs file or a blob of `project` (`kind`, refs or blob): `reached()` resolves once it is held, and `release()` lets it go on. */
async function holding(holds, project, kind) {
  const file = join(holds, `${project}.${kind}`);
  await writeFile(file, '');
  return {
    reached: async () => {
      for (let tries = 0; tries < 6000; tries++) {
        if (await exists(`${file}.held`)) return;
        await new Promise((done) => setTimeout(done, 5));
      }
      throw new Error(`no rename of ${project}'s ${kind} was held within 30 s`);
    },
    release: () => rm(file, { force: true }),
  };
}

/**
 * On a server started with hold-rename-preload.mjs: a write that began before
 * a sweep, and is still under way as the sweep walks and removes. Its first
 * removal of the mark came before there was a mark, and what it stores has
 * not landed, so no walk sees it. A server of one process knows it is there:
 * the removal is refused, and nothing it refers to goes.
 */
async function heldChecks(label, base, dir, holds) {
  const api = client(base);
  const LIVE = '20261028T180000Z-held';
  /** A project with one old blob no capture refers to. */
  const chosenIn = async (name) => {
    const project = `sweep-held-${name}-${RUN}`;
    const bytes = content(`held ${name}`);
    const digest = await api.upload(project, bytes);
    await age(dir, project, digest, 2 * DAY);
    return { project, bytes, digest };
  };

  {
    const { project: R, bytes, digest } = await chosenIn('refs');
    const hold = await holding(holds, R, 'refs');
    await api.start(R, LIVE);
    const stored = api.chunk(R, LIVE, 1, [entry(0, digest, bytes.length)]);
    await hold.reached();
    const res = await api.sweep(R);
    await hold.release();
    const reply = await stored;
    const left = await api.have(R, [digest]);
    const read = await api.download(R, LIVE);
    check(`${label}: a chunk under way since before a sweep, whose refs land after its last removal, stops it: 409, and the blob stays`, () => {
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.deepEqual(res.removed, []);
      assert.deepEqual([reply.status, reply.body?.refs], [200, 1], JSON.stringify(reply.body));
      assert.deepEqual(left, []);
    });
    check(`${label}: ... and its body reads back whole`, () => assert.deepEqual(bodiesOf(read), [{ text: bytes.toString('utf8'), missing: false }]));
    await api.remove(R, LIVE);
    await api.sweep(R, 0);
  }
  {
    const { project: R, bytes, digest } = await chosenIn('blob');
    const hold = await holding(holds, R, 'blob');
    const uploaded = api.upload(R, bytes);
    await hold.reached();
    const res = await api.sweep(R);
    await hold.release();
    await uploaded;
    const left = await api.have(R, [digest]);
    check(`${label}: an upload under way since before a sweep, of the blob it chose, stops it: 409, and the blob stays`, () => {
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.deepEqual(left, []);
    });
    await api.sweep(R, 0);
  }

  // The same writes, landing with the walk done and before the removal, so
  // that nothing is under way by then. The walk went past where they landed,
  // and the mark they found when they began was none: what stops the sweep
  // is their second removal of it, once what they carry is stored.
  {
    const { project: R, bytes, digest } = await chosenIn('refs-landed');
    const hold = await holding(holds, R, 'refs');
    await api.start(R, LIVE);
    const stored = api.chunk(R, LIVE, 1, [entry(0, digest, bytes.length)]);
    await hold.reached();
    const begun = await api.begin(R);
    const found = await api.report(R, DAY, undefined, begun.body.sweep);
    await hold.release();
    const reply = await stored;
    const res = await api.removal(R, begun.body.sweep, found.chosen.map((blob) => blob.digest), true);
    const left = await api.have(R, [digest]);
    const read = await api.download(R, LIVE);
    check(`${label}: a chunk that began before a sweep, whose refs land after the walk, removes the mark once they are stored: 409, and the blob stays`, () => {
      assert.ok(found.chosen.some((blob) => blob.digest === digest), JSON.stringify(found.chosen));
      assert.deepEqual([reply.status, reply.body?.refs], [200, 1], JSON.stringify(reply.body));
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.deepEqual(left, []);
    });
    check(`${label}: ... and its body reads back whole`, () => assert.deepEqual(bodiesOf(read), [{ text: bytes.toString('utf8'), missing: false }]));
    await api.remove(R, LIVE);
    await api.sweep(R, 0);
  }
  {
    const { project: R, bytes, digest } = await chosenIn('blob-landed');
    const hold = await holding(holds, R, 'blob');
    const uploaded = api.upload(R, bytes);
    await hold.reached();
    const begun = await api.begin(R);
    const found = await api.report(R, DAY, undefined, begun.body.sweep);
    await hold.release();
    await uploaded;
    const res = await api.removal(R, begun.body.sweep, found.chosen.map((blob) => blob.digest), true);
    const left = await api.have(R, [digest]);
    check(`${label}: an upload that began before a sweep and lands after the walk removes the mark once it is stored: 409, and the blob stays`, () => {
      assert.ok(found.chosen.some((blob) => blob.digest === digest), JSON.stringify(found.chosen));
      assert.equal(res.status, 409, JSON.stringify(res.body));
      assert.deepEqual(left, []);
    });
    await api.sweep(R, 0);
  }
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

/** The directory the servers this test starts look in for what to hold. */
const holds = await mkdtemp(join(tmpdir(), 'netcapture-blob-sweep-holds-'));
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
      const server = await startReferenceServer({ secret: SECRET, env: { ...env, NETCAPTURE_TEST_HOLD: holds }, imports: [DIR_RACE, HOLD], name: 'netcapture-blob-sweep-' });
      try {
        await featureChecks(label, server.base, server.dir, { events });
        await dirRaceChecks(label, server.base);
        await heldChecks(label, server.base, server.dir, holds);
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
        env: { NETCAPTURE_FEATURES: 'policy,events,blobs', NETCAPTURE_TEST_HOLD: holds },
        imports: [DIR_RACE, HOLD],
        name: 'netcapture-blob-sweep-app-',
      });
      try {
        await featureChecks('application', app.base, app.dir, { events: true });
        await dirRaceChecks('application', app.base);
        await heldChecks('application', app.base, app.dir, holds);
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
} finally {
  await rm(holds, { recursive: true, force: true });
}

console.log(`blob sweep (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
