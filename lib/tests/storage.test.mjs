// The application's two storage backends, given names a route should never
// pass them. Routes refuse an invalid name with 400 before it reaches storage
// (safeName), so these are the second line of defence, where a name becomes a
// path or a key: whatever it is called with, a backend must not touch anything
// outside the capture it was asked for.
//
// It also checks their chunk listing, the events they keep for a seq (the
// events feature), one seq's events read by its seq alone, as the snapshot
// viewer reads them, what they do with a chunk, pages or events object that
// cannot be read: throw, where one that is not stored reads as nothing; that
// they read an object gzipped at rest as they read it stored as it is; and
// the blobs they store for a project (the blobs feature), at their address
// and in their form at rest.
//
//   node lib/tests/storage.test.mjs
//
// The TypeScript in lib/ runs as it is: Node strips the types, which it does
// without a flag from 22.18, the version CONTRIBUTING.md asks for. The hooks
// below do what Next.js's bundler does for it, resolving a relative import
// written without its extension, and stand in for two packages: server-only,
// which throws outside a React server build, and @vercel/blob, replaced by
// fake-blob.mjs.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import nodeModule, { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { basename, dirname, join, relative, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

// Checked here rather than left to fail: registerHooks() is in Node from
// 22.15, and a named import of it stops an older Node with a SyntaxError
// about that import; from 22.15 to 22.17 the .ts files fail to load instead.
// Either way npm test stopped here without saying which Node it needs.
if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `storage: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
  );
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    if (specifier === '@vercel/blob') return { url: new URL('./fake-blob.mjs', import.meta.url).href, shortCircuit: true };
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    // lib/ is ES modules, which package.json does not declare, since Next.js
    // does not need it to. Said here, Node does not guess and warn.
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { blobKey, safeName, StorageBusy } = await import('../storage/shared.ts');
const { createFsStore } = await import('../storage/fs.ts');
const { blobStore } = await import('../storage/blob.ts');
const fakeBlob = await import('./fake-blob.mjs');
const { makeUnreadable } = await import('../../reference-server/tests/helpers.mjs');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the store, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the store before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const DOTS = ['.', '..', '...'];
const PROJECT = 'acme-shop';
const OTHER = 'blog';
const ID = '20261015T000000Z-storage';
const entries = (tag) => [{ request: { method: 'GET', url: `https://example.com/${tag}` } }];
const pages = [{ id: 'page_1', title: 'https://example.com/' }];
/** Events as a recorder sends them; the second carries a detail and a field no version defines. */
const events = (tag) => [
  { id: `q7m2xa.${tag}.1`, kind: 'click', t: 1789208121004.3, tab: 3 },
  { id: `q7m2xa.${tag}.2`, kind: 'acme.note', t: 1789208121010, detail: { text: `caf\u00e9 ${tag}` }, acmeField: [1, null] },
];

/**
 * Keys a caller could pass back to readChunk that lie inside captures/ but
 * name acme-shop's first chunk through a "." or ".." segment.
 */
const aliasesOf = (id) => [
  `captures/${OTHER}/../${PROJECT}/${id}/chunks/000001.json`,
  `captures/./${PROJECT}/${id}/chunks/000001.json`,
  `captures/${PROJECT}/${id}/pages/../chunks/000001.json`,
];

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** A blob as a client uploads one as text, and its digest. */
const TEXT_BLOB = Buffer.from('{"note":"caf\u00e9","items":[1,2,3]}');
/** One as binary data, which is not UTF-8. */
const BINARY_BLOB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
/** One that is itself a gzip file. */
const GZIP_BLOB = gzipSync(Buffer.from('a gzip file'));

/**
 * Where a store keeps one set of the digests a seq's chunk references:
 * refs/<seq>/<hex>.json in the capture, <hex> the SHA-256 of the object's
 * bytes, the digests sorted and each once, as JSON.
 */
const refsKeyOf = (project, id, seq, digests) =>
  `captures/${project}/${id}/refs/${String(seq).padStart(6, '0')}/${createHash('sha256').update(JSON.stringify([...new Set(digests)].sort())).digest('hex')}.json`;

/** Runs `fn` and settles to { value } or { error }, so that a check can look at either. */
const settle = (fn) => Promise.resolve().then(fn).then((value) => ({ value }), (error) => ({ error }));

/**
 * Every call a store offers that takes a project, with `project` and `id` in
 * the places a name goes. Each one is a path or a key in the making.
 */
function callsWith(store, project, id) {
  return [
    ['startCapture', () => store.startCapture({ id, project, label: '', startedAt: '2026-10-15T00:00:00.000Z' })],
    ['writeChunk', () => store.writeChunk(project, id, 1, entries('dots'), pages)],
    ['writeEvents', () => store.writeEvents(project, id, 1, events('dots'))],
    ['writeEvents (none)', () => store.writeEvents(project, id, 1, [])],
    ['writeRefs', () => store.writeRefs(project, id, 1, [sha(TEXT_BLOB)])],
    ['finishCapture', () => store.finishCapture(project, id, { entries: 1, chunks: 1 })],
    ['readMeta', () => store.readMeta(project, id)],
    ['readPages', () => store.readPages(project, id)],
    ['chunkKeys', () => store.chunkKeys(project, id)],
    ['eventKeys', () => store.eventKeys(project, id)],
    ['listChunks', () => store.listChunks(project, id)],
    ['readStoredChunk', () => store.readStoredChunk(project, id, 1)],
    ['readSeqEvents', () => store.readSeqEvents(project, id, 1)],
    ['deleteCapture', () => store.deleteCapture(project, id)],
  ];
}

/**
 * What view=chunks and view=chunk read: a capture's chunks with the stored
 * sizes of their entries and pages, in seq order, from one listing, and one
 * chunk's entries and pages as the stored text, by its seq. Seq 10 is written
 * before seq 2, so that an order taken from anything but the seq shows.
 * `storedSize(id, seq, dir)` is the size of an object as stored, `dir` being
 * chunks or pages.
 */
