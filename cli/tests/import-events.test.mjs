// `netcapture import` of a HAR that a netcapture server wrote: its
// log._events, the page activity of the capture it came from, is uploaded
// with the new capture, on chunks of their own after the entries' chunks, but
// only to a server that lists the events feature; and the finish gives their
// number. A reply that does not count the events sent stops the upload of
// events, and a chunk of events that is too large is split, as one of
// entries is.
//
//   node cli/tests/import-events.test.mjs
//
// Against a stand-in server on 127.0.0.1 that answers the handshake as told
// and records every upload, so that what was sent is seen, not only what a
// server kept; and against the reference server, with and without the
// feature, from which a capture with events is downloaded with `netcapture
// get` and imported again. The CLI runs with the server and the secret in an
// otherwise empty environment, so it reads no .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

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

const entry = (n) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 16, 12, 0, n)).toISOString(),
  time: 5,
  request: { method: 'GET', url: `https://blog.example.com/posts/${n}`, headers: [] },
  response: { status: 200, headers: [], content: { size: 2, mimeType: 'text/html', text: 'hi' } },
});

/** Each about 300 bytes of JSON, so that a small chunk limit cuts them into several chunks. */
const EVENTS = Array.from({ length: 24 }, (_, n) => ({
  id: `q7m2xa.${n}`,
  kind: n === 5 ? 'acme.audit' : 'click',
  t: 1789208121004.3 + n,
  tab: 3,
  detail: { target: { role: 'button', name: `Publish ${n}` }, note: 'x'.repeat(200) },
}));

const harWith = (events) => ({
  log: {
    version: '1.2',
    creator: { name: 'netcapture', version: '1.0.1', _protocol: 1 },
    browser: { name: 'Chrome', version: '141' },
    pages: [],
    entries: [entry(0), entry(1), entry(2)],
    _capture: { id: '20261016-120000-walkthrough', project: 'acme-shop', status: 'finished', events: events?.length },
    ...(events === undefined ? {} : { _events: events }),
  },
});

/**
 * A server that answers the handshake with `caps` and records each upload's
 * body. `count` is what a chunk's reply says of its events: 'stored' counts
 * them, 'none' leaves the count out, as a server without the feature does.
 * A body larger than `limit` bytes, once decoded, is refused with a 413, as
 * a proxy in front of a server would refuse it, whatever the handshake said.
 */
async function standIn(caps, { count = 'stored', limit = Infinity } = {}) {
  const uploads = [];
  const refused = [];
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    if (req.method === 'GET' && req.url === '/api/ingest') {
      res.writeHead(200, { 'content-type': 'application/json', 'x-netcapture-protocol': '1' });
      return res.end(JSON.stringify(caps));
    }
    const raw = Buffer.concat(pieces);
    const text = (req.headers['x-netcapture-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8');
    const body = JSON.parse(text);
    if (Buffer.byteLength(text) > limit) {
      refused.push(body);
      res.writeHead(413, { 'content-type': 'text/plain' });
      return res.end('too large');
    }
    uploads.push(body);
    res.writeHead(200, { 'content-type': 'application/json', 'x-netcapture-protocol': '1' });
    const events = Array.isArray(body.events) ? body.events.length : 0;
    res.end(
      JSON.stringify(
        body.op === 'chunk'
          ? { ok: true, seq: body.seq, entries: body.entries.length, ...(count === 'stored' ? { events } : {}) }
          : { ok: true, capture: { id: body.captureId } },
      ),
    );
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    uploads,
    refused,
    close: () => new Promise((done) => server.close(done)),
  };
}

const dir = await mkdtemp(join(tmpdir(), 'netcapture-import-events-'));
const env = (url) => ({ PATH: process.env.PATH, NETCAPTURE_URL: url, NETCAPTURE_SECRET: SECRET });
/** Runs the CLI against `url`; resolves to { stdout, stderr }, or rejects. */
const cli = (args, url) => promisify(execFile)(process.execPath, [CLI, ...args], { env: env(url), timeout: 60_000 });
const importFile = (file, url) => cli(['import', file, '--project', 'blog'], url);

const chunks = (server) => server.uploads.filter((u) => u.op === 'chunk');
const finishOf = (server) => server.uploads.find((u) => u.op === 'finish');
const sentEvents = (server) => chunks(server).flatMap((c) => c.events ?? []);

