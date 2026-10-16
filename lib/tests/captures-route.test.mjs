// The application's read route, app/api/captures/[id]/route.ts, run in this
// process over Vercel Blob storage, with fake-blob.mjs in place of the SDK, so
// that a read can be made to fail as the service fails one.
//
//   node lib/tests/captures-route.test.mjs
//
// The index, search, events and download are streamed: their status line is
// sent before the chunks are read. A chunk or events object that cannot be
// read must then break the body off, never be passed over as empty, which
// would end a response that only looks complete, with a lower count and every
// later row's n naming another entry or event. A read that fails before the
// status line is a 502.
//
// A streamed view also reads a chunk only once the client has taken what came
// before it, give or take the few reads readInOrder keeps in flight, so that a
// slow client never has the server read, and hold, the rest of the capture.
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `captures route: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
  );
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    if (specifier === '@vercel/blob') return { url: new URL('./fake-blob.mjs', import.meta.url).href, shortCircuit: true };
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const SECRET = 'test-secret';
process.env.NETCAPTURE_SECRET = SECRET;
// So that lib/store.ts picks the Vercel Blob backend.
delete process.env.NETCAPTURE_DIR;

const { GET } = await import('../../app/api/captures/[id]/route.ts');
const { blobStore } = await import('../storage/blob.ts');
const fakeBlob = await import('./fake-blob.mjs');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the reads, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the reads before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

// The route logs every failure it meets, which here are the point.
const logged = [];
console.error = (...args) => logged.push(args.map(String).join(' '));

const PROJECT = 'acme-shop';
const ID = '20261015T000000Z-read-failure';
const key = (dir, seq) => `captures/${PROJECT}/${ID}/${dir}/${String(seq).padStart(6, '0')}.json`;

/** Two events a chunk, as the events feature stores them; chunk 2's are events 2 and 3. */
const event = (seq, i) => ({ id: `q7m2xa.${seq}.${i}`, kind: 'click', t: Date.UTC(2026, 9, 15, 12, seq, i), detail: { i } });

/** Two entries a chunk; chunk 2's are entries 2 and 3 of the capture. */
const entry = (seq, i) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 15, 12, seq, i)).toISOString(),
  request: { method: 'GET', url: `https://shop.example.com/${seq}/${i}` },
  response: { status: 200, content: { size: 2, mimeType: 'application/json', text: '{}' } },
});
await blobStore.startCapture({ id: ID, project: PROJECT, label: 'read failure', startedAt: '2026-10-15T12:00:00.000Z' });
for (const seq of [1, 2, 3]) {
  await blobStore.writeChunk(PROJECT, ID, seq, [entry(seq, 0), entry(seq, 1)], [{ id: `page_${seq}`, title: 'https://shop.example.com/' }]);
  await blobStore.writeEvents(PROJECT, ID, seq, [event(seq, 0), event(seq, 1)]);
}

/** The route's response to a read of capture `id`. */
const respond = (query, id = ID) =>
  GET(new Request(`http://127.0.0.1/api/captures/${id}?project=${PROJECT}${query}`, { headers: { 'x-netcapture-secret': SECRET } }), {
    params: Promise.resolve({ id }),
  });

/**
 * A request to the route, its body read to the end: { status, text }, or
 * { status, broken } when the body was broken off.
 */
async function read(query) {
  const res = await respond(query);
  try {
    return { status: res.status, text: await res.text() };
  } catch (err) {
    return { status: res.status, broken: String(err.message || err) };
  }
}

/** Runs `fn` while every read of the object at `objectKey` throws `error()`. */
async function whileFailing(objectKey, error, fn) {
  fakeBlob.failing.set(objectKey, error());
  try {
    return await fn();
  } finally {
    fakeBlob.failing.delete(objectKey);
  }
}

const STREAMED = [
  ['view=index', '&view=index'],
  ['view=search', '&view=search&q=shop.example.com'],
  ['the download', ''],
];
/** What reads events: view=events, and the download, whose _events follow its entries. */
const EVENTS_STREAMED = [
  ['view=events', '&view=events'],
  ['the download', ''],
];

// --- every chunk read ----------------------------------------------------------
{
  const index = JSON.parse((await read('&view=index')).text);
  const har = JSON.parse((await read('')).text);
  check('with every chunk read, the index and the download hold all six entries', () => {
    assert.equal(index.count, 6);
    assert.deepEqual(index.entries.map((row) => row.url), har.log.entries.map((e) => e.request.url));
    assert.equal(har.log.pages.length, 3);
  });
  const events = JSON.parse((await read('&view=events')).text);
  check('and view=events and the download all six events', () => {
    assert.equal(events.count, 6);
    assert.deepEqual(events.events.map((row) => row.id), har.log._events.map((e) => e.id));
  });
}

