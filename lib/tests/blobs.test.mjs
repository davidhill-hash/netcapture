// What the application's blobs feature accepts (lib/blobs.ts): the digests of
// a `have`, a `blob`'s payload, decoded and checked against the digest and
// the length it claims before the route stores anything, and the references
// a chunk makes, which its reply counts.
//
//   node lib/tests/blobs.test.mjs
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `blobs: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
  );
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { blobUpload, chunkReferences, digestOf, haveDigests, isDigest, referenceDigest } = await import('../blobs.ts');
const { MAX_HAVE_DIGESTS } = await import('../protocol.ts');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const TEXT = 'café \u{1F600} "quoted"\n';
const TEXT_BYTES = Buffer.from(TEXT, 'utf8');
/** Bytes that are not UTF-8, begin as a gzip file does, and are not a multiple of 3 long, so that their base64 is padded. */
const BINARY = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x00, 0x80, 0x7f, 0xc3]);
const upload = (fields) => blobUpload({ op: 'blob', captureId: 'c', project: 'p', ...fields });

// --- digests -------------------------------------------------------------------
check('a digest is sha256: and 64 lowercase hex digits', () => {
  assert.equal(isDigest(sha(TEXT_BYTES)), true);
  assert.equal(digestOf(TEXT_BYTES), sha(TEXT_BYTES));
  assert.equal(digestOf(new Uint8Array(0)), 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});
check('anything else is not', () => {
  const hex = sha(TEXT_BYTES).slice(7);
  for (const value of [hex, `sha256:${hex.toUpperCase()}`, `sha256:${hex.slice(1)}`, `sha256:${hex}0`, `sha512:${hex}`, `SHA256:${hex}`, `sha256:${hex.slice(1)}g`, ` sha256:${hex}`, `sha256:${hex}\n`, `sha256:../../${hex.slice(6)}`, 42, null, undefined, { digest: hex }]) {
    assert.equal(isDigest(value), false, JSON.stringify(value));
  }
});

// --- have ------------------------------------------------------------------------
check(`have takes a list of at most ${MAX_HAVE_DIGESTS} digests, each once, in the order first given`, () => {
  const [a, b, c] = ['a', 'b', 'c'].map((x) => sha(Buffer.from(x)));
  assert.deepEqual(haveDigests([b, a, b, c, a]), [b, a, c]);
  assert.deepEqual(haveDigests([]), []);
  const full = Array.from({ length: MAX_HAVE_DIGESTS }, (_, i) => sha(Buffer.from(String(i))));
  assert.deepEqual(haveDigests(full), full);
  assert.equal(MAX_HAVE_DIGESTS, 100);
});
check('and nothing else: a longer list, one with a malformed digest, or one that is not a list', () => {
  const longer = Array.from({ length: MAX_HAVE_DIGESTS + 1 }, (_, i) => sha(Buffer.from(String(i))));
  for (const value of [longer, [sha(TEXT_BYTES), 'sha256:abc'], [null], 'sha256:x', undefined, null, { 0: sha(TEXT_BYTES) }]) {
    assert.equal(haveDigests(value), null, JSON.stringify(value)?.slice(0, 80));
  }
});

// --- blob --------------------------------------------------------------------------
check('a text blob is the UTF-8 of its text, checked against its length and digest', () => {
  const ok = upload({ digest: sha(TEXT_BYTES), bytes: TEXT_BYTES.length, text: TEXT });
  assert.equal(ok.digest, sha(TEXT_BYTES));
  assert.equal(ok.text, true);
  assert.deepEqual(Buffer.from(ok.bytes), TEXT_BYTES);
});
check('a binary blob is its data decoded from base64', () => {
  const ok = upload({ digest: sha(BINARY), bytes: BINARY.length, data: BINARY.toString('base64') });
  assert.equal(ok.text, false);
  assert.deepEqual(Buffer.from(ok.bytes), BINARY);
});
check('an empty blob is a blob', () => {
  const empty = sha(Buffer.alloc(0));
  assert.equal(upload({ digest: empty, bytes: 0, text: '' }).digest, empty);
  assert.equal(upload({ digest: empty, bytes: 0, data: '' }).digest, empty);
});
check('a payload that does not hash to its digest is refused', () => {
  assert.match(upload({ digest: sha(Buffer.from('other')), bytes: TEXT_BYTES.length, text: TEXT }).error, /hash/);
  assert.match(upload({ digest: sha(TEXT_BYTES), bytes: BINARY.length, data: BINARY.toString('base64') }).error, /bytes|hash/);
});
check('so is one of another length than it says, a length counted in bytes, not characters', () => {
  assert.match(upload({ digest: sha(TEXT_BYTES), bytes: TEXT.length, text: TEXT }).error, /bytes/);
  assert.match(upload({ digest: sha(TEXT_BYTES), bytes: TEXT_BYTES.length + 1, text: TEXT }).error, /bytes/);
});
check('a malformed digest or length is refused', () => {
  for (const digest of [undefined, '', sha(TEXT_BYTES).toUpperCase(), sha(TEXT_BYTES).slice(0, -1), 42]) {
    assert.match(upload({ digest, bytes: TEXT_BYTES.length, text: TEXT }).error, /digest/, JSON.stringify(digest));
  }
  for (const bytes of [undefined, -1, 1.5, '12', null, 2 ** 53, Infinity]) {
    assert.match(upload({ digest: sha(TEXT_BYTES), bytes, text: TEXT }).error, /bytes/, JSON.stringify(bytes));
  }
});
check('text and data together are refused, and so is a blob with neither, whatever their values', () => {
  const both = upload({ digest: sha(TEXT_BYTES), bytes: TEXT_BYTES.length, text: TEXT, data: TEXT_BYTES.toString('base64') });
  assert.match(both.error, /not both/);
  assert.match(upload({ digest: sha(TEXT_BYTES), bytes: TEXT_BYTES.length, text: TEXT, data: null }).error, /not both/);
  assert.match(upload({ digest: sha(TEXT_BYTES), bytes: TEXT_BYTES.length }).error, /neither/);
});
check('text that is not a string, or not well-formed Unicode, is refused', () => {
  for (const text of [null, 42, ['x'], { t: 'x' }]) assert.match(upload({ digest: sha(TEXT_BYTES), bytes: 1, text }).error, /string/, JSON.stringify(text));
  // A lone surrogate has no UTF-8 encoding; Buffer would write U+FFFD for it.
  const lone = 'a\ud800b';
  const replaced = Buffer.from(lone, 'utf8');
  assert.match(upload({ digest: sha(replaced), bytes: replaced.length, text: lone }).error, /well-formed/);
  assert.match(upload({ digest: sha(Buffer.from('\udc00')), bytes: 3, text: '\udc00' }).error, /well-formed/);
  const pair = '😀';
  assert.equal(upload({ digest: sha(Buffer.from(pair)), bytes: 4, text: pair }).text, true);
});
check('data that is not base64, as RFC 4648 writes it with padding, is refused', () => {
  const b64 = BINARY.toString('base64');
  for (const data of [b64.replace(/=+$/, ''), `${b64.slice(0, 4)}\n${b64.slice(4)}`, b64.replace(/\+/g, '-').replace(/\//g, '_'), `${b64}=`, '%%%%', 42, null]) {
    assert.match(upload({ digest: sha(BINARY), bytes: BINARY.length, data }).error ?? 'accepted', /base64/, JSON.stringify(data));
  }
});

// --- references ------------------------------------------------------------------
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => sha(Buffer.from(x)));
const ref = (digest, extra = {}) => ({ size: 12, mimeType: 'application/javascript', _blob: { digest, bytes: 12 }, ...extra });

check('a reference is an object with a _blob of a digest and a length, and no text', () => {
  assert.equal(referenceDigest(ref(A)), A);
  assert.equal(referenceDigest({ _blob: { digest: A, bytes: 0 } }), A);
  assert.equal(referenceDigest({ _blob: { digest: A, bytes: 12, extra: true }, encoding: 'base64' }), A);
});
check('an object with text is not one, whatever the text: "", null or a body', () => {
  for (const text of ['', null, 'body', undefined]) assert.equal(referenceDigest(ref(A, { text })), null, JSON.stringify(text));
});
check('nor is a malformed _blob', () => {
  for (const blob of [
    { digest: A.toUpperCase(), bytes: 12 },
    { digest: A.slice(7), bytes: 12 },
    { digest: A, bytes: -1 },
    { digest: A, bytes: 1.5 },
    { digest: A, bytes: '12' },
    { digest: A },
    { bytes: 12 },
    A,
    [A, 12],
    null,
  ]) {
    assert.equal(referenceDigest({ _blob: blob }), null, JSON.stringify(blob));
  }
  for (const holder of [null, 'x', [ref(A)], 42]) assert.equal(referenceDigest(holder), null, JSON.stringify(holder));
});

const entry = (content, postData) => ({ request: { method: 'POST', url: 'https://shop.example.com/', ...(postData ? { postData } : {}) }, response: { status: 200, content } });
check("a chunk's references are counted once each, sorted, from content and postData", () => {
  assert.deepEqual(chunkReferences([entry(ref(C), ref(A)), entry(ref(A)), entry({ text: '{}' })], []), [A, C].sort());
});
check("and from anywhere under an event's detail, detail itself included", () => {
  const events = [
    { id: 'e1', kind: 'snapshot', detail: ref(D) },
    { id: 'e2', kind: 'snapshot', detail: { doc: ref(B), parts: [{ deeper: { sheet: ref(C) } }, [ref(A)]] } },
    { id: 'e3', kind: 'click' },
    'not an event',
  ];
  assert.deepEqual(chunkReferences([], events), [A, B, C, D].sort());
});
check('a _blob anywhere else is not a reference: on an entry, its request or response, or an event itself', () => {
  const odd = { _blob: { digest: A, bytes: 1 }, request: { _blob: { digest: B, bytes: 1 } }, response: { _blob: { digest: C, bytes: 1 }, content: { text: 'x', _blob: { digest: D, bytes: 1 } } } };
  const event = { id: 'e', kind: 'click', _blob: { digest: A, bytes: 1 }, target: ref(B) };
  assert.deepEqual(chunkReferences([odd, null, 'x', { response: 'x' }, { request: [ref(C)] }], [event]), []);
});
check('a deeply nested detail is walked without overflowing the stack', () => {
  let detail = ref(A);
  for (let i = 0; i < 200_000; i += 1) detail = { inner: detail };
  assert.deepEqual(chunkReferences([], [{ id: 'deep', kind: 'snapshot', detail }]), [A]);
});

console.log('blobs');
console.log(results.join('\n'));
