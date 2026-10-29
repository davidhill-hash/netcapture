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

// --- blobs ---------------------------------------------------------------------------
// With the feature listed, as an operator lists it: a blob served by
// view=blob, read through the cache, and put back in the download and
// view=entry; a rate-limited read of one answered as the upload route
// answers one, and a blob that cannot be read part way breaking the body off.
{
  const { blobKey } = await import('../storage/shared.ts');
  const { createHash } = await import('node:crypto');
  const { BLOB_CSP } = await import('../security-headers.mjs');
  const { BLOBS_AHEAD, MAX_BLOB_SEARCH_BYTES } = await import('../rehydrate.ts');
  const before = process.env.NETCAPTURE_FEATURES;
  process.env.NETCAPTURE_FEATURES = 'policy,events,blobs';
  try {
    const BLOBS_ID = '20261028T000000Z-blob-reads';
    const text = Buffer.from('{"stored":"once","note":"café"}');
    const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
    await blobStore.writeBlob(PROJECT, digest, text, { compress: true });
    await blobStore.startCapture({ id: BLOBS_ID, project: PROJECT, label: 'blob reads', startedAt: '2026-10-28T00:00:00.000Z' });
    const referring = { ...entry(1, 0), response: { status: 200, content: { size: text.length, mimeType: 'application/json', _blob: { digest, bytes: text.length } } } };
    await blobStore.writeChunk(PROJECT, BLOBS_ID, 1, [entry(1, 1), referring], [], { compress: true });
    const at = (query) => respond(query, BLOBS_ID);
    const textOf = async (res) => {
      try {
        return await res.text();
      } catch (err) {
        return { broken: String(err.message || err) };
      }
    };

    const from = fakeBlob.calls.length;
    const blob = await at(`&view=blob&digest=${digest}`);
    const bytes = Buffer.from(await blob.arrayBuffer());
    const reads = fakeBlob.calls.slice(from).filter((c) => c.fn === 'get' && c.key === blobKey(PROJECT, digest));
    check('blobs: view=blob gives the bytes uploaded, from the gzip they are stored in, read through the cache', () => {
      assert.equal(blob.status, 200);
      assert.deepEqual(bytes, text);
      assert.deepEqual(reads.map((c) => c.options), [{ access: 'private', useCache: true }]);
    });
    check("blobs: with the route's own headers, the policy next.config.mjs gives one among them", () => {
      assert.equal(blob.headers.get('content-type'), 'application/octet-stream');
      assert.equal(blob.headers.get('content-security-policy'), BLOB_CSP);
      // Never cached: a browser's cache would give it to a request without the secret.
      assert.equal(blob.headers.get('cache-control'), 'no-store');
      assert.equal(blob.headers.get('repr-digest'), `sha-256=:${createHash('sha256').update(text).digest('base64')}:`);
      assert.equal(blob.headers.get('x-netcapture-protocol'), '1');
    });
    const twice = await at(`&view=blob&view=index&digest=${digest}`);
    check('blobs: view=blob given with another view is 400, as next.config.mjs reads the last', () => assert.equal(twice.status, 400));

    const har = JSON.parse(await (await at('')).text());
    const one = JSON.parse(await (await at('&view=entry&n=1')).text());
    check('blobs: the download and view=entry put the body back', () => {
      assert.equal(har.log.entries[1].response.content.text, text.toString());
      assert.equal(one.entry.response.content.text, text.toString());
    });

    // The store's 429, which get() gives as a BlobError naming the status.
    await whileFailing(blobKey(PROJECT, digest), () => new fakeBlob.BlobServiceRateLimited(9), async () => {
      const busy = await at(`&view=blob&digest=${digest}`);
      const busyEntry = await at('&view=entry&n=1');
      const busyBody = await textOf(busyEntry);
      const stored = await at('&view=entry&n=1&blobs=refs');
      const download = await at('');
      const downloaded = await textOf(download);
      check("blobs: a read of a blob the store rate-limits is 503, with Retry-After, as an upload's is", () => {
        assert.equal(busy.status, 503);
        assert.equal(busy.headers.get('retry-after'), '1');
      });
      check('blobs: and so is view=entry of an entry that refers to it, which opens its blobs before it answers', () => {
        assert.equal(busyEntry.status, 503, typeof busyBody === 'string' ? busyBody.slice(0, 200) : busyBody.broken);
        assert.equal(busyEntry.headers.get('retry-after'), '1');
        assert.equal(JSON.parse(busyBody).error, 'storage is busy');
      });
      check('blobs: view=entry with blobs=refs reads no blob, and answers', () => assert.equal(stored.status, 200));
      check('blobs: the download, whose 200 went out before its blobs are read, is broken off', () => {
        assert.equal(download.status, 200);
        assert.ok(downloaded.broken, String(downloaded).slice(-120));
      });
    });
    await whileFailing(blobKey(PROJECT, digest), fakeBlob.unavailable, async () => {
      const download = await at('');
      const entryRead = await at('&view=entry&n=1');
      const [downloaded, entryText] = [await textOf(download), await textOf(entryRead)];
      check('blobs: a blob that cannot be read breaks off the download, after its 200, and makes view=entry a 502', () => {
        assert.equal(download.status, 200);
        assert.ok(downloaded.broken, String(downloaded).slice(-120));
        assert.equal(entryRead.status, 502, typeof entryText === 'string' ? entryText.slice(0, 200) : entryText.broken);
        assert.equal(JSON.parse(entryText).error, 'read failed');
      });
    });

    // A chunk of entries each with a blob of its own, which the storage
    // takes a moment to answer for: the download opens the next few while
    // it writes one, never more than BLOBS_AHEAD, rather than one by one.
    {
      const MANY_ID = '20261028T000001Z-blob-read-ahead';
      const bodies = Array.from({ length: 12 }, (_, i) => Buffer.from(`{"body":${i}}`));
      for (const bytes of bodies) await blobStore.writeBlob(PROJECT, `sha256:${createHash('sha256').update(bytes).digest('hex')}`, bytes, { compress: true });
      const many = bodies.map((bytes, i) => ({
        ...entry(1, i),
        response: { status: 200, content: { size: bytes.length, mimeType: 'application/json', _blob: { digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, bytes: bytes.length } } },
      }));
      await blobStore.startCapture({ id: MANY_ID, project: PROJECT, label: 'read ahead', startedAt: '2026-10-28T00:00:00.000Z' });
      await blobStore.writeChunk(PROJECT, MANY_ID, 1, [entry(1, 99), ...many], [], { compress: true });
      fakeBlob.blobGets.delay = 5;
      fakeBlob.blobGets.most = 0;
      const ahead = JSON.parse(await (await respond('', MANY_ID)).text());
      const most = fakeBlob.blobGets.most;
      fakeBlob.blobGets.delay = 0;
      check(`blobs: the download opens up to ${BLOBS_AHEAD} blobs ahead of the one it writes, not one after another`, () => {
        assert.equal(most, BLOBS_AHEAD);
        assert.deepEqual(ahead.log.entries.map((e) => e.response.content.text), ['{}', ...bodies.map(String)]);
      });
    }

    // A search reads at most MAX_BLOB_SEARCH_BYTES of blobs, by what their
    // references say, and no blob further than its reference says.
    {
      const BIG_ID = '20261028T000002Z-blob-search-bytes';
      const SIZE = 2_000_000;
      const count = MAX_BLOB_SEARCH_BYTES / SIZE + 1;
      const big = Array.from({ length: count }, (_, i) => Buffer.from(`${'x'.repeat(SIZE - 11)}needle ${String(i).padStart(4, '0')}`));
      const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      for (const bytes of big) await blobStore.writeBlob(PROJECT, digestOf(bytes), bytes);
      const longer = Buffer.from(`${'x'.repeat(1000)} needle`);
      await blobStore.writeBlob(PROJECT, digestOf(longer), longer);
      const refersTo = (bytes, i, says = bytes.length) => ({ ...entry(1, i), response: { status: 200, content: { size: bytes.length, mimeType: 'text/plain', _blob: { digest: digestOf(bytes), bytes: says } } } });
      await blobStore.startCapture({ id: BIG_ID, project: PROJECT, label: 'search bytes', startedAt: '2026-10-28T00:00:00.000Z' });
      // The first says its blob holds no bytes, which takes none of the budget.
      await blobStore.writeChunk(PROJECT, BIG_ID, 1, [refersTo(longer, 0, 0), ...big.map((bytes, i) => refersTo(bytes, i + 1))], []);
      const from = fakeBlob.calls.length;
      const searched = JSON.parse(await (await respond('&view=search&q=needle&blobs=on&limit=500', BIG_ID)).text());
      const gets = fakeBlob.calls.slice(from).filter((c) => c.fn === 'get' && c.key.startsWith('blobs/')).length;
      check(`blobs: a search reads blobs of ${MAX_BLOB_SEARCH_BYTES.toLocaleString('en-US')} bytes at most, by their references, and skips the rest`, () => {
        assert.equal(big[0].length, SIZE);
        assert.deepEqual([searched.hits, searched.blobsSearched, searched.blobsSkipped], [count - 1, count - 1, 2]);
        assert.deepEqual(searched.entries.map((row) => row.n), Array.from({ length: count - 1 }, (_, i) => i + 1));
        assert.equal(gets, count);
      });
      check('blobs: and skips a blob that holds more than its reference says', () => assert.equal(searched.entries.some((row) => row.n === 0), false));
    }

    process.env.NETCAPTURE_FEATURES = 'policy,events';
    const off = await at(`&view=blob&digest=${digest}`);
    const offHar = JSON.parse(await off.text());
    check('blobs: unlisted, view=blob is a view the server does not know, and the download gives the reference as stored', () => {
      assert.match(off.headers.get('content-disposition') ?? '', /\.har"/);
      assert.deepEqual(offHar.log.entries[1], referring);
    });
  } finally {
    if (before === undefined) delete process.env.NETCAPTURE_FEATURES;
    else process.env.NETCAPTURE_FEATURES = before;
  }
}

console.log('captures route');
console.log(results.join('\n'));