async function chunkViewChecks(label, store, storedSize) {
  const id = '20261015T000000Z-chunk-views';
  const seq1 = entries('chunk-1');
  const seq10 = [...entries('chunk-10a'), ...entries('chunk-10b')];
  await store.startCapture({ id, project: PROJECT, label: '', startedAt: '2026-10-15T00:00:00.000Z' });
  await store.writeChunk(PROJECT, id, 1, seq1, pages);
  await store.writeChunk(PROJECT, id, 10, seq10, []);
  await store.writeChunk(PROJECT, id, 2, [], []);
  const listed = await store.listChunks(PROJECT, id);
  const one = await store.readStoredChunk(PROJECT, id, 1);
  const ten = await store.readStoredChunk(PROJECT, id, 10);
  const missing = await store.readStoredChunk(PROJECT, id, 3);
  const elsewhere = [await store.listChunks(OTHER, id), await store.readStoredChunk(OTHER, id, 1)];
  const none = [await store.listChunks(PROJECT, 'never-stored'), await store.readStoredChunk(PROJECT, 'never-stored', 1)];
  const sizes = await Promise.all([1, 2, 10].map((seq) => storedSize(id, seq, 'chunks')));
  const pagesSize = await storedSize(id, 1, 'pages');
  // Seq 1 again, with the same entries and a page more, as a chunk is resent
  // when its acknowledgement was lost.
  await store.writeChunk(PROJECT, id, 1, seq1, [...pages, { id: 'page_2', title: 'https://example.com/next' }]);
  const resent = (await store.listChunks(PROJECT, id))[0];
  const resentPagesSize = await storedSize(id, 1, 'pages');
  await store.deleteCapture(PROJECT, id);

  check(`${label}: listChunks gives each seq once, in seq order, with the stored sizes of its entries and pages`, () =>
    assert.deepEqual(listed, [
      { seq: 1, bytes: sizes[0], pages: pagesSize, events: 0 },
      { seq: 2, bytes: sizes[1], pages: 0, events: 0 },
      { seq: 10, bytes: sizes[2], pages: 0, events: 0 },
    ]));
  check(`${label}: a seq resent with the same entries and more pages lists its new pages size`, () => {
    assert.ok(resentPagesSize > pagesSize, `${resentPagesSize} after ${pagesSize}`);
    assert.deepEqual(resent, { seq: 1, bytes: sizes[0], pages: resentPagesSize, events: 0 });
  });
  check(`${label}: readStoredChunk gives the entries and pages as stored`, () => {
    assert.equal(one.entries, JSON.stringify(seq1));
    assert.equal(one.pages, JSON.stringify(pages));
    assert.equal(ten.entries, JSON.stringify(seq10));
    assert.equal(ten.pages, null, 'a chunk without pages has none');
    assert.equal(one.events, null, 'a chunk without events has none');
  });
  check(`${label}: a seq, a capture or a project with no chunk reads as nothing`, () => {
    assert.equal(missing, null);
    assert.deepEqual(elsewhere, [[], null]);
    assert.deepEqual(none, [[], null]);
  });
}

/**
 * What the events feature stores: the events of a seq, kept apart from its
 * entries and replaced as a whole when the seq is sent again, or removed when
 * it is sent with none. eventKeys lists the seqs that have events, in seq
 * order, from one listing; listChunks and readStoredChunk give their size
 * and text with the chunk's. Seq 10 is written before seq 2, so that an
 * order taken from anything but the seq shows. `storedSize(id, seq, dir)` is
 * the size of an object as stored.
 */
async function eventChecks(label, store, storedSize) {
  const id = '20261015T000000Z-events';
  await store.startCapture({ id, project: PROJECT, label: '', startedAt: '2026-10-15T00:00:00.000Z' });
  for (const seq of [1, 10, 2, 3]) await store.writeChunk(PROJECT, id, seq, seq === 2 ? [] : entries(`events-${seq}`), []);
  await store.writeEvents(PROJECT, id, 1, events('one'));
  await store.writeEvents(PROJECT, id, 10, events('ten'));
  // A seq with none, which stores nothing.
  await store.writeEvents(PROJECT, id, 3, []);
  // A seq with events and no entries.
  await store.writeEvents(PROJECT, id, 2, events('two').slice(0, 1));
  const keys = await store.eventKeys(PROJECT, id);
  const read = await Promise.all(keys.map(({ key }) => store.readEvents(key)));
  const text = await store.readEventsText(keys.at(-1).key);
  const listed = await store.listChunks(PROJECT, id);
  const sizes = await Promise.all([1, 2, 10].map((seq) => storedSize(id, seq, 'events')));
  const one = await store.readStoredChunk(PROJECT, id, 1);
  const three = await store.readStoredChunk(PROJECT, id, 3);
  const elsewhere = await store.eventKeys(OTHER, id);
  const none = await store.eventKeys(PROJECT, 'never-stored');
  const bySeq = await Promise.all([1, 2, 3, 10, 11, 0, -1, 1.5].map((seq) => store.readSeqEvents(PROJECT, id, seq)));
  const bySeqElsewhere = [await store.readSeqEvents(OTHER, id, 1), await store.readSeqEvents(PROJECT, 'never-stored', 1)];

  check(`${label}: eventKeys lists each seq with events once, in seq order`, () =>
    assert.deepEqual(keys.map(({ seq }) => seq), [1, 2, 10]));
  check(`${label}: readEvents and readEventsText give the events as stored, unrecognised fields and detail included`, () => {
    assert.deepEqual(read, [events('one'), events('two').slice(0, 1), events('ten')]);
    assert.equal(text, JSON.stringify(events('ten')));
  });
  check(`${label}: listChunks gives the stored size of each seq's events, 0 for one without`, () =>
    assert.deepEqual(listed.map((c) => [c.seq, c.events]), [[1, sizes[0]], [2, sizes[1]], [3, 0], [10, sizes[2]]]));
  check(`${label}: readStoredChunk gives the events as stored, null for a seq without`, () => {
    assert.equal(one.events, JSON.stringify(events('one')));
    assert.equal(three.events, null);
  });
  check(`${label}: events do not resolve in another project, or in a capture that is not stored`, () => {
    assert.deepEqual(elsewhere, []);
    assert.deepEqual(none, []);
  });
  check(`${label}: readSeqEvents gives one seq's events as stored, null for a seq without, one that is no seq, another project's and a capture not stored`, () => {
    assert.deepEqual(bySeq, [events('one'), events('two').slice(0, 1), null, events('ten'), null, null, null, null]);
    assert.deepEqual(bySeqElsewhere, [null, null]);
  });

  // Sent again: with other events, which replace the seq's, and with none,
  // which removes them.
  await store.writeEvents(PROJECT, id, 1, events('again').slice(1));
  await store.writeEvents(PROJECT, id, 10, []);
  const replaced = await store.eventKeys(PROJECT, id);
  const again = await store.readEvents(replaced[0].key);
  const relisted = await store.listChunks(PROJECT, id);
  const ten = await store.readStoredChunk(PROJECT, id, 10);
  const oldTen = keys.at(-1).key;
  const goneTen = [await store.readEvents(oldTen), await store.readEventsText(oldTen), await store.readSeqEvents(PROJECT, id, 10)];
  check(`${label}: a seq written again replaces its events, and one written with none has none`, () => {
    assert.deepEqual(replaced.map(({ seq }) => seq), [1, 2]);
    assert.deepEqual(again, events('again').slice(1));
    assert.equal(relisted.find((c) => c.seq === 10)?.events, 0);
    assert.equal(ten.events, null);
    assert.deepEqual(goneTen, [[], null, null]);
  });

  const removed = await store.deleteCapture(PROJECT, id);
  const after = [await store.eventKeys(PROJECT, id), await store.readEvents(replaced[0].key), await store.readEventsText(replaced[0].key)];
  check(`${label}: deleting the capture removes its events, and counts them`, () => {
    // The meta record, four chunks and two events objects.
    assert.equal(removed, 7);
    assert.deepEqual(after, [[], [], null]);
  });
}