// --- a chunk that cannot be read -------------------------------------------------
await whileFailing(key('chunks', 2), fakeBlob.unavailable, async () => {
  for (const [what, query] of STREAMED) {
    const res = await read(query);
    check(`${what}: a chunk that cannot be read breaks the body off, after its 200`, () => {
      assert.equal(res.status, 200);
      assert.ok(res.broken, `the body ended normally: ${res.text?.slice(-120)}`);
      assert.match(res.broken, /503/);
    });
  }
  const later = await read('&view=entry&n=4');
  const earlier = await read('&view=entry&n=1');
  check('view=entry past the chunk that cannot be read is 502, not the entry after it', () => {
    assert.equal(later.status, 502, later.text);
    assert.equal(typeof JSON.parse(later.text).error, 'string');
  });
  check('view=entry before it reads as usual', () => {
    assert.equal(earlier.status, 200, earlier.text);
    assert.equal(JSON.parse(earlier.text).entry.request.url, entry(1, 1).request.url);
  });
  const chunk = await read('&view=chunk&seq=2');
  check('view=chunk of that seq is 502', () => assert.equal(chunk.status, 502, chunk.text));
});

await whileFailing(key('events', 2), fakeBlob.unavailable, async () => {
  for (const [what, query] of EVENTS_STREAMED) {
    const res = await read(query);
    check(`${what}: an events object that cannot be read breaks the body off, after its 200`, () => {
      assert.equal(res.status, 200);
      assert.ok(res.broken, `the body ended normally: ${res.text?.slice(-120)}`);
      assert.match(res.broken, /503/);
    });
  }
  const later = await read('&view=event&n=4');
  const earlier = await read('&view=event&n=1');
  check('view=event past the events object that cannot be read is 502, not the event after it', () => {
    assert.equal(later.status, 502, later.text);
    assert.equal(typeof JSON.parse(later.text).error, 'string');
  });
  check('view=event before it reads as usual', () => {
    assert.equal(earlier.status, 200, earlier.text);
    assert.deepEqual(JSON.parse(earlier.text).event, event(1, 1));
  });
});

await whileFailing(key('pages', 2), fakeBlob.unavailable, async () => {
  const har = await read('');
  check('a pages object that cannot be read makes the download a 502, before anything is sent', () => {
    assert.equal(har.status, 502, har.text ?? har.broken);
    assert.equal(typeof JSON.parse(har.text).error, 'string');
  });
});

// --- a chunk deleted after it was listed -------------------------------------------
await whileFailing(key('chunks', 2), fakeBlob.notFound, async () => {
  const index = await read('&view=index');
  const har = await read('');
  check('a chunk no longer stored when its turn comes is left out, as the capture is being deleted', () => {
    assert.equal(JSON.parse(index.text).count, 4);
    assert.equal(JSON.parse(har.text).log.entries.length, 4);
  });
});
await whileFailing(key('events', 2), fakeBlob.notFound, async () => {
  const events = await read('&view=events');
  const har = await read('');
  check('and so is an events object', () => {
    assert.equal(JSON.parse(events.text).count, 4);
    assert.equal(JSON.parse(har.text).log._events.length, 4);
  });
});

check('each failure was logged', () => assert.ok(logged.some((line) => /503/.test(line)), logged.join('\n')));

// --- a client that reads slowly ----------------------------------------------------
{
  const SLOW = '20261015T000001Z-slow-reader';
  const CHUNKS = 40;
  /** How many reads readInOrder keeps in flight. */
  const WINDOW = 6;
  await blobStore.startCapture({ id: SLOW, project: PROJECT, label: 'slow reader', startedAt: '2026-10-15T12:00:00.000Z' });
  for (let seq = 1; seq <= CHUNKS; seq++) {
    await blobStore.writeChunk(PROJECT, SLOW, seq, [entry(seq, 0)], []);
    await blobStore.writeEvents(PROJECT, SLOW, seq, [event(seq, 0)]);
  }
  const chunkReads = (from, dir) => fakeBlob.calls.slice(from).filter((c) => c.fn === 'get' && c.key.includes(`/${SLOW}/${dir}/`)).length;

  for (const [what, query, dir] of [
    ['the download', '', 'chunks'],
    ['view=index', '&view=index', 'chunks'],
    ['view=search', '&view=search&q=shop.example.com', 'chunks'],
    ['view=events', '&view=events', 'events'],
  ]) {
    const from = fakeBlob.calls.length;
    const reader = (await respond(query, SLOW)).body.getReader();
    // The opening, then the first chunk's part.
    let text = '';
    const decoder = new TextDecoder();
    for (let i = 0; i < 2; i++) text += decoder.decode((await reader.read()).value, { stream: true });
    // Time for a server that reads ahead to have read on.
    for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 5));
    const early = chunkReads(from, dir);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const all = chunkReads(from, dir);
    // The reads in flight, one started as the part taken left the window,
    // and one for the part the stream queues ahead of its reader.
    check(`${what}: with one ${dir === 'events' ? 'events object' : 'chunk'}'s part taken, at most ${WINDOW + 2} of the ${CHUNKS} have been read`, () =>
      assert.ok(early >= 1 && early <= WINDOW + 2, `${early} read`));
    check(`${what}: and every one, once each, when the client has taken the rest`, () => {
      assert.equal(all, CHUNKS);
      assert.doesNotThrow(() => JSON.parse(text));
    });
  }
}

console.log('captures route');
console.log(results.join('\n'));
