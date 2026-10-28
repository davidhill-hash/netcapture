// What the application's reads do with a blob's content (lib/rehydrate.ts):
// a body put back in its entry as a JSON string, streamed from its blob in
// the pieces the blob is read in, which must come to what escaping the
// whole text gives, whatever the pieces cut, and base64 in whole groups of
// three bytes; the references an entry has, and those it has not; and the
// search of a blob's text, across its pieces. The servers' tests read the
// same through the routes (reference-server/tests/blob-reads.test.mjs).
//
//   node lib/tests/rehydrate.test.mjs
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { Readable } from 'node:stream';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`rehydrate: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { blobHas, blobText, entryReferences, filled, openSources, rehydrated, rehydratedAll } = await import('../rehydrate.ts');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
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

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** A pseudo-random generator, the same every run. */
function random(seed) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    return x / 2 ** 31;
  };
}

/** `bytes` cut into pieces of 1 to `most` bytes, by `rand`. */
function cut(bytes, rand, most) {
  const pieces = [];
  for (let at = 0; at < bytes.length; ) {
    const n = 1 + Math.floor(rand() * most);
    pieces.push(bytes.subarray(at, at + n));
    at += n;
  }
  return pieces;
}

async function collect(generator) {
  const parts = [];
  for await (const part of generator) parts.push(part);
  return parts;
}

// --- a body's text, piece by piece ------------------------------------------------
{
  const rand = random(7);
  const alphabet = ['a', 'é', '€', '😀', '"', '\\', '\n', '\u0000', '\u001f', ' ', '﻿', '<', '/'];
  const texts = Array.from({ length: 40 }, () => Array.from({ length: 1 + Math.floor(rand() * 300) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join(''));
  texts.push('﻿a byte order mark first', '');
  const wrong = [];
  for (const text of texts) {
    for (const most of [1, 2, 3, 5, 64]) {
      const parts = await collect(blobText(cut(Buffer.from(text, 'utf8'), rand, most), false));
      const joined = parts.join('');
      if (joined !== JSON.stringify(text).slice(1, -1)) wrong.push(`${JSON.stringify(text).slice(0, 40)} in pieces of up to ${most}: ${joined.slice(0, 60)}`);
    }
  }
  check('a text read in pieces cut anywhere, mid-character included, is the whole text escaped as JSON escapes it, a byte order mark kept', () =>
    assert.deepEqual(wrong, []));

  const invalid = await collect(blobText([Buffer.from([0x61, 0xff, 0xe2, 0x82]), Buffer.from([0x62])], false));
  check('bytes that are not UTF-8 read as U+FFFD', () => assert.equal(JSON.parse(`"${invalid.join('')}"`), 'a��b'));

  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37) % 256));
  const base64 = [];
  for (const most of [1, 2, 4, 7, 100]) {
    const parts = await collect(blobText(cut(bytes, rand, most), true));
    base64.push({ joined: parts.join(''), whole: parts.slice(0, -1).every((p) => p.length % 4 === 0 && !p.includes('=')) });
  }
  check("bytes read in pieces are their base64, in pieces of whole groups of three bytes, padded at the end only", () => {
    for (const { joined, whole } of base64) {
      assert.equal(joined, bytes.toString('base64'));
      assert.ok(whole);
    }
  });
}

// --- the references of an entry ---------------------------------------------------
const D = sha(Buffer.from('x'));
const ref = (extra = {}) => ({ size: 1, mimeType: 'text/plain', _blob: { digest: D, bytes: 1 }, ...extra });
{
  const found = (entry) => entryReferences(entry).map((r) => `${r.at}.${r.member}${r.base64 ? ' base64' : ''}`);
  check("an entry's references are its response's content and its request's postData, request first, base64 by `encoding` or `_encoding`", () => {
    assert.deepEqual(found({ request: { postData: ref({ _encoding: 'base64' }) }, response: { content: ref({ encoding: 'base64' }) } }), ['request.postData base64', 'response.content base64']);
    assert.deepEqual(found({ response: { content: ref() } }), ['response.content']);
  });
  check('and nothing else: a text beside a _blob, a malformed one, one elsewhere, or no entry at all', () => {
    assert.deepEqual(found({ response: { content: ref({ text: '' }) } }), []);
    assert.deepEqual(found({ response: { content: { _blob: { digest: D } } } }), []);
    assert.deepEqual(found({ _blob: { digest: D, bytes: 1 }, response: { content: {} } }), []);
    for (const value of [null, 1, 'x', [], { response: null }, { response: { content: [ref()] } }]) assert.deepEqual(found(value), []);
  });
}

// --- an entry, rehydrated -------------------------------------------------------------
{
  const blobs = new Map([
    [sha(Buffer.from('{"a":"é"}')), Buffer.from('{"a":"é"}')],
    [sha(Buffer.from([1, 2, 3, 4])), Buffer.from([1, 2, 3, 4])],
  ]);
  const opened = [];
  const open = async (digest) => {
    const bytes = blobs.get(digest);
    if (!bytes) return null;
    const stream = Readable.from(cut(bytes, random(1), 2), { objectMode: false });
    opened.push(stream);
    return stream;
  };
  const [json, binary] = [...blobs.keys()];
  const missing = sha(Buffer.from('missing'));
  const entry = JSON.parse(
    JSON.stringify({
      startedDateTime: '2026-10-28T10:00:00.000Z',
      request: { method: 'POST', url: 'https://shop.example.com/api', postData: { mimeType: 'application/octet-stream', _encoding: 'base64', _blob: { digest: binary, bytes: 4 } } },
      response: { status: 200, content: { mimeType: 'application/json', size: 10, _blob: { digest: json, bytes: 10 } } },
      _note: 'netcapture-blob-',
    }),
  );
  // A member named __proto__, as JSON.parse makes one.
  const withProto = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(entry).slice(1)}`);
  const parts = await collect(rehydrated(withProto, open));
  const back = JSON.parse(parts.join(''));
  check('an entry comes back with each body as its text, base64 where it says so, keeping _blob', () => {
    assert.equal(back.response.content.text, '{"a":"é"}');
    assert.equal(back.request.postData.text, 'AQIDBA==');
    assert.deepEqual(back.response.content._blob, { digest: json, bytes: 10 });
    assert.equal(back._note, 'netcapture-blob-');
  });
  check('a member named __proto__ stays a member, and the entry passed in is not changed', () => {
    assert.deepEqual(Object.getOwnPropertyDescriptor(back, '__proto__')?.value, { polluted: true });
    assert.equal(Object.getPrototypeOf(back), Object.prototype);
    assert.equal('text' in withProto.response.content, false);
  });
  check('every blob opened was read to its end', () => assert.ok(opened.length === 2 && opened.every((s) => s.readableEnded), opened.map((s) => s.readableEnded).join()));

  opened.length = 0;
  const gone = JSON.parse((await collect(rehydrated({ response: { content: { _blob: { digest: missing, bytes: 3 } } } }, open))).join(''));
  check('a reference to a blob the project lacks says _blobMissing, and has no text', () =>
    assert.deepEqual(gone, { response: { content: { _blob: { digest: missing, bytes: 3 }, _blobMissing: true } } }));
  const plain = await collect(rehydrated({ response: { content: { text: 'inline' } } }, open));
  check('an entry without references is written as it is', () => assert.deepEqual(plain, ['{"response":{"content":{"text":"inline"}}}']));

  // A reader that stops after the first piece, as a client that goes away.
  opened.length = 0;
  const stopped = rehydrated(withProto, open);
  await stopped.next();
  await stopped.next();
  await stopped.return();
  await new Promise((resolve) => setTimeout(resolve, 10));
  check('a reader that stops lets go of every blob it opened', () => assert.ok(opened.length === 2 && opened.every((s) => s.destroyed), opened.map((s) => s.destroyed).join()));

  // Opened before an answer, as view=entry opens them: a blob that fails
  // to open is thrown, and those opened before it are let go of.
  opened.length = 0;
  const busy = Object.assign(new Error('storage is busy'), { retryAfter: 1 });
  const failing = async (digest) => (digest === json ? Promise.reject(busy) : open(digest));
  const refs = entryReferences(withProto);
  const thrown = await openSources(refs, failing).then(() => null, (err) => err);
  check('openSources throws what a blob failed to open with, and lets go of those it opened', () => {
    assert.equal(thrown, busy);
    assert.ok(opened.length === 1 && opened[0].destroyed, opened.map((s) => s.destroyed).join());
  });
  opened.length = 0;
  const sources = await openSources(refs, open);
  const written = JSON.parse((await collect(filled(withProto, refs, sources))).join(''));
  check('filled() writes the blobs openSources opened, as rehydrated() does, and lets go of them', () => {
    assert.deepEqual(written, back);
    assert.ok(opened.length === 2 && opened.every((s) => s.destroyed), opened.map((s) => s.destroyed).join());
  });
}