/**
 * A chunk or pages object that cannot be read makes the read throw, and so
 * does one that holds something other than a JSON array, while one no longer
 * stored reads as nothing. The streamed views depend on telling these apart:
 * a chunk taken for empty when it could not be read ends a response that only
 * looks complete, with every later entry renumbered. `spoil(key)` makes the
 * object at a key unreadable and resolves to a function that undoes it;
 * `overwrite(key, text)` replaces what is stored.
 */
async function readFailureChecks(label, store, spoil, overwrite) {
  const id = '20261015T000000Z-read-failure';
  const chunkKey = (seq) => `captures/${PROJECT}/${id}/chunks/00000${seq}.json`;
  await store.startCapture({ id, project: PROJECT, label: '', startedAt: '2026-10-15T00:00:00.000Z' });
  for (const seq of [1, 2, 3]) await store.writeChunk(PROJECT, id, seq, entries(`read-${seq}`), pages);
  const keys = await store.chunkKeys(PROJECT, id);

  let restore = await spoil(chunkKey(2));
  const chunk = await settle(() => store.readChunk(keys[1]));
  const text = await settle(() => store.readChunkText(keys[1]));
  const around = [await store.readChunk(keys[0]), await store.readChunkText(keys[2])];
  await restore();
  restore = await spoil(`captures/${PROJECT}/${id}/pages/000002.json`);
  const pagesRead = await settle(() => store.readPages(PROJECT, id));
  await restore();
  await overwrite(chunkKey(3), '{"entries":[]}');
  const notArray = await settle(() => store.readChunk(keys[2]));
  await store.writeEvents(PROJECT, id, 1, events('read'));
  const [eventsKey] = await store.eventKeys(PROJECT, id);
  restore = await spoil(eventsKey.key);
  const eventsRead = await settle(() => store.readEvents(eventsKey.key));
  const eventsText = await settle(() => store.readEventsText(eventsKey.key));
  const seqEvents = await settle(() => store.readSeqEvents(PROJECT, id, 1));
  await restore();
  await overwrite(eventsKey.key, '{"events":[]}');
  const eventsNotArray = await settle(() => store.readEvents(eventsKey.key));
  const seqNotArray = await settle(() => store.readSeqEvents(PROJECT, id, 1));
  // Listed, then removed, as when the capture is deleted while it is read.
  await store.deleteCapture(PROJECT, id);
  const gone = [
    await store.readChunk(keys[0]),
    await store.readChunkText(keys[0]),
    await store.readPages(PROJECT, id),
    await store.readEvents(eventsKey.key),
    await store.readEventsText(eventsKey.key),
  ];

  check(`${label}: a chunk that cannot be read throws, from readChunk and readChunkText`, () => {
    assert.ok(chunk.error, `readChunk gave ${JSON.stringify(chunk.value)}`);
    assert.ok(text.error, `readChunkText gave ${JSON.stringify(text.value)}`);
  });
  check(`${label}: the chunks around it read as stored`, () =>
    assert.deepEqual(around, [entries('read-1'), JSON.stringify(entries('read-3'))]));
  check(`${label}: a pages object that cannot be read throws, from readPages`, () =>
    assert.ok(pagesRead.error, `readPages gave ${JSON.stringify(pagesRead.value)}`));
  check(`${label}: a chunk that holds something other than an array throws`, () =>
    assert.ok(notArray.error, `readChunk gave ${JSON.stringify(notArray.value)}`));
  check(`${label}: an events object that cannot be read throws, from readEvents, readEventsText and readSeqEvents`, () => {
    assert.ok(eventsRead.error, `readEvents gave ${JSON.stringify(eventsRead.value)}`);
    assert.ok(eventsText.error, `readEventsText gave ${JSON.stringify(eventsText.value)}`);
    assert.ok(seqEvents.error, `readSeqEvents gave ${JSON.stringify(seqEvents.value)}`);
  });
  check(`${label}: and so does one that holds something other than an array`, () => {
    assert.ok(eventsNotArray.error, `readEvents gave ${JSON.stringify(eventsNotArray.value)}`);
    assert.ok(seqNotArray.error, `readSeqEvents gave ${JSON.stringify(seqNotArray.value)}`);
  });
  check(`${label}: a chunk, pages or events object no longer stored reads as nothing`, () =>
    assert.deepEqual(gone, [[], null, [], [], null]));
}

/**
 * An object gzipped at rest reads as the same object stored as it is: a
 * stored object whose bytes begin with gzip's magic number is the gzip of
 * its text, and any other is the text, so that a store holds both forms.
 * `compress(key)` rewrites the object at a key as the gzip of what it holds,
 * and `stored(key)` is what it holds, as bytes. A chunk's entries and a
 * seq's events written with `compress` are stored gzipped.
 */
