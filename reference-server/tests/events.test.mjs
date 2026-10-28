// The events feature: a chunk may carry `events`, the page activity recorded
// with it, which a server that advertises the feature stores at the chunk's
// seq, as sent, and counts in its reply. The events are read back with
// view=events (rows, without their detail) and view=event (one, whole), with
// the chunk views, and at the end of the HAR download as log._events. Index
// rows carry the fields that join an entry to the events, and a finish may
// carry the number of events. NETCAPTURE_FEATURES chooses what a server
// advertises.
//
//   node reference-server/tests/events.test.mjs
//   node reference-server/tests/events.test.mjs <base-url> [<data-dir>]
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes, once as it is and once for
// each NETCAPTURE_FEATURES setting below; and, when it has been built (`npm
// run build`), the application, the same way. Given the address of a running
// server that advertises the feature, it tests that server instead, with the
// secret in NETCAPTURE_SECRET, and deletes the captures it wrote; given also
// the directory it stores captures in (NETCAPTURE_DIR for the application),
// it checks the listed sizes against the files, and stores an events file
// itself to check that the download splices it as stored. CI runs it against
// the application.
//
// The conformance suite checks what every server with the feature must do
// (cli/verify.mjs, "events"). This test adds what these servers do besides:
// events that are not objects, an events field that is not an array, the
// event members a row replaces, the parameters they refuse, the stored text
// in the download, and the operator's switch.

import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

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
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const OTHER = 'blog';
const ID = '20261016T000000Z-events';
/** Events that are not objects. */
const ODD_ID = '20261016T000001Z-events-odd';
/** A capture without events. */
const PLAIN_ID = '20261016T000002Z-events-none';
/** Stored by this test in the data directory, as no server writes it. */
const STORED_ID = '20261016T000003Z-events-stored';
/** In every detail, so that one in a row shows. */
const DETAIL_MARKER = 'zzzz-detail-marker';

const entry = (n, extra = {}) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 16, 12, 0, n)).toISOString(),
  time: n,
  request: { method: 'GET', url: `https://shop.example.com/api/items/${n}`, headers: [] },
  response: { status: 200, headers: [], content: { size: 8, mimeType: 'application/json', text: `{"n":${n}}` } },
  _resourceType: 'Fetch',
  _tabId: 3,
  ...extra,
});
/** An entry with every field an index row joins on, as the extension records them. */
const JOINED = entry(0, {
  pageref: 'page_q7m2xa_1',
  _frameId: 'F1A2B3C4',
  _requestId: '6120.311',
  _initiator: { type: 'script', url: 'https://shop.example.com/app.js', stack: { callFrames: [] } },
  _operation: 'graphql:SearchPosts',
  _target: { type: 'iframe', url: 'https://pay.example.com/frame' },
});
/** One with none of them. */
const BARE = entry(1);
/** One whose _initiator and _target have no type, so that neither is a row field. */
const UNTYPED = entry(2, { _initiator: 'parser', _target: { url: 'https://shop.example.com/worker.js' } });

