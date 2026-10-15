// The application's two storage backends, given names a route should never
// pass them. Routes refuse an invalid name with 400 before it reaches storage
// (safeName), so these are the second line of defence, where a name becomes a
// path or a key: whatever it is called with, a backend must not touch anything
// outside the capture it was asked for.
//
// It also checks their chunk listing, and what they do with a chunk or pages
// object that cannot be read: throw, where one that is not stored reads as
// nothing.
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
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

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

const { safeName } = await import('../storage/shared.ts');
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

/**
 * Keys a caller could pass back to readChunk that lie inside captures/ but
 * name acme-shop's first chunk through a "." or ".." segment.
 */
const aliasesOf = (id) => [
  `captures/${OTHER}/../${PROJECT}/${id}/chunks/000001.json`,
  `captures/./${PROJECT}/${id}/chunks/000001.json`,
  `captures/${PROJECT}/${id}/pages/../chunks/000001.json`,
];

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
    ['finishCapture', () => store.finishCapture(project, id, { entries: 1, chunks: 1 })],
    ['readMeta', () => store.readMeta(project, id)],
    ['readPages', () => store.readPages(project, id)],
    ['chunkKeys', () => store.chunkKeys(project, id)],
    ['listChunks', () => store.listChunks(project, id)],
    ['readStoredChunk', () => store.readStoredChunk(project, id, 1)],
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
      { seq: 1, bytes: sizes[0], pages: pagesSize },
      { seq: 2, bytes: sizes[1], pages: 0 },
      { seq: 10, bytes: sizes[2], pages: 0 },
    ]));
  check(`${label}: a seq resent with the same entries and more pages lists its new pages size`, () => {
    assert.ok(resentPagesSize > pagesSize, `${resentPagesSize} after ${pagesSize}`);
    assert.deepEqual(resent, { seq: 1, bytes: sizes[0], pages: resentPagesSize });
  });
  check(`${label}: readStoredChunk gives the entries and pages as stored`, () => {
    assert.equal(one.entries, JSON.stringify(seq1));
    assert.equal(one.pages, JSON.stringify(pages));
    assert.equal(ten.entries, JSON.stringify(seq10));
    assert.equal(ten.pages, null, 'a chunk without pages has none');
  });
  check(`${label}: a seq, a capture or a project with no chunk reads as nothing`, () => {
    assert.equal(missing, null);
    assert.deepEqual(elsewhere, [[], null]);
    assert.deepEqual(none, [[], null]);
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
  // Listed, then removed, as when the capture is deleted while it is read.
  await store.deleteCapture(PROJECT, id);
  const gone = [await store.readChunk(keys[0]), await store.readChunkText(keys[0]), await store.readPages(PROJECT, id)];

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
  check(`${label}: a chunk no longer stored reads as nothing`, () => assert.deepEqual(gone, [[], null, []]));
}

/** The calls, each with a name made only of dots as the project, then as the id. */
function* dotCalls(store) {
  for (const name of DOTS) {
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