async function atRestChecks(label, store, compress, stored) {
  const id = '20261028T000000Z-at-rest';
  const key = (dir, seq) => `captures/${PROJECT}/${id}/${dir}/${String(seq).padStart(6, '0')}.json`;
  await store.startCapture({ id, project: PROJECT, label: 'caf\u00e9', startedAt: '2026-10-28T00:00:00.000Z' });
  for (const seq of [1, 2]) {
    await store.writeChunk(PROJECT, id, seq, entries(`at-rest-${seq}`), seq === 1 ? pages : [{ id: 'page_2', title: 'https://example.com/caf\u00e9' }]);
    await store.writeEvents(PROJECT, id, seq, events(`at-rest-${seq}`));
  }
  const reads = async () => {
    const chunkKeys = await store.chunkKeys(PROJECT, id);
    const eventKeys = await store.eventKeys(PROJECT, id);
    return {
      meta: await store.readMeta(PROJECT, id),
      listed: (await store.listCaptures(PROJECT, 200)).find((c) => c.id === id)?.label,
      pages: await store.readPages(PROJECT, id),
      chunks: await Promise.all(chunkKeys.map((k) => store.readChunk(k))),
      chunkTexts: await Promise.all(chunkKeys.map((k) => store.readChunkText(k))),
      events: await Promise.all(eventKeys.map(({ key: k }) => store.readEvents(k))),
      eventTexts: await Promise.all(eventKeys.map(({ key: k }) => store.readEventsText(k))),
      stored: await Promise.all([1, 2].map((seq) => store.readStoredChunk(PROJECT, id, seq))),
      bySeq: await Promise.all([1, 2].map((seq) => store.readSeqEvents(PROJECT, id, seq))),
    };
  };
  const plain = await reads();
  for (const at of [key('chunks', 1), key('pages', 1), key('events', 2), `captures/${PROJECT}/${id}/meta.json`]) await compress(at);
  const mixed = await reads();
  for (const at of [key('chunks', 2), key('pages', 2), key('events', 1)]) await compress(at);
  const all = await reads();
  await store.deleteCapture(PROJECT, id);

  check(`${label}: the capture reads back as it was written`, () => {
    assert.equal(plain.meta?.label, 'caf\u00e9');
    assert.deepEqual(plain.chunks, [entries('at-rest-1'), entries('at-rest-2')]);
    assert.deepEqual(plain.events, [events('at-rest-1'), events('at-rest-2')]);
    assert.deepEqual(plain.bySeq, plain.events);
  });
  check(`${label}: with some of its objects gzipped at rest, every read gives what it gave before`, () => assert.deepEqual(mixed, plain));
  check(`${label}: and with all of them`, () => assert.deepEqual(all, plain));

  // Written gzipped: the entries and the events, and not the pages.
  const big = Array.from({ length: 50 }, (_, i) => entries(`at-rest-${i}`)[0]);
  await store.startCapture({ id, project: PROJECT, label: '', startedAt: '2026-10-28T00:00:00.000Z' });
  await store.writeChunk(PROJECT, id, 1, big, pages, { compress: true });
  await store.writeEvents(PROJECT, id, 1, events('compressed'), { compress: true });
  await store.writeChunk(PROJECT, id, 2, entries('plain'), pages, { compress: false });
  const forms = await Promise.all([key('chunks', 1), key('events', 1), key('pages', 1), key('chunks', 2)].map(stored));
  const listed = await store.listChunks(PROJECT, id);
  const back = {
    chunk: await store.readChunk(key('chunks', 1)),
    text: (await store.readStoredChunk(PROJECT, id, 1))?.entries,
    events: await store.readEvents(key('events', 1)),
  };
  await store.deleteCapture(PROJECT, id);
  check(`${label}: written with compress, entries and events are stored gzipped, and their pages as they are`, () => {
    assert.deepEqual(forms.map((bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b), [true, true, false, false]);
    assert.deepEqual(JSON.parse(gunzipSync(forms[0])), big);
  });
  check(`${label}: they read back as they were written, and list at their stored size`, () => {
    assert.deepEqual(back, { chunk: big, text: JSON.stringify(big), events: events('compressed') });
    assert.equal(listed[0].bytes, forms[0].length);
    assert.ok(listed[0].bytes < Buffer.byteLength(JSON.stringify(big)) / 2, `${listed[0].bytes} bytes`);
  });
}

/** All a stream gives, as one Buffer, or null for none. */
async function drained(stream) {
  if (!stream) return null;
  const pieces = [];
  for await (const piece of stream) pieces.push(Buffer.from(piece));
  return Buffer.concat(pieces);
}

/**
 * The blobs of a project: stored at blobs/<project>/sha256/<hh>/<hex>, a
 * text blob gzipped when asked, a binary one as its bytes, and one that is
 * itself a gzip file gzipped again, so that a read, which unpacks stored
 * bytes that begin as gzip does, gives it back; and missing from every other
 * project. `stored(key)` is what the store holds at a key, as bytes, or null;
 * `put(key, bytes)` stores bytes there, as a crash might have left them,
 * which only a filesystem can (`crashes`): an object store's put is whole.
 */
async function blobChecks(label, store, stored, put, { crashes = false } = {}) {
  const [text, binary, gzipFile] = [TEXT_BLOB, BINARY_BLOB, GZIP_BLOB].map(sha);
  const before = await store.missingBlobs(PROJECT, [text, binary, gzipFile]);
  await store.writeBlob(PROJECT, text, TEXT_BLOB, { compress: true });
  await store.writeBlob(PROJECT, binary, BINARY_BLOB);
  await store.writeBlob(PROJECT, gzipFile, GZIP_BLOB, { compress: false });
  const after = await store.missingBlobs(PROJECT, [gzipFile, sha(Buffer.from('never')), text, binary]);
  const elsewhere = await store.missingBlobs(OTHER, [text, binary, gzipFile]);
  const atRest = await Promise.all([text, binary, gzipFile].map((digest) => stored(blobKey(PROJECT, digest))));
  // Again, with the same bytes: an upload sent twice.
  await store.writeBlob(PROJECT, binary, BINARY_BLOB);
  const again = await stored(blobKey(PROJECT, binary));

  check(`${label}: a blob's key is blobs/<project>/sha256/<hh>/<hex>`, () =>
    assert.equal(blobKey(PROJECT, text), `blobs/${PROJECT}/sha256/${text.slice(7, 9)}/${text.slice(7)}`));
  check(`${label}: missingBlobs gives the digests a project has no blob for, in the order asked`, () => {
    assert.deepEqual(before, [text, binary, gzipFile]);
    assert.deepEqual(after, [sha(Buffer.from('never'))]);
  });
  check(`${label}: a blob of one project is missing in another`, () => assert.deepEqual(elsewhere, [text, binary, gzipFile]));
  check(`${label}: a blob is stored gzipped when asked, as its bytes otherwise, and gzipped when it is itself a gzip file`, () => {
    assert.deepEqual(gunzipSync(atRest[0]), TEXT_BLOB);
    assert.deepEqual(atRest[1], BINARY_BLOB);
    assert.deepEqual(gunzipSync(atRest[2]), GZIP_BLOB);
  });
  check(`${label}: a blob stored again is stored as it was`, () => assert.deepEqual(again, BINARY_BLOB));

  // Read back: what was uploaded, whatever form it is stored in.
  const empty = sha(Buffer.alloc(0));
  await store.writeBlob(PROJECT, empty, Buffer.alloc(0), { compress: false });
  const crashed = sha(Buffer.from('left with no bytes'));
  if (crashes) await put(blobKey(PROJECT, crashed), Buffer.alloc(0));
  const readBack = await Promise.all([text, binary, gzipFile, empty].map(async (digest) => drained(await store.readBlob(PROJECT, digest))));
  const unread = await Promise.all([
    store.readBlob(PROJECT, sha(Buffer.from('never'))),
    store.readBlob(OTHER, text),
    store.readBlob(PROJECT, crashed),
  ]);
  const crashedMissing = crashes ? await store.missingBlobs(PROJECT, [crashed]) : [crashed];
  // Destroyed before it is read, as when a client goes away: nothing is left open, and it can be read again.
  const dropped = await store.readBlob(PROJECT, binary);
  dropped.destroy();
  await new Promise((resolve) => dropped.once('close', resolve));
  const afterDropped = await drained(await store.readBlob(PROJECT, binary));
  check(`${label}: readBlob gives back the bytes uploaded: a text stored gzipped, a binary one, a gzip file, and none`, () => {
    assert.deepEqual(readBack, [TEXT_BLOB, BINARY_BLOB, GZIP_BLOB, Buffer.alloc(0)]);
    assert.deepEqual(afterDropped, BINARY_BLOB);
  });
  check(`${label}: and null for a blob the project lacks, one of another project${crashes ? ', and an address of no bytes where a blob has some, as missingBlobs reads it' : ''}`, () => {
    assert.deepEqual(unread, [null, null, null]);
    assert.deepEqual(crashedMissing, [crashed]);
  });

  const refused = [];
  for (const digest of ['sha256:abc', text.toUpperCase(), `sha256:../../${text.slice(13)}`, text.slice(7)]) {
    for (const [fn, run] of [
      ['missingBlobs', () => store.missingBlobs(PROJECT, [digest])],
      ['writeBlob', () => store.writeBlob(PROJECT, digest, TEXT_BLOB)],
      ['readBlob', () => store.readBlob(PROJECT, digest)],
    ]) {
      const result = await settle(run);
      if (!result.error) refused.push(`${fn}(${JSON.stringify(digest)}) gave ${JSON.stringify(result.value)}`);
    }
  }
  check(`${label}: a digest that is not one is refused before it becomes a key`, () => assert.deepEqual(refused, []));
}

/**
 * The refs of a seq: the digests a chunk sent as that seq references, kept as
 * refs/<seq>/<hex>.json in the capture, <hex> the SHA-256 of the object's
 * bytes, one object for each set of digests the seq is sent with. Nothing
 * replaces one: the same set again is the same object, with the same bytes,
 * another set is an object beside it, and none stores nothing. They go with
 * the capture, and are no row of listChunks. `stored(key)` is what the store
 * holds at a key, as text, or null; `keysUnder(prefix)` the keys it holds
 * under a prefix, sorted.
 */
async function refsChecks(label, store, stored, keysUnder) {
  const id = '20261028T000000Z-refs';
  const [a, b, c] = ['a', 'b', 'c'].map((x) => sha(Buffer.from(x)));
  const ofSeq = (seq) => `captures/${PROJECT}/${id}/refs/${String(seq).padStart(6, '0')}/`;
  await store.startCapture({ id, project: PROJECT, label: '', startedAt: '2026-10-28T00:00:00.000Z' });
  await store.writeRefs(PROJECT, id, 4, [b, a, b]);
  await store.writeChunk(PROJECT, id, 4, entries('refs'), []);
  const first = await keysUnder(ofSeq(4));
  const firstText = first.length === 1 ? await stored(first[0]) : null;
  await store.writeRefs(PROJECT, id, 4, [a, b]);
  const again = await keysUnder(ofSeq(4));
  const againText = first.length === 1 ? await stored(first[0]) : null;
  await store.writeRefs(PROJECT, id, 4, [c]);
  const other = await keysUnder(ofSeq(4));
  const otherText = await stored(refsKeyOf(PROJECT, id, 4, [c]));
  await store.writeRefs(PROJECT, id, 4, []);
  await store.writeRefs(PROJECT, id, 6, []);
  const none = [await keysUnder(ofSeq(4)), await keysUnder(ofSeq(6))];
  const listed = await store.listChunks(PROJECT, id);
  await store.writeRefs(PROJECT, id, 5, [a]);
  const elsewhere = await keysUnder(`captures/${OTHER}/${id}/`);
  const deleted = await store.deleteCapture(PROJECT, id);
  const gone = await keysUnder(`captures/${PROJECT}/${id}/`);

  check(`${label}: a seq's refs are stored as refs/<seq>/<the SHA-256 of their bytes>.json in the capture, the digests sorted, each once, as JSON`, () => {
    assert.deepEqual(first, [refsKeyOf(PROJECT, id, 4, [a, b])]);
    assert.equal(firstText, JSON.stringify([a, b].sort()));
    assert.equal(first[0].split('/').at(-1), `${createHash('sha256').update(firstText).digest('hex')}.json`);
  });
  check(`${label}: the same digests again are the same object, with the same bytes, and others an object beside it`, () => {
    assert.deepEqual(again, first);
    assert.equal(againText, firstText);
    assert.deepEqual(other, [...first, refsKeyOf(PROJECT, id, 4, [c])].sort());
    assert.equal(otherText, JSON.stringify([c]));
  });
  check(`${label}: no digests store nothing, and remove nothing`, () => assert.deepEqual(none, [other, []]));
  check(`${label}: they are no row of listChunks`, () => assert.deepEqual(listed.map((c) => c.seq), [4]));
  check(`${label}: they are the capture's alone, and go with it`, () => {
    assert.deepEqual(elsewhere, []);
    // The meta, the chunk, seq 4's two refs objects and seq 5's one.
    assert.equal(deleted, 5);
    assert.deepEqual(gone, []);
  });
}

/** The calls of the blobs feature, which take a project and no capture, with `project` as theirs. */
function blobCallsWith(store, project) {
  const digest = sha(TEXT_BLOB);
  return [
    ['missingBlobs', () => store.missingBlobs(project, [digest])],
    ['writeBlob', () => store.writeBlob(project, digest, TEXT_BLOB, { compress: true })],
    ['readBlob', () => store.readBlob(project, digest)],
  ];
}

/** The calls, each with a name made only of dots as the project, then as the id. */
function* dotCalls(store) {
  for (const name of DOTS) {
    for (const [fn, run] of blobCallsWith(store, name)) yield [`${fn}(${JSON.stringify(name)})`, run];
    // As the project, with the id of a stored capture, and with the name of
    // another project (".", then "acme-shop", is that project's directory).
    for (const id of [ID, OTHER, 'captures']) {
      for (const [fn, run] of callsWith(store, name, id)) yield [`${fn}(${JSON.stringify(name)}, ${JSON.stringify(id)})`, run];
    }
    yield [`listCaptures(${JSON.stringify(name)})`, () => store.listCaptures(name, 200)];
    // As the id.
    for (const [fn, run] of callsWith(store, PROJECT, name)) yield [`${fn}("${PROJECT}", ${JSON.stringify(name)})`, run];
  }
}

// --- names -------------------------------------------------------------------
check('safeName refuses a name made only of dots', () => {
  for (const name of DOTS) assert.equal(safeName(name), null, JSON.stringify(name));
  assert.equal(safeName(' .. '), null);
  assert.equal(safeName('..', 'default'), null, 'a dot-only name is invalid, not absent');
});
check('safeName keeps names that only contain dots among other characters', () => {
  for (const name of ['v1.2', '.hidden', 'a..b', '..a', 'b..', '20261015-164200-checkout']) {
    assert.equal(safeName(name), name);
  }
  assert.equal(safeName('', 'default'), 'default');
});

// --- filesystem --------------------------------------------------------------
{
  const dir = await mkdtemp(join(tmpdir(), 'netcapture-storage-'));
  try {
    const store = createFsStore(dir);
    for (const project of [PROJECT, OTHER]) {
      await store.startCapture({ id: ID, project, label: '', startedAt: '2026-10-15T00:00:00.000Z' });
      await store.writeChunk(project, ID, 1, entries(project), pages);
    }
    // In the data directory but outside captures/, where no key may lead.
    await writeFile(join(dir, 'outside.json'), JSON.stringify([{ secret: 'outside' }]));
    const tree = async () =>
      (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((item) => item.isFile())
        .map((item) => relative(dir, join(item.parentPath, item.name)))
        .sort();
    const seeded = await tree();

    const leaks = [];
    for (const [what, run] of dotCalls(store)) {
      const result = await settle(run);
      // Refused outright, or an empty answer: never a capture that was not
      // asked for, and never a change on disk.
      const value = result.value;
      const empty = value == null || value === 0 || (Array.isArray(value) && value.length === 0);
      if (!result.error && !empty) leaks.push(`${what} returned ${JSON.stringify(value).slice(0, 120)}`);
      const now = await tree();
      if (JSON.stringify(now) !== JSON.stringify(seeded)) {
        leaks.push(`${what} changed the data directory: ${JSON.stringify(now)}`);
        break;
      }
    }
    check('filesystem: a dot-only project or id reads, writes and deletes nothing', () => assert.deepEqual(leaks, []));

    const outsideKeys = ['outside.json', 'captures/../outside.json', 'captures/acme-shop/../../outside.json'];
    const outside = [];
    for (const key of outsideKeys) outside.push(await store.readChunk(key), await store.readChunkText(key));
    check('filesystem: a chunk key outside captures/ reads nothing', () =>
      assert.deepEqual(outside, outsideKeys.flatMap(() => [[], null])));

    // Inside captures/, but through a dot segment, so naming one capture and
    // reaching another project's.
    const aliasKeys = aliasesOf(ID);
    const aliased = [];
    for (const key of aliasKeys) aliased.push(await store.readChunk(key), await store.readChunkText(key));
    check('filesystem: a chunk key through a dot segment reads nothing, not another project\'s chunk', () =>
      assert.deepEqual(aliased, aliasKeys.flatMap(() => [[], null])));

    const kept = await Promise.all([PROJECT, OTHER].map((p) => store.readMeta(p, ID)));
    const listed = await store.listCaptures(null, 200);
    check('filesystem: both captures are intact', () => {
      assert.deepEqual(kept.map((m) => m?.project), [PROJECT, OTHER]);
      assert.equal(listed.length, 2);
    });

    // A capture 1.0.0 stored under the project "...", which it accepted, is on
    // disk a directory like any other. Every route refuses the name now, so
    // listed it would show as a project nothing can open, filter or delete.
    const legacy = join(dir, 'captures', '...', ID);
    await mkdir(join(legacy, 'chunks'), { recursive: true });
    await writeFile(join(legacy, 'meta.json'), JSON.stringify({ id: ID, project: '...', status: 'finished' }));
    await writeFile(join(legacy, 'chunks', '000001.json'), JSON.stringify(entries('legacy')));
    const legacyProjects = await store.listProjects();
    const legacyListed = await store.listCaptures(null, 200);
    await rm(join(dir, 'captures', '...'), { recursive: true });
    check('filesystem: a capture stored under a dot-only project is not listed', () => {
      assert.deepEqual(legacyProjects.map((p) => p.project).sort(), [PROJECT, OTHER].sort());
      assert.deepEqual(legacyListed.map((c) => `${c.project}/${c.id}`).sort(), [`${PROJECT}/${ID}`, `${OTHER}/${ID}`].sort());
    });

    await chunkViewChecks('filesystem', store, async (id, seq, kind) =>
      (await stat(join(dir, 'captures', PROJECT, id, kind, `${String(seq).padStart(6, '0')}.json`))).size);
    await eventChecks('filesystem', store, async (id, seq, kind) =>
      (await stat(join(dir, 'captures', PROJECT, id, kind, `${String(seq).padStart(6, '0')}.json`))).size);

    await blobChecks(
      'filesystem',
      store,
      (key) => readFile(join(dir, ...key.split('/'))).catch(() => null),
      async (key, bytes) => {
        await mkdir(join(dir, ...key.split('/').slice(0, -1)), { recursive: true });
        await writeFile(join(dir, ...key.split('/')), bytes);
      },
      { crashes: true },
    );
    await refsChecks(
      'filesystem',
      store,
      (key) => readFile(join(dir, ...key.split('/')), 'utf8').catch(() => null),
      async (prefix) =>
        (await readdir(join(dir, ...prefix.split('/')), { recursive: true, withFileTypes: true }).catch(() => []))
          .filter((item) => item.isFile())
          .map((item) => relative(dir, join(item.parentPath, item.name)).split(sep).join('/'))
          .sort(),
    );
    const blobFiles = (await tree()).filter((path) => path.startsWith('blobs'));
    check('filesystem: blobs are files under blobs/, beside captures/, and no temporary file is left', () =>
      assert.deepEqual(
        blobFiles.map((path) => path.split(/[\\/]/).slice(0, 3).join('/')),
        // The three of blobChecks, the empty one, and the one of no bytes it left.
        Array(5).fill(`blobs/${PROJECT}/sha256`),
      ));
    const listedWithBlobs = await store.listProjects();
    check('filesystem: a project is listed by its captures, not its blobs', () =>
      assert.deepEqual(listedWithBlobs.map((p) => p.project).sort(), [PROJECT, OTHER].sort()));

    await atRestChecks(
      'filesystem',
      store,
      async (key) => {
        const path = join(dir, ...key.split('/'));
        await writeFile(path, gzipSync(await readFile(path)));
      },
      (key) => readFile(join(dir, ...key.split('/'))),
    );

    await readFailureChecks(
      'filesystem',
      store,
      (key) => makeUnreadable(join(dir, ...key.split('/'))),
      (key, text) => writeFile(join(dir, ...key.split('/')), text),
    );

    // Names with dots in them are names like any other.
    await store.startCapture({ id: 'a..b', project: '.hidden', label: '', startedAt: '2026-10-15T00:00:00.000Z' });
    await store.writeChunk('.hidden', 'a..b', 1, entries('hidden'), []);
    const back = await store.chunkKeys('.hidden', 'a..b');
    const removed = await store.deleteCapture('.hidden', 'a..b');
    check('filesystem: a name with dots among other characters still works', () => {
      assert.deepEqual(back, ['captures/.hidden/a..b/chunks/000001.json']);
      assert.equal(removed, 2);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- filesystem: written to disk before they are renamed into place ----------
//
// A rename is atomic, but a filesystem may write it before the data (ext4
// with delayed allocation does, for a new name, and so does XFS), so that a
// crash shortly after leaves the name holding no bytes, or some. Dedupe would
// make such a blob permanent, and a refs file found empty would list nothing
// for a sweep to keep. Every file is flushed before it is renamed to its
// address, and its directory after.
{
  const dir = await mkdtemp(join(tmpdir(), 'netcapture-storage-sync-'));
  try {
    const store = createFsStore(dir);
    const probe = await open(join(dir, 'probe'), 'w');
    const FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    await rm(join(dir, 'probe'));
    const sync = FileHandle.sync;
    /** For each flush, whether `watched` was at its address when it was made. */
    const flushes = async (watched, write) => {
      const seen = [];
      FileHandle.sync = async function () {
        seen.push(await stat(watched).then(() => true, () => false));
        return sync.call(this);
      };
      try {
        await write();
      } finally {
        FileHandle.sync = sync;
      }
      return seen;
    };
    const digest = sha(TEXT_BLOB);
    const blob = await flushes(join(dir, ...blobKey(PROJECT, digest).split('/')), () => store.writeBlob(PROJECT, digest, TEXT_BLOB, { compress: true }));
    const chunk = await flushes(join(dir, 'captures', PROJECT, ID, 'chunks', '000001.json'), () => store.writeChunk(PROJECT, ID, 1, entries('sync'), []));
    const refs = await flushes(join(dir, ...refsKeyOf(PROJECT, ID, 1, [digest]).split('/')), () => store.writeRefs(PROJECT, ID, 1, [digest]));
    for (const [what, seen] of [['a blob', blob], ['a chunk', chunk], ['a refs file', refs]]) {
      check(`filesystem: ${what} is flushed to disk before it is at its address, and its directory after`, () =>
        assert.deepEqual(seen, [false, true], JSON.stringify(seen)));
    }

    // Four writes of one large blob at once, while its address is looked at
    // as fast as the filesystem answers: a blob written in place would be
    // seen there part written, as each write truncated it and wrote it again.
    const large = Buffer.alloc(4 * 1024 * 1024, 'netcapture ');
    const largeDigest = sha(large);
    const largeAt = join(dir, ...blobKey(PROJECT, largeDigest).split('/'));
    const sizes = new Set();
    let writing = true;
    const watching = (async () => {
      let looks = 0;
      while (writing || looks === 0) {
        const info = await stat(largeAt).catch(() => null);
        if (info) sizes.add(info.size);
        looks += 1;
      }
      return looks;
    })();
    await Promise.all(Array.from({ length: 4 }, () => store.writeBlob(PROJECT, largeDigest, large)));
    writing = false;
    const looks = await watching;
    const whole = await readFile(largeAt);
    check('filesystem: while a blob is written, its address holds all of it or nothing, never part', () => {
      assert.deepEqual([...sizes].filter((size) => size !== large.length), [], `sizes seen in ${looks} looks: ${[...sizes].join(', ')}`);
      assert.deepEqual(whole, large);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- filesystem: what writes that never finished leave under tmp/ -----------
//
// A blob is written under blobs/<project>/tmp/ and renamed to its address. A
// process killed in between, as by a container restart during a large
// upload, leaves the whole file there, which nothing would remove. Each is
// named *.tmp, as every temporary file is, so that a walk of the tree skips
// it, and the store's first blob write to a project removes those older than
// an hour, which no write in progress is.
{
  const dir = await mkdtemp(join(tmpdir(), 'netcapture-storage-tmp-'));
  const fsp = createRequire(import.meta.url)('node:fs/promises');
  const rename = fsp.rename;
  try {
    const store = createFsStore(dir);
    const tmp = join(dir, 'blobs', PROJECT, 'tmp');
    await mkdir(tmp, { recursive: true });
    const hourAgo = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    for (const name of ['killed.tmp', 'older-form']) {
      await writeFile(join(tmp, name), 'left over');
      await utimes(join(tmp, name), hourAgo, hourAgo);
    }
    await writeFile(join(tmp, 'in-progress.tmp'), 'being written');
    const renamed = [];
    fsp.rename = (from, to) => {
      renamed.push(from);
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try {
      await store.writeBlob(PROJECT, sha(TEXT_BLOB), TEXT_BLOB);
    } finally {
      fsp.rename = rename;
      syncBuiltinESMExports();
    }
    const left = (await readdir(tmp)).sort();
    check('filesystem: a blob is written under tmp/ with a name ending .tmp', () => {
      assert.equal(renamed.length, 1, JSON.stringify(renamed));
      assert.equal(dirname(renamed[0]), tmp);
      assert.match(basename(renamed[0]), /^[^.]+\.tmp$/);
    });
    check("filesystem: the first blob written to a project removes its tmp/ files over an hour old, and keeps a newer one", () =>
      assert.deepEqual(left, ['in-progress.tmp']));
  } finally {
    fsp.rename = rename;
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
}

// --- Vercel Blob -------------------------------------------------------------
{
  const store = blobStore;
  for (const project of [PROJECT, OTHER]) {
    await store.startCapture({ id: ID, project, label: '', startedAt: '2026-10-15T00:00:00.000Z' });
    await store.writeChunk(project, ID, 1, entries(project), pages);
  }
  const seeded = JSON.stringify([...fakeBlob.objects.entries()]);
  const from = fakeBlob.calls.length;

  const leaks = [];
  for (const [what, run] of dotCalls(store)) {
    const result = await settle(run);
    const value = result.value;
    const empty = value == null || value === 0 || (Array.isArray(value) && value.length === 0);
    if (!result.error && !empty) leaks.push(`${what} returned ${JSON.stringify(value).slice(0, 120)}`);
    if (JSON.stringify([...fakeBlob.objects.entries()]) !== seeded) {
      leaks.push(`${what} changed the store: ${JSON.stringify([...fakeBlob.objects.keys()])}`);
      break;
    }
  }
  // A key with a "." or ".." segment names one object and, read through a
  // URL, reaches another: captures/./acme-shop/chunks/... is acme-shop's
  // capture "chunks", and captures/../x is outside captures/ altogether.
  const segment = /(^|\/)\.+(\/|$)/;
  const sent = fakeBlob.calls.slice(from).filter((c) => segment.test(c.key) || !c.key.startsWith('captures/'));
  check('Vercel Blob: a dot-only project or id reads, writes and deletes nothing', () => assert.deepEqual(leaks, []));
  check('Vercel Blob: no key or prefix with a dot-only segment, or outside captures/, reaches the SDK', () =>
    assert.deepEqual(sent, []));

  const kept = await Promise.all([PROJECT, OTHER].map((p) => store.readMeta(p, ID)));
  check('Vercel Blob: both captures are intact', () => assert.deepEqual(kept.map((m) => m?.project), [PROJECT, OTHER]));

  // Keys a caller passes back to readChunk, outside captures/ or through a
  // dot segment. The SDK would read them as a URL, which resolves the segment.
  fakeBlob.objects.set('outside.json', JSON.stringify([{ secret: 'outside' }]));
  const badKeys = ['outside.json', 'captures/../outside.json', ...aliasesOf(ID)];
  const fromRead = fakeBlob.calls.length;
  const read = [];
  for (const key of badKeys) read.push(await store.readChunk(key), await store.readChunkText(key));
  const reached = fakeBlob.calls.slice(fromRead).map((c) => c.key);
  fakeBlob.objects.delete('outside.json');
  check('Vercel Blob: a chunk key outside captures/, or through a dot segment, reads nothing', () =>
    assert.deepEqual(read, badKeys.flatMap(() => [[], null])));
  check('Vercel Blob: and is not handed to the SDK', () => assert.deepEqual(reached, []));

  // Objects 1.0.0 could store under a dot-only name, with the key kept as
  // sent: listed, they would show as a project "." that no request can name,
  // and read, they would resolve to other objects.
  const legacy = [
    `captures/./${ID}/meta.json`,
    `captures/./${ID}/chunks/000001.json`,
    `captures/${PROJECT}/../meta.json`,
  ];
  for (const key of legacy) {
    fakeBlob.objects.set(key, JSON.stringify(key.endsWith('meta.json') ? { id: ID, project: '.', status: 'finished' } : []));
  }
  const fromList = fakeBlob.calls.length;
  const projects = await store.listProjects();
  const listed = await store.listCaptures(null, 200);
  const gets = fakeBlob.calls.slice(fromList).filter((c) => c.fn === 'get').map((c) => c.key);
  for (const key of legacy) fakeBlob.objects.delete(key);
  check('Vercel Blob: an object stored under a dot-only name is not listed', () => {
    assert.deepEqual(projects.map((p) => p.project).sort(), [PROJECT, OTHER].sort());
    assert.deepEqual(listed.map((c) => `${c.project}/${c.id}`).sort(), [`${PROJECT}/${ID}`, `${OTHER}/${ID}`].sort());
  });
  check('Vercel Blob: or read', () => assert.deepEqual(gets.filter((key) => legacy.includes(key)), []));

  await chunkViewChecks('Vercel Blob', store, async (id, seq, kind) =>
    Buffer.byteLength(fakeBlob.objects.get(`captures/${PROJECT}/${id}/${kind}/${String(seq).padStart(6, '0')}.json`)));
  await eventChecks('Vercel Blob', store, async (id, seq, kind) =>
    Buffer.byteLength(fakeBlob.objects.get(`captures/${PROJECT}/${id}/${kind}/${String(seq).padStart(6, '0')}.json`)));

  await blobChecks(
    'Vercel Blob',
    store,
    async (key) => {
      const value = fakeBlob.objects.get(key);
      return value === undefined ? null : Buffer.from(value);
    },
    async (key, bytes) => fakeBlob.objects.set(key, Buffer.from(bytes)),
  );
  const blobGets = fakeBlob.calls.filter((c) => c.fn === 'get' && c.key.startsWith('blobs/'));
  check('Vercel Blob: a blob is read through the cache, as what is at its address never changes', () => {
    assert.ok(blobGets.length > 0);
    for (const { options } of blobGets) assert.deepEqual(options, { access: 'private', useCache: true });
  });
  await refsChecks(
    'Vercel Blob',
    store,
    async (key) => {
      const value = fakeBlob.objects.get(key);
      return value === undefined ? null : String(value);
    },
    async (prefix) => [...fakeBlob.objects.keys()].filter((key) => key.startsWith(prefix)).sort(),
  );
  const blobPuts = fakeBlob.calls.filter((c) => c.fn === 'put' && c.key.startsWith('blobs/'));
  check('Vercel Blob: a blob is put private, at its address, which it may overwrite, cached for a year as it never changes', () => {
    assert.ok(blobPuts.length > 0);
    for (const { options } of blobPuts) {
      assert.deepEqual(options, {
        access: 'private',
        contentType: 'application/octet-stream',
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: 365 * 24 * 60 * 60,
      });
    }
  });
  {
    // A hundred lookups, ten at a time, each answered after a moment.
    fakeBlob.heads.delay = 5;
    fakeBlob.heads.most = 0;
    const digests = Array.from({ length: 100 }, (_, i) => sha(Buffer.from(String(i))));
    const missing = await store.missingBlobs(PROJECT, digests);
    fakeBlob.heads.delay = 0;
    check('Vercel Blob: missingBlobs looks up each digest with head(), ten at a time', () => {
      assert.deepEqual(missing, digests);
      assert.equal(fakeBlob.heads.most, 10);
    });
  }
  {
    // Rate limited: a lookup and a put.
    const digest = sha(TEXT_BLOB);
    const key = blobKey(PROJECT, digest);
    fakeBlob.failing.set(key, new fakeBlob.BlobServiceRateLimited(7));
    const lookup = await settle(() => store.missingBlobs(PROJECT, [digest]));
    const write = await settle(() => store.writeBlob(PROJECT, digest, TEXT_BLOB));
    fakeBlob.failing.set(key, new fakeBlob.BlobServiceRateLimited());
    const unsaid = await settle(() => store.missingBlobs(PROJECT, [digest]));
    fakeBlob.failing.set(key, new fakeBlob.BlobServiceRateLimited(3));
    const read = await settle(() => store.readBlob(PROJECT, digest));
    fakeBlob.failing.set(key, fakeBlob.unavailable());
    const other = await settle(() => store.missingBlobs(PROJECT, [digest]));
    const otherRead = await settle(() => store.readBlob(PROJECT, digest));
    fakeBlob.failing.delete(key);
    check("Vercel Blob: the store's rate limit is StorageBusy, with the seconds to wait, from a lookup, a put and a read", () => {
      assert.ok(lookup.error instanceof StorageBusy, String(lookup.error));
      assert.equal(lookup.error.retryAfter, 7);
      assert.ok(write.error instanceof StorageBusy, String(write.error));
      assert.equal(unsaid.error?.retryAfter, 1, 'a limit that names no wait waits a second');
      // get() names no wait: it fails with the status alone, as the SDK's does.
      assert.ok(read.error instanceof StorageBusy, String(read.error));
      assert.equal(read.error.retryAfter, 1);
    });
    check('Vercel Blob: any other failure is not, nor read as a blob the project lacks', () => {
      assert.ok(other.error && !(other.error instanceof StorageBusy), String(other.error));
      assert.ok(otherRead.error && !(otherRead.error instanceof StorageBusy), String(otherRead.error ?? otherRead.value));
    });
  }

  await atRestChecks(
    'Vercel Blob',
    store,
    async (key) => fakeBlob.objects.set(key, gzipSync(fakeBlob.objects.get(key))),
    async (key) => Buffer.from(fakeBlob.objects.get(key)),
  );

  await readFailureChecks(
    'Vercel Blob',
    store,
    async (key) => {
      fakeBlob.failing.set(key, fakeBlob.unavailable());
      return () => fakeBlob.failing.delete(key);
    },
    async (key, text) => fakeBlob.objects.set(key, text),
  );

  await store.startCapture({ id: 'a..b', project: '.hidden', label: '', startedAt: '2026-10-15T00:00:00.000Z' });
  await store.writeChunk('.hidden', 'a..b', 1, entries('hidden'), []);
  const back = await store.chunkKeys('.hidden', 'a..b');
  const removed = await store.deleteCapture('.hidden', 'a..b');
  check('Vercel Blob: a name with dots among other characters still works', () => {
    assert.deepEqual(back, ['captures/.hidden/a..b/chunks/000001.json']);
    assert.equal(removed, 2);
  });
}

console.log('storage');
console.log(results.join('\n'));