const event = (i, extra = {}) => ({ id: `q7m2xa.${i}`, kind: 'click', t: 1789208121004.3 + i, tab: 3, ...extra });
const EVENTS = [
  event(0, { frame: 'F1A2B3C4', top: true, page: 'page_q7m2xa_1', detail: { target: { role: 'button', name: DETAIL_MARKER } } }),
  // A kind of another recorder, fields no version defines, and members named
  // as the row's own, which the row replaces.
  event(1, { kind: 'acme.note', acmeField: { list: [1, 'two', null] }, n: 99, seq: 'mine', detail: DETAIL_MARKER }),
  event(2, { kind: 'navigate', url: 'https://shop.example.com/cart', how: 'load' }),
  event(3, { kind: 'mark', text: 'café "quoted" </script>', detail: { more: DETAIL_MARKER } }),
];
/** A row: the event without its detail, with n and seq. */
const rowOf = (ev, n, seq) => {
  const { detail, n: _n, seq: _seq, ...rest } = ev;
  return { n, seq, ...rest };
};
const ROWS = [rowOf(EVENTS[0], 0, 1), rowOf(EVENTS[1], 1, 1), rowOf(EVENTS[2], 2, 2), rowOf(EVENTS[3], 3, 4)];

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
    return { status: res.status, headers: res.headers, text, body };
  };
  const capture = (id, query, project = PROJECT) => read(`/api/captures/${id}?project=${project}${query}`);
  const remove = (id, project = PROJECT) =>
    fetch(`${base}/api/captures?id=${id}&project=${project}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).then((r) => r.json()).catch(() => null);
  return { ingest, read, capture, remove };
}

const chunk = (id, seq, fields) => ({ op: 'chunk', captureId: id, project: PROJECT, seq, ...fields });

/** The checks every server advertising the feature passes. `dir` is its data directory, when known. */
async function featureChecks(label, base, dir) {
  const api = client(base);
  const { ingest, capture } = api;
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    check(`${label}: the handshake lists the events feature, and the views events and event`, () => {
      assert.ok(caps.features?.includes('events'), JSON.stringify(caps.features));
      assert.ok(caps.views.includes('events') && caps.views.includes('event'), JSON.stringify(caps.views));
    });

    // --- upload ----------------------------------------------------------------
    await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'events', startedAt: new Date().toISOString() });
    const replies = {
      withEvents: await ingest(chunk(ID, 1, { entries: [JOINED, BARE], pages: [], events: EVENTS.slice(0, 2) })),
      noEntries: await ingest(chunk(ID, 2, { events: EVENTS.slice(2, 3) })),
      without: await ingest(chunk(ID, 3, { entries: [UNTYPED], pages: [] })),
      replaced: await ingest(chunk(ID, 4, { entries: [], events: [event(90), event(91)] })),
      empty: await ingest(chunk(ID, 5, { entries: [], events: [event(92)] })),
      absent: await ingest(chunk(ID, 6, { entries: [], events: [event(93)] })),
      notArray: await ingest(chunk(ID, 7, { entries: [], events: [event(94)] })),
    };
    const again = {
      replaced: await ingest(chunk(ID, 4, { entries: [], events: EVENTS.slice(3) })),
      empty: await ingest(chunk(ID, 5, { entries: [], events: [] })),
      absent: await ingest(chunk(ID, 6, { entries: [] })),
      notArray: await ingest(chunk(ID, 7, { entries: [], events: { kind: 'click' } })),
    };
    // A server that has the blobs feature too counts references in `refs`.
    const replyOf = ({ body: { refs: _refs, ...body } = {} }) => body;
    check(`${label}: a chunk's reply counts the events it stored`, () => {
      assert.deepEqual(replyOf(replies.withEvents), { ok: true, seq: 1, entries: 2, events: 2 });
      assert.deepEqual(replyOf(replies.noEntries), { ok: true, seq: 2, entries: 0, events: 1 });
      assert.deepEqual(replyOf(again.replaced), { ok: true, seq: 4, entries: 0, events: 1 });
    });
    check(`${label}: and is 0 for a chunk without events, with an empty list, or with events that are not a list`, () => {
      assert.deepEqual(replyOf(replies.without), { ok: true, seq: 3, entries: 1, events: 0 });
      assert.deepEqual([again.empty.body?.events, again.absent.body?.events, again.notArray.body?.events], [0, 0, 0]);
      assert.equal(again.notArray.status, 200);
    });
    const finished = await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 3, chunks: 7, events: 4 });
    check(`${label}: finish stores the events count`, () => {
      assert.equal(finished.status, 200, JSON.stringify(finished.body));
      assert.equal(finished.body.capture.events, 4);
    });

    // --- view=events -------------------------------------------------------------
    const listed = await capture(ID, '&view=events');
    check(`${label}: view=events lists every event left stored, in seq order, n from 0, with its seq and without its detail`, () => {
      assert.equal(listed.status, 200, listed.text);
      assert.equal(listed.body.capture, ID);
      assert.equal(listed.body.count, 4);
      assert.deepEqual(listed.body.events, ROWS);
    });
    check(`${label}: a row's n and seq are the server's, whatever members of those names the event has`, () =>
      assert.deepEqual([listed.body.events[1].n, listed.body.events[1].seq], [1, 1]));
    check(`${label}: no detail reaches a row`, () => assert.ok(!listed.text.includes(DETAIL_MARKER), listed.text));
    check(`${label}: view=events is streamed JSON, with the protocol header, not cached, its count after its rows`, () => {
      assert.match(listed.headers.get('content-type') ?? '', /application\/json/);
      assert.equal(listed.headers.get('x-netcapture-protocol'), '1');
      assert.equal(listed.headers.get('cache-control'), 'no-store');
      assert.equal(listed.headers.get('content-length'), null);
      assert.ok(listed.text.indexOf('"count"') > listed.text.lastIndexOf(']'), listed.text.slice(-60));
    });
    const after = {};
    for (const n of [0, 2, 3, 10]) after[n] = await capture(ID, `&view=events&after=${n}`);
    check(`${label}: after=n lists only the rows after n, and count is still every event`, () => {
      assert.deepEqual(after[0].body.events, ROWS.slice(1));
      assert.deepEqual(after[2].body.events, ROWS.slice(3));
      assert.deepEqual(after[3].body.events, []);
      assert.deepEqual(after[10].body.events, []);
      assert.deepEqual([0, 2, 3, 10].map((n) => after[n].body.count), [4, 4, 4, 4]);
    });
    const refusedAfter = [];
    for (const bad of ['', '-1', '1.5', 'abc', '+1', '01', ' 1', '1e0']) {
      const res = await capture(ID, `&view=events&after=${encodeURIComponent(bad)}`);
      if (res.status !== 400 || typeof res.body?.error !== 'string') refusedAfter.push(`${JSON.stringify(bad)}: ${res.status}`);
    }
    check(`${label}: an after that is not an integer of 0 or more written plainly is 400`, () => assert.deepEqual(refusedAfter, []));

    // --- view=event ---------------------------------------------------------------
    const whole = [];
    for (let n = 0; n < 4; n++) whole.push(await capture(ID, `&view=event&n=${n}`));
    check(`${label}: view=event returns each event whole, as sent, detail and all`, () => {
      for (const [n, res] of whole.entries()) {
        assert.equal(res.status, 200, res.text);
        assert.deepEqual(res.body, { capture: ID, n, event: EVENTS[n] });
      }
      assert.match(whole[0].headers.get('content-type') ?? '', /application\/json/);
      assert.equal(whole[0].headers.get('x-netcapture-protocol'), '1');
    });
    const beyond = await capture(ID, '&view=event&n=4');
    check(`${label}: an n past the last event is 404, with the count`, () => {
      assert.equal(beyond.status, 404, beyond.text);
      assert.equal(typeof beyond.body?.error, 'string');
      assert.equal(beyond.body?.count, 4);
    });
    const refusedN = [];
    for (const bad of [null, '', '-1', '1.5', 'abc', '+1', '01']) {
      const res = await capture(ID, bad === null ? '&view=event' : `&view=event&n=${encodeURIComponent(bad)}`);
      if (res.status !== 400 || typeof res.body?.error !== 'string') refusedN.push(`${JSON.stringify(bad)}: ${res.status}`);
    }
    check(`${label}: a missing n, or one that is not an integer of 0 or more written plainly, is 400`, () => assert.deepEqual(refusedN, []));

    // --- index rows ------------------------------------------------------------------
    const index = await capture(ID, '&view=index');
    const search = await capture(ID, '&view=search&q=shop.example.com&in=url');
    check(`${label}: index rows carry page, frame, req, initiator, op and target, the last two by type alone`, () => {
      const row = index.body.entries[0];
      assert.deepEqual(
        { page: row.page, frame: row.frame, req: row.req, initiator: row.initiator, op: row.op, target: row.target },
        { page: 'page_q7m2xa_1', frame: 'F1A2B3C4', req: '6120.311', initiator: 'script', op: 'graphql:SearchPosts', target: 'iframe' },
      );
    });
    check(`${label}: and none of them when the entry has not the field, or an _initiator or _target without a type`, () => {
      for (const row of index.body.entries.slice(1)) {
        for (const field of ['page', 'frame', 'req', 'initiator', 'op', 'target']) assert.equal(field in row, false, `${field} in ${JSON.stringify(row)}`);
      }
    });
    check(`${label}: search rows are index rows`, () => assert.deepEqual(search.body.entries, index.body.entries));
    check(`${label}: the index metadata carries the events count from finish`, () => assert.equal(index.body.capture.events, 4));

    // --- the download -----------------------------------------------------------------
    const har = await capture(ID, '');
    check(`${label}: the download carries log._events, in seq order, as sent`, () => {
      assert.equal(har.status, 200, har.text.slice(0, 200));
      assert.deepEqual(har.body.log._events, EVENTS);
      assert.deepEqual(har.body.log.entries, [JOINED, BARE, UNTYPED]);
      assert.equal(har.body.log._capture.events, 4);
    });
    check(`${label}: _events follows the entries, at the end of the log`, () => assert.match(har.text, /\],"_events":\[.*\]\}\}$/s));

    // --- the chunk views ---------------------------------------------------------------
    const chunks = await capture(ID, '&view=chunks');
    const sizes = new Map((chunks.body?.chunks ?? []).map((c) => [c.seq, c.events]));
    check(`${label}: view=chunks lists the size of each seq's events, 0 for a seq without`, () => {
      assert.deepEqual([...sizes.keys()], [1, 2, 3, 4, 5, 6, 7]);
      for (const seq of [1, 2, 4]) assert.ok(sizes.get(seq) > 0, `seq ${seq}: ${sizes.get(seq)}`);
      for (const seq of [3, 5, 6, 7]) assert.equal(sizes.get(seq), 0, `seq ${seq}`);
    });
    if (dir) {
      const stored = await Promise.all(
        [1, 2, 4].map((seq) => stat(join(dir, 'captures', PROJECT, ID, 'events', `${String(seq).padStart(6, '0')}.json`)).then((s) => s.size)),
      );
      check(`${label}: each listed events size is the stored file's`, () => assert.deepEqual([1, 2, 4].map((seq) => sizes.get(seq)), stored));
    }
    const one = await capture(ID, '&view=chunk&seq=1');
    const two = await capture(ID, '&view=chunk&seq=2');
    const three = await capture(ID, '&view=chunk&seq=3');
    check(`${label}: view=chunk returns a seq's events as sent, and [] for a seq without`, () => {
      assert.deepEqual(one.body.events, EVENTS.slice(0, 2));
      assert.deepEqual(one.body.entries, [JOINED, BARE]);
      assert.deepEqual(two.body.entries, []);
      assert.deepEqual(two.body.events, EVENTS.slice(2, 3));
      assert.deepEqual(three.body.events, []);
    });

    // --- other projects, other captures ---------------------------------------------------
    const unknown = [
      await capture(ID, '&view=events', OTHER),
      await capture(ID, '&view=event&n=0', OTHER),
    ];
    check(`${label}: the events of an id not started in another project are 404 there`, () =>
      assert.deepEqual(unknown.map((r) => r.status), [404, 404]));
    // The same id in another project is another capture, with an event of its
    // own at seq 1, where this project's capture has two.
    const OWN = event(80, { kind: 'acme.other' });
    await ingest({ op: 'start', captureId: ID, project: OTHER, label: 'same id' });
    await ingest({ op: 'chunk', captureId: ID, project: OTHER, seq: 1, entries: [BARE], pages: [], events: [OWN] });
    const elsewhere = {
      rows: await capture(ID, '&view=events', OTHER),
      one: await capture(ID, '&view=event&n=0', OTHER),
      beyond: await capture(ID, '&view=event&n=1', OTHER),
      har: await capture(ID, '', OTHER),
      own: await capture(ID, '&view=events'),
    };
    check(`${label}: events do not resolve in another project, where the same id has its own`, () => {
      assert.deepEqual(elsewhere.rows.body, { capture: ID, events: [rowOf(OWN, 0, 1)], count: 1 });
      assert.deepEqual(elsewhere.one.body?.event, OWN);
      assert.deepEqual([elsewhere.beyond.status, elsewhere.beyond.body?.count], [404, 1]);
      assert.deepEqual(elsewhere.har.body?.log?._events, [OWN]);
    });
    check(`${label}: and this project's events are as they were`, () =>
      assert.deepEqual(elsewhere.own.body, { capture: ID, events: ROWS, count: 4 }));

    await ingest({ op: 'start', captureId: PLAIN_ID, project: PROJECT, label: 'no events' });
    await ingest(chunk(PLAIN_ID, 1, { entries: [BARE], pages: [] }));
    const plainFinish = await ingest({ op: 'finish', captureId: PLAIN_ID, project: PROJECT, entries: 1, chunks: 1 });
    const plain = { har: await capture(PLAIN_ID, ''), events: await capture(PLAIN_ID, '&view=events'), chunk: await capture(PLAIN_ID, '&view=chunk&seq=1') };
    check(`${label}: a capture without events downloads with no _events, and lists none`, () => {
      assert.equal('_events' in plain.har.body.log, false);
      assert.deepEqual(plain.har.body.log.entries, [BARE]);
      assert.deepEqual(plain.events.body, { capture: PLAIN_ID, events: [], count: 0 });
      assert.deepEqual(plain.chunk.body.events, []);
    });
    check(`${label}: a finish without an events count stores none`, () => assert.equal('events' in plainFinish.body.capture, false));
    const kept = [
      await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 3, chunks: 7 }),
      await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 3, chunks: 7, events: 'four' }),
      await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 3, chunks: 7, events: -1 }),
      await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 3, chunks: 7, events: 2.5 }),
    ];
    check(`${label}: a finish without a count of 0 or more is not refused, and leaves the stored count as it was`, () => {
      assert.deepEqual(kept.map((r) => r.status), [200, 200, 200, 200]);
      assert.deepEqual(kept.map((r) => r.body.capture.events), [4, 4, 4, 4]);
    });

    // Events need not be objects: they are stored as sent, and a row of one
    // that is not an object, or has nothing but a detail, has n and seq alone.
    const ODD = [42, null, 'text', [1, 2], { detail: DETAIL_MARKER }];
    await ingest({ op: 'start', captureId: ODD_ID, project: PROJECT, label: 'odd events' });
    const oddReply = await ingest(chunk(ODD_ID, 1, { entries: [], events: ODD }));
    const odd = { rows: await capture(ODD_ID, '&view=events'), one: await capture(ODD_ID, '&view=event&n=1'), har: await capture(ODD_ID, '') };
    check(`${label}: events that are not objects are stored and counted as sent`, () => {
      assert.equal(oddReply.body?.events, 5);
      assert.deepEqual(odd.har.body.log._events, ODD);
      assert.deepEqual(odd.one.body, { capture: ODD_ID, n: 1, event: null });
    });
    check(`${label}: and their rows hold n and seq alone`, () =>
      assert.deepEqual(odd.rows.body.events, ODD.map((_, n) => ({ n, seq: 1 }))));

    // An events file as no server writes it: the download splices it as stored.
    if (dir) {
      await ingest({ op: 'start', captureId: STORED_ID, project: PROJECT, label: 'stored text' });
      await ingest(chunk(STORED_ID, 1, { entries: [BARE], events: [event(0)] }));
      const text = '[ {"id" : "q7m2xa.0", "kind" : "click", "t" : 1.50, "url" : "https:\\/\\/shop.example.com\\/caf\\u00e9"} ]';
      await writeFile(join(dir, 'captures', PROJECT, STORED_ID, 'events', '000001.json'), text);
      const stored = await capture(STORED_ID, '');
      check(`${label}: the download splices the events as stored, not parsed and written again`, () => {
        assert.ok(stored.text.includes(`"_events":[${text.slice(1, -1).trim()}]`), stored.text.slice(-200));
        assert.deepEqual(stored.body.log._events, JSON.parse(text));
      });
    } else {
      results.push(`  skip ${label}: the download splices the events as stored: the data directory was not given`);
    }

    // --- delete --------------------------------------------------------------------------
    const removed = await api.remove(ID);
    await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'events, again' });
    const afterDelete = await capture(ID, '&view=events');
    check(`${label}: delete removes a capture's events, and counts them`, () => {
      // The metadata, seven chunks and three events files.
      assert.equal(removed?.removed, 11);
      assert.deepEqual(afterDelete.body, { capture: ID, events: [], count: 0 });
    });
  } finally {
    for (const id of [ID, ODD_ID, PLAIN_ID, STORED_ID]) await api.remove(id);
    await api.remove(ID, OTHER);
  }
}