// --- a chunk's entries, their blobs opened ahead ----------------------------------------
{
  const bodies = Array.from({ length: 10 }, (_, i) => Buffer.from(`body ${i} é`));
  const blobs = new Map(bodies.map((bytes) => [sha(bytes), bytes]));
  const missing = sha(Buffer.from('not stored'));
  const at = (i) => ({ size: bodies[i].length, mimeType: 'text/plain', _blob: { digest: sha(bodies[i]), bytes: bodies[i].length } });
  // Entries with no reference, one, two, and one to a blob the project lacks.
  const entries = [
    { response: { content: { text: 'inline' } } },
    ...bodies.slice(0, 6).map((_, i) => ({ request: { url: `https://shop.example.com/${i}` }, response: { content: at(i) } })),
    { request: { postData: at(6) }, response: { content: at(7) } },
    { response: { content: { _blob: { digest: missing, bytes: 1 } } } },
    { request: { postData: at(8) }, response: { content: at(9) } },
  ];
  let open_ = 0;
  let most = 0;
  const opened = [];
  // Each blob takes a turn of the event loop to open, and counts as open
  // from when it is asked for until it is read to its end or destroyed.
  const open = async (digest) => {
    open_ += 1;
    most = Math.max(most, open_);
    await new Promise((resolve) => setImmediate(resolve));
    const bytes = blobs.get(digest);
    if (!bytes) {
      open_ -= 1;
      return null;
    }
    const stream = Readable.from(cut(bytes, random(3), 3), { objectMode: false });
    stream.once('close', () => (open_ -= 1));
    opened.push(stream);
    return stream;
  };
  const one = [];
  for (const entry of entries) one.push((await collect(rehydrated(entry, open))).join(''));
  most = 0;
  const all = (await collect(rehydratedAll(entries, open, 3))).join('');
  check("rehydratedAll writes a chunk's entries as rehydrated() writes each, with commas between", () => assert.equal(all, one.join(',')));
  check('with the blobs of the next entries opened while one is written, no more than `ahead` besides those it writes', () => assert.ok(most >= 3 && most <= 3 + 2, `${most} open at once`));

  // A reader that stops part way, and a blob that fails to open.
  opened.length = 0;
  const stopped = rehydratedAll(entries, open, 3);
  for (let i = 0; i < 6; i++) await stopped.next();
  await stopped.return();
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('a reader that stops lets go of the blobs opened ahead, and of the one it was writing', () =>
    assert.ok(opened.length > 1 && opened.every((s) => s.destroyed), `${opened.length} opened, ${opened.filter((s) => s.destroyed).length} let go of`));
  opened.length = 0;
  const failing = async (digest) => (digest === sha(bodies[4]) ? Promise.reject(new Error('storage is busy')) : open(digest));
  const failed = await collect(rehydratedAll(entries, failing, 3)).then(() => null, (err) => err.message);
  await new Promise((resolve) => setTimeout(resolve, 20));
  check('a blob that fails to open is thrown in its turn, and every blob opened is let go of', () => {
    assert.equal(failed, 'storage is busy');
    assert.ok(opened.every((s) => s.destroyed), `${opened.length} opened, ${opened.filter((s) => s.destroyed).length} let go of`);
  });
}