try {
  const files = {};
  for (const [name, events] of [
    ['with-events', EVENTS],
    ['without-events', undefined],
    ['empty-events', []],
  ]) {
    files[name] = join(dir, `${name}.har`);
    await writeFile(files[name], JSON.stringify(harWith(events)));
  }

  // --- what is sent ----------------------------------------------------------
  {
    const server = await standIn({ protocol: 1, maxChunkBytes: 1_000_000, features: ['policy', 'events'] });
    try {
      const { stdout } = await importFile(files['with-events'], server.base);
      check('a server listing the events feature is sent every event, in order, after the entries', () => {
        assert.deepEqual(sentEvents(server), EVENTS);
        assert.deepEqual(server.uploads.map((u) => u.op), ['start', 'chunk', 'chunk', 'finish']);
        const [first, second] = chunks(server);
        assert.equal(first.entries.length, 3);
        assert.equal('events' in first, false, 'the entries chunk carries no events field');
        assert.deepEqual([second.seq, second.entries], [2, []]);
      });
      check('and the finish gives the number of events and the chunks sent', () => {
        assert.equal(finishOf(server).events, EVENTS.length);
        assert.equal(finishOf(server).chunks, 2);
        assert.match(stdout, /\[blog\]\s+3 requests\s+24 events/);
      });
    } finally {
      await server.close();
    }
  }

  for (const [label, caps] of [
    ['a server without features', { protocol: 1, maxChunkBytes: 1_000_000 }],
    ['a server listing other features', { protocol: 1, maxChunkBytes: 1_000_000, features: ['policy', 'acme.audit'] }],
  ]) {
    const server = await standIn(caps);
    try {
      const { stderr } = await importFile(files['with-events'], server.base);
      check(`${label} is sent no events, and the finish no count`, () => {
        assert.equal(chunks(server).some((c) => 'events' in c), false);
        assert.deepEqual(server.uploads.map((u) => u.op), ['start', 'chunk', 'finish']);
        assert.equal('events' in finishOf(server), false);
      });
      check(`${label}: the import says the events were not imported`, () => {
        assert.match(stderr, /no "events" feature.*24 events are not imported/);
      });
    } finally {
      await server.close();
    }
  }

  for (const [label, file] of [
    ['a HAR without _events', 'without-events'],
    ['a HAR whose _events is empty', 'empty-events'],
  ]) {
    const server = await standIn({ protocol: 1, maxChunkBytes: 1_000_000, features: ['events'] });
    try {
      const { stderr } = await importFile(files[file], server.base);
      check(`${label}, to a server listing the feature, sends no events and no count`, () => {
        assert.deepEqual(server.uploads.map((u) => u.op), ['start', 'chunk', 'finish']);
        assert.equal(chunks(server).some((c) => 'events' in c), false);
        assert.equal('events' in finishOf(server), false, 'a capture whose page activity was not recorded is not given 0 events');
        assert.equal(stderr, '');
      });
    } finally {
      await server.close();
    }
  }

  // A small chunk limit: the events go on several chunks, each under it.
  {
    const server = await standIn({ protocol: 1, maxChunkBytes: 2_000, features: ['events'] });
    try {
      await importFile(files['with-events'], server.base);
      const withEvents = chunks(server).filter((c) => c.events);
      check('events are cut into chunks no larger than the maxChunkBytes the server asked for', () => {
        assert.ok(withEvents.length >= 4, `${withEvents.length} chunks of events`);
        assert.deepEqual(sentEvents(server), EVENTS);
        assert.deepEqual(chunks(server).map((c) => c.seq), chunks(server).map((_, i) => i + 1));
        for (const c of withEvents) assert.ok(JSON.stringify(c.events).length < 2_000 + 400, `${JSON.stringify(c.events).length} bytes`);
        assert.equal(finishOf(server).chunks, chunks(server).length);
      });
    } finally {
      await server.close();
    }
  }

  // A proxy that refuses what the handshake allowed: the events are split and sent again.
  {
    const server = await standIn({ protocol: 1, maxChunkBytes: 1_000_000, features: ['events'] }, { limit: 3_000 });
    try {
      await importFile(files['with-events'], server.base);
      check('a chunk of events refused with a 413 is split and sent again, in order', () => {
        assert.ok(server.refused.some((c) => c.events), 'a chunk of events was refused');
        assert.deepEqual(sentEvents(server), EVENTS);
        assert.deepEqual(chunks(server).map((c) => c.seq), chunks(server).map((_, i) => i + 1));
        assert.equal(finishOf(server).events, EVENTS.length);
      });
    } finally {
      await server.close();
    }
  }

  // A server that lists the feature but does not count the events in its
  // replies, as one whose operator turned it off after the handshake.
  {
    const server = await standIn({ protocol: 1, maxChunkBytes: 2_000, features: ['events'] }, { count: 'none' });
    try {
      const { stderr } = await importFile(files['with-events'], server.base);
      check('a reply that does not count the events sent stops the upload of events, with a warning', () => {
        assert.equal(chunks(server).filter((c) => c.events).length, 1);
        assert.match(stderr, /did not store the events it was sent \(its reply had no events count\)/);
        assert.match(stderr, /of the file's 24 events are not imported/);
        assert.equal(finishOf(server).events, EVENTS.length, 'the finish still gives the file\'s number');
      });
    } finally {
      await server.close();
    }
  }

  // --- end to end: get, then import, round-trips the events ------------------
  let reference;
  let plain;
  try {
    reference = await startReferenceServer({ secret: SECRET, name: 'netcapture-import-events-' });
    plain = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy' }, name: 'netcapture-import-events-plain-' });
    const ID = '20261016-120000-walkthrough';
    const ingest = (body) =>
      fetch(`${reference.base}/api/ingest`, {
        method: 'POST',
        headers: { 'x-netcapture-secret': SECRET, 'content-type': 'application/octet-stream', 'x-netcapture-encoding': 'gzip' },
        body: gzipSync(JSON.stringify({ captureId: ID, project: 'acme-shop', ...body })),
      }).then((r) => r.json());
    await ingest({ op: 'start', label: 'walkthrough', startedAt: '2026-10-16T12:00:00.000Z' });
    await ingest({ op: 'chunk', seq: 1, entries: [entry(0), entry(1)], pages: [], events: EVENTS.slice(0, 10) });
    await ingest({ op: 'chunk', seq: 2, entries: [entry(2)], pages: [], events: EVENTS.slice(10) });
    await ingest({ op: 'finish', endedAt: '2026-10-16T12:05:00.000Z', entries: 3, chunks: 2, events: EVENTS.length });

    const downloaded = join(dir, 'downloaded.har');
    await cli(['get', ID, '--project', 'acme-shop', '--out', downloaded], reference.base);
    const original = JSON.parse(await readFile(downloaded, 'utf8'));

    const { stdout } = await importFile(downloaded, reference.base);
    const id = stdout.match(/^(\S+)\s+\[blog\]/m)?.[1];
    const read = (extra) =>
      fetch(`${reference.base}/api/captures/${encodeURIComponent(id)}?project=blog${extra}`, { headers: { 'x-netcapture-secret': SECRET } }).then((r) =>
        r.json(),
      );
    const rows = await read('&view=events');
    const again = await read('');
    check('the downloaded HAR has the events', () => {
      assert.deepEqual(original.log._events, EVENTS);
    });
    check('get then import keeps every event, in order, and their number', () => {
      assert.ok(id, stdout);
      assert.equal(rows.count, EVENTS.length);
      assert.deepEqual(again.log._events, original.log._events);
      assert.equal(again.log._capture.events, EVENTS.length);
      assert.deepEqual(again.log.entries, original.log.entries);
    });

    const { stdout: plainOut, stderr } = await importFile(downloaded, plain.base);
    const plainId = plainOut.match(/^(\S+)\s+\[blog\]/m)?.[1];
    const plainHar = await fetch(`${plain.base}/api/captures/${encodeURIComponent(plainId)}?project=blog`, {
      headers: { 'x-netcapture-secret': SECRET },
    }).then((r) => r.json());
    check('a reference server without the feature imports the entries, without the events', () => {
      assert.ok(plainId, plainOut);
      assert.deepEqual(plainHar.log.entries, original.log.entries);
      assert.equal('_events' in plainHar.log, false);
      assert.equal('events' in plainHar.log._capture, false);
      assert.match(stderr, /no "events" feature/);
    });
  } finally {
    await reference?.stop();
    await plain?.stop();
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('import events');
console.log(results.join('\n'));