/**
 * The checks of a server that implements the feature and does not list it:
 * it behaves as a server without it, which ignores the field it does not
 * recognise, has no such views, and so answers them with the HAR download.
 */
async function offChecks(label, base) {
  const api = client(base);
  const { ingest, capture } = api;
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    await ingest({ op: 'start', captureId: ID, project: PROJECT, label: 'events off' });
    const reply = await ingest(chunk(ID, 1, { entries: [JOINED], pages: [], events: EVENTS.slice(0, 2) }));
    const finished = await ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 1, chunks: 1, events: 2 });
    const views = { events: await capture(ID, '&view=events'), event: await capture(ID, '&view=event&n=0') };
    const har = await capture(ID, '');
    const index = await capture(ID, '&view=index');
    const chunks = await capture(ID, '&view=chunks');
    const one = await capture(ID, '&view=chunk&seq=1');
    check(`${label}: the handshake lists neither the feature nor its views`, () => {
      assert.equal(caps.features.includes('events'), false, JSON.stringify(caps.features));
      assert.equal(caps.views.includes('events') || caps.views.includes('event'), false, JSON.stringify(caps.views));
    });
    check(`${label}: a chunk's reply has no events count, and finish stores none`, () => {
      const { refs: _refs, ...body } = reply.body;
      assert.deepEqual(body, { ok: true, seq: 1, entries: 1 });
      assert.equal('events' in finished.body.capture, false);
    });
    check(`${label}: view=events and view=event are answered with the HAR download, which has no _events`, () => {
      for (const res of [views.events, views.event, har]) {
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.log.entries, [JOINED]);
        assert.equal('_events' in res.body.log, false);
      }
    });
    check(`${label}: index rows carry no join fields, and the chunk views no events`, () => {
      assert.equal(['page', 'frame', 'req', 'initiator', 'op', 'target'].some((f) => f in index.body.entries[0]), false, JSON.stringify(index.body.entries[0]));
      assert.equal(chunks.body.chunks[0].events, 0);
      assert.equal('events' in one.body, false);
    });
  } finally {
    await api.remove(ID);
  }
}