// --- search -----------------------------------------------------------------------------
{
  const text = `${'x'.repeat(1000)}Needle Across😀${'y'.repeat(1000)}`;
  const bytes = Buffer.from(text, 'utf8');
  const found = [];
  for (const most of [1, 3, 7, 50, 5000]) {
    const open = async () => Readable.from(cut(bytes, random(most), most), { objectMode: false });
    found.push([await blobHas(open, 'd', 'needle across😀'), await blobHas(open, 'd', 'across😀y'), await blobHas(open, 'd', 'needle  across'), await blobHas(open, 'd', 'x')]);
  }
  check('a blob is searched whatever the case of its text, a needle cut across its pieces found, and one it lacks not', () => {
    for (const row of found) assert.deepEqual(row, [true, true, false, true]);
  });
  const none = await blobHas(async () => null, 'd', 'x');
  check('a blob the project lacks is neither found nor not', () => assert.equal(none, null));
  let taken = 0;
  const counted = async () =>
    Readable.from(
      (function* () {
        for (const piece of cut(bytes, random(9), 100)) {
          taken += piece.length;
          yield piece;
        }
      })(),
      { objectMode: false },
    );
  const within = await blobHas(counted, 'd', 'y', bytes.length);
  taken = 0;
  const longer = await blobHas(counted, 'd', 'y', 100);
  check('nor is one that holds more bytes than it is read for, which is read no further than one piece past them', () => {
    assert.equal(within, true);
    assert.equal(longer, null);
    assert.ok(taken <= 200, `${taken} bytes read`);
  });
}

console.log('rehydrate');
console.log(results.join('\n'));