try {
  if (given) {
    const base = given.replace(/\/+$/, '');
    await waitUp(base);
    await featureChecks(given, base, givenDir ?? null);
  } else {
    const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-events-' });
    try {
      await featureChecks('reference server', server.base, server.dir);
    } finally {
      await server.stop();
    }

    // --- NETCAPTURE_FEATURES --------------------------------------------------
    for (const [setting, features] of [
      ['', ['policy', 'events', 'blobs']],
      ['events', ['events']],
      ['policy', ['policy']],
      ['none', []],
    ]) {
      const server = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: setting }, name: 'netcapture-events-' });
      try {
        const caps = await (await fetch(`${server.base}/api/ingest`)).json();
        check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: advertises ${JSON.stringify(features)}`, () => assert.deepEqual(caps.features, features));
        if (features.includes('events')) {
          const api = client(server.base);
          const reply = await api.ingest(chunk(ID, 1, { entries: [], events: EVENTS.slice(0, 1) }));
          await api.remove(ID);
          check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: stores a chunk's events`, () => assert.equal(reply.body?.events, 1));
        } else {
          await offChecks(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}`, server.base);
        }
      } finally {
        await server.stop();
      }
    }

    // --- the application ------------------------------------------------------
    if (applicationBuilt()) {
      const app = await startApplication({ secret: SECRET, name: 'netcapture-events-app-' });
      try {
        await featureChecks('application', app.base, app.dir);
      } finally {
        await app.stop();
      }
      const off = await startApplication({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy' }, name: 'netcapture-events-app-' });
      try {
        await offChecks('application, NETCAPTURE_FEATURES="policy"', off.base);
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

console.log(`events (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
