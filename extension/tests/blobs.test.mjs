// What the extension makes of large bodies for a server with the blobs
// feature (extension/blobs.js): which bodies become blobs and how they are
// hashed, the measure of a blob op against the server's limit, references
// and the server's count of them, what is asked with `have` and what is
// uploaded without, and an entry's bodies put back inline or left out.
//
//   node extension/tests/blobs.test.mjs

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import {
  BATCH_BLOB_BYTES,
  BLOB_MIN_BYTES,
  BLOB_OP_MARGIN,
  HAVE_MAX,
  LOCAL_BLOBS_MAX,
  blobOp,
  blobOpBytes,
  blobPlan,
  bodyBlob,
  canonicalBase64,
  inlined,
  jsonStringBytes,
  jsonStringPrefix,
  payloadFor,
  referenceDigest,
  referencesOf,
  sha256,
  skippedBody,
  toReferences,
  withoutBlobs,
  withoutEventBlobs,
} from '../blobs.js';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the work, then check.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the work before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const digestOf = (buffer) => `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
const ID = { captureId: '20261028-120000-blog', project: 'blog' };

// --- the constants -------------------------------------------------------------
check('a body of 64 KiB or more is a blob, an op leaves 64 KiB of the limit, a have asks about 100', () => {
  assert.deepEqual([BLOB_MIN_BYTES, BLOB_OP_MARGIN, HAVE_MAX, LOCAL_BLOBS_MAX], [65_536, 65_536, 100, 1_073_741_824]);
});

// --- measuring -----------------------------------------------------------------
{
  const samples = [
    '',
    'plain ascii',
    'quote " and backslash \\ and slash /',
    '\b\f\n\r\t and \u0000\u0001\u001f\u007f',
    'café € \u{1f600}   ',
    'lone \ud800 high and \udc00 low, and a pair 😀',
    '\ud83d',
    'x'.repeat(10_000) + 'é'.repeat(5_000),
  ];
  check('jsonStringPrefix is the longest start of a text whose JSON string fits, never half a surrogate pair', () => {
    for (const text of samples) {
      for (const max of [2, 3, 7, 50, jsonStringBytes(text) - 1, jsonStringBytes(text)]) {
        const end = jsonStringPrefix(text, max);
        assert.ok(jsonStringBytes(text.slice(0, end)) <= Math.max(2, max), JSON.stringify(text).slice(0, 60));
        if (end < text.length) assert.ok(jsonStringBytes(text.slice(0, end + (/[\ud800-\udbff]/.test(text[end]) && /[\udc00-\udfff]/.test(text[end + 1] ?? '') ? 2 : 1))) > max);
        assert.ok(!/[\ud800-\udbff]$/.test(text.slice(0, end)) || !/^[\udc00-\udfff]/.test(text.slice(end)));
      }
    }
  });
  check('jsonStringBytes counts the UTF-8 bytes of JSON.stringify, escapes and lone surrogates included', () => {
    for (const text of samples) assert.equal(jsonStringBytes(text), Buffer.byteLength(JSON.stringify(text)), JSON.stringify(text).slice(0, 60));
  });
  check('blobOpBytes is the size of the op as it is sent, measured without serialising the payload', () => {
    for (const text of samples) {
      const op = { ...ID, digest: digestOf(Buffer.from(text)), bytes: Buffer.byteLength(text), encoding: 'text', payload: text };
      assert.equal(blobOpBytes(op), Buffer.byteLength(JSON.stringify(blobOp(op))));
    }
    const data = randomBytes(1000).toString('base64');
    const op = { ...ID, digest: 'sha256:' + '0'.repeat(64), bytes: 1000, encoding: 'base64', payload: data };
    assert.equal(blobOpBytes(op), Buffer.byteLength(JSON.stringify(blobOp(op))));
    assert.deepEqual(Object.keys(blobOp(op)), ['op', 'captureId', 'project', 'digest', 'bytes', 'data']);
    assert.equal('text' in blobOp(op), false);
    assert.equal(blobOp({ ...op, encoding: 'text' }).text, data);
  });
}

// --- which bodies become blobs -----------------------------------------------
{
  const text = 'a'.repeat(BLOB_MIN_BYTES);
  const short = 'a'.repeat(BLOB_MIN_BYTES - 1);
  const wide = 'é'.repeat(BLOB_MIN_BYTES / 2); // 2 bytes each in UTF-8
  const lone = 'a'.repeat(BLOB_MIN_BYTES) + '\ud800';
  const raw = randomBytes(BLOB_MIN_BYTES + 3);
  const binary = raw.toString('base64');
  const tooShortBinary = randomBytes(BLOB_MIN_BYTES - 1).toString('base64');
  const [aBlob, shortBlob, wideBlob, loneBlob, binBlob, shortBin, notBase64, wrongBits] = await Promise.all([
    bodyBlob({ text }, false),
    bodyBlob({ text: short }, false),
    bodyBlob({ text: wide }, false),
    bodyBlob({ text: lone }, false),
    bodyBlob({ text: binary }, true),
    bodyBlob({ text: tooShortBinary }, true),
    bodyBlob({ text: `[masked:binary]${'x'.repeat(BLOB_MIN_BYTES * 2)}` }, true),
    // The same bytes, but the last character's spare bits not zero.
    bodyBlob({ text: binary.slice(0, -2) + 'B=' }, true),
  ]);
  check('a text body of 64 KiB in UTF-8 is a blob of its UTF-8 bytes, digested as the server digests them', () => {
    assert.deepEqual(aBlob, { digest: digestOf(Buffer.from(text)), bytes: BLOB_MIN_BYTES, encoding: 'text', payload: text });
    assert.equal(shortBlob, null);
    assert.deepEqual([wideBlob?.bytes, wideBlob?.digest], [BLOB_MIN_BYTES, digestOf(Buffer.from(wide, 'utf8'))]);
  });
  check('text that is not well-formed Unicode stays inline: a lone surrogate has no UTF-8', () => assert.equal(loneBlob, null));
  check('a base64 body is a blob of the bytes it decodes to, kept as the base64 Chrome gave', () => {
    assert.deepEqual(binBlob, { digest: digestOf(raw), bytes: raw.length, encoding: 'base64', payload: binary });
    assert.equal(shortBin, null);
  });
  check('base64 a server would not write back the same stays inline', () => {
    assert.equal(notBase64, null);
    assert.equal(wrongBits, null);
    assert.equal(canonicalBase64(binary), true);
    assert.equal(canonicalBase64('QQ=='), true);
    assert.equal(canonicalBase64('QR=='), false);
    assert.equal(canonicalBase64('QUI='), true);
    assert.equal(canonicalBase64('QUJ='), false);
    assert.equal(canonicalBase64('QUJD'), true);
    assert.equal(canonicalBase64('QUJ'), false);
    assert.equal(canonicalBase64('QU=J'), false);
    assert.equal(canonicalBase64('Q==='), false);
    assert.equal(canonicalBase64('===='), false);
    assert.equal(canonicalBase64('QU I'), false);
    assert.equal(canonicalBase64(''), true);
  });
  // An image or a font of megabytes, as Bodies All keeps one: base64 of more
  // than 4.4 million characters, on which a pattern of groups of four ran
  // out of stack.
  const large = randomBytes(8 * 1024 * 1024);
  const largeText = large.toString('base64');
  const largeBlob = await bodyBlob({ text: largeText, encoding: 'base64' }, true);
  check('a base64 body of 8 MiB is a blob too, checked without running out of stack', () => {
    assert.equal(canonicalBase64(largeText), true);
    assert.equal(canonicalBase64(`${largeText.slice(0, -4)}QUJ=`), false);
    assert.equal(canonicalBase64(`${largeText.slice(0, 1000)}*${largeText.slice(1001)}`), false);
    assert.deepEqual([largeBlob?.digest, largeBlob?.bytes, largeBlob?.encoding], [digestOf(large), large.length, 'base64']);
  });
  const none = await Promise.all([bodyBlob(null, false), bodyBlob({}, false), bodyBlob({ text: 5 }, false), bodyBlob('text', false)]);
  check('what is not a body with a text is no blob', () => assert.deepEqual(none, [null, null, null, null]));

  const empty = await sha256(new Uint8Array(0));
  check('sha256 names the digest of no bytes as the protocol does', () =>
    assert.equal(empty, 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'));
}

// --- entries as they are stored -------------------------------------------------
{
  const big = JSON.stringify({ rows: 'r'.repeat(80_000) });
  const raw = randomBytes(100_000);
  const entry = {
    startedDateTime: '2026-10-28T12:00:00.000Z',
    request: {
      method: 'POST',
      url: 'https://blog.example.com/api/upload',
      headers: [],
      bodySize: raw.length,
      postData: { mimeType: 'application/octet-stream', text: raw.toString('base64'), _encoding: 'base64' },
    },
    response: { status: 200, headers: [], content: { size: big.length, mimeType: 'application/json', compression: 10, text: big } },
  };
  const limit = 20_000_000 - BLOB_OP_MARGIN;
  const made = await toReferences(entry, { ...ID, maxOpBytes: limit });
  const tight = await toReferences(entry, { ...ID, maxOpBytes: 80_000 });
  const full = await toReferences(entry, { ...ID, maxOpBytes: limit, room: big.length });
  const twice = await toReferences(
    { ...entry, request: { ...entry.request, postData: { mimeType: 'application/json', text: big } } },
    { ...ID, maxOpBytes: limit },
  );
  const small = { ...entry, request: { method: 'GET', url: 'https://blog.example.com/', headers: [] }, response: { ...entry.response, content: { size: 2, mimeType: 'text/plain', text: 'ok' } } };
  const unchanged = await toReferences(small, { ...ID, maxOpBytes: limit });

  check('a body of 64 KiB or more is stored as a reference, its members but text kept', () => {
    assert.deepEqual(made.entry.response.content, {
      size: big.length,
      mimeType: 'application/json',
      compression: 10,
      _blob: { digest: digestOf(Buffer.from(big)), bytes: Buffer.byteLength(big) },
    });
    assert.deepEqual(made.entry.request.postData, {
      mimeType: 'application/octet-stream',
      _encoding: 'base64',
      _blob: { digest: digestOf(raw), bytes: raw.length },
    });
    assert.equal(referenceDigest(made.entry.response.content), digestOf(Buffer.from(big)));
    assert.deepEqual(
      made.blobs.map((b) => [b.digest, b.encoding]),
      [
        [digestOf(Buffer.from(big)), 'text'],
        [digestOf(raw), 'base64'],
      ],
    );
  });
  check('the entry given is not changed, and one with no large body is given back as it is', () => {
    assert.equal(entry.response.content.text, big);
    assert.equal(unchanged.entry, small);
    assert.deepEqual(unchanged.blobs, []);
  });
  check('a body whose op would not fit the server is left out, too large for the server, not made a blob', () => {
    assert.deepEqual(tight.entry.response.content, { size: big.length, mimeType: 'application/json', compression: 10, _bodySkipped: 'too-large-for-server' });
    assert.deepEqual(tight.entry.request.postData, { mimeType: 'application/octet-stream', text: '', _bodySkipped: 'too-large-for-server' });
    assert.deepEqual(tight.blobs, []);
  });
  check('a body the local queue has no room for is left out, the queue full', () => {
    assert.ok(referenceDigest(full.entry.response.content));
    assert.equal(full.entry.request.postData._bodySkipped, 'queue-full');
    assert.equal(full.blobs.length, 1);
  });
  const asked = [];
  const heldFull = await toReferences(entry, { ...ID, maxOpBytes: limit, room: 0, kept: async (digest) => (asked.push(digest), digest === digestOf(Buffer.from(big)) ? 'payload' : null) });
  const roomy = [];
  await toReferences(entry, { ...ID, maxOpBytes: limit, kept: async (digest) => (roomy.push(digest), null) });
  const onServer = await toReferences(entry, { ...ID, maxOpBytes: limit, room: 0, kept: async () => 'server' });
  check('with no room left, a body whose blob the capture holds already is referred to, and kept() is asked only then', () => {
    assert.equal(referenceDigest(heldFull.entry.response.content), digestOf(Buffer.from(big)));
    assert.equal(heldFull.entry.request.postData._bodySkipped, 'queue-full');
    assert.deepEqual(heldFull.blobs.map((b) => b.digest), [digestOf(Buffer.from(big))]);
    assert.deepEqual([asked, roomy], [[digestOf(Buffer.from(big)), digestOf(raw)], []]);
  });
  check('but one whose blob only the server has is left out: its payload would come back into the queue', () => {
    assert.deepEqual([onServer.entry.response.content._bodySkipped, onServer.entry.request.postData._bodySkipped], ['queue-full', 'queue-full']);
  });

  {
    // A server on Vercel takes 4,000,000 bytes a request. A JSON body of
    // 3,000,000 bytes fetched as application/json is a blob of text, whose
    // op fits; the same file downloaded as application/octet-stream is the
    // same blob, whose op in base64 would not. That body is left out, too
    // large for the server, unless the capture holds the blob or its server
    // has it, when a reference costs no upload: the blob's own payload, or
    // none, goes. One the server has takes its room in the queue, its
    // payload coming back (see countUses() in store.js).
    const vercel = 4_000_000 - BLOB_OP_MARGIN;
    const text = JSON.stringify({ data: 'q'.repeat(3_000_000 - 11) });
    const digest = digestOf(Buffer.from(text));
    const base64 = Buffer.from(text).toString('base64');
    const response = (content) => ({ request: { method: 'GET', url: 'https://blog.example.com/a.json', headers: [] }, response: { status: 200, content: { size: text.length, ...content } } });
    const asText = await toReferences(response({ mimeType: 'application/json', text }), { ...ID, maxOpBytes: vercel });
    const download = response({ mimeType: 'application/octet-stream', encoding: 'base64', text: base64 });
    const outcomes = [];
    for (const [kept, room] of [['payload', Infinity], ['server', Infinity], [null, Infinity], ['payload', 0], ['server', 0]]) {
      const askedOf = [];
      const made = await toReferences(download, { ...ID, maxOpBytes: vercel, room, kept: async (d) => (askedOf.push(d), d === digest ? kept : null) });
      const content = made.entry.response.content;
      outcomes.push([kept, room, referenceDigest(content) === digest ? 'reference' : content._bodySkipped, made.blobs.map((b) => b.encoding), askedOf.length]);
    }
    check('a body whose op would not fit the server is referred to when the capture holds its blob, or its server has it, as the same bytes in text', () => {
      assert.ok(blobOpBytes({ ...ID, ...asText.blobs[0] }) <= vercel && blobOpBytes({ ...ID, digest, bytes: text.length, encoding: 'base64', payload: base64 }) > vercel);
      assert.equal(referenceDigest(asText.entry.response.content), digest);
      assert.deepEqual(outcomes, [
        ['payload', Infinity, 'reference', ['base64'], 1],
        ['server', Infinity, 'reference', ['base64'], 1],
        [null, Infinity, 'too-large-for-server', [], 1],
        ['payload', 0, 'reference', ['base64'], 1],
        ['server', 0, 'queue-full', [], 1],
      ]);
    });
  }
  check('the same body sent and answered is one blob, referred to from both', () => {
    assert.equal(twice.blobs.length, 1);
    assert.equal(referenceDigest(twice.entry.request.postData), referenceDigest(twice.entry.response.content));
  });

  const reasons = new Map([[digestOf(raw), 'blob-rejected']]);
  const rejected = withoutBlobs(made.entry, reasons);
  check('a body whose blob the server refused is left out of its entry, and the other kept', () => {
    assert.deepEqual(rejected.request.postData, { mimeType: 'application/octet-stream', text: '', _bodySkipped: 'blob-rejected' });
    assert.equal(rejected.response.content, made.entry.response.content);
    assert.equal(withoutBlobs(made.entry, new Map()), made.entry);
  });

  const back = inlined(
    made.entry,
    new Map([
      [digestOf(Buffer.from(big)), { text: big, encoding: 'text' }],
      [digestOf(raw), { text: raw.toString('base64'), encoding: 'base64' }],
    ]),
  );
  const missing = inlined(made.entry, new Map([[digestOf(Buffer.from(big)), { text: big, encoding: 'text' }]]));
  check('inline again, an entry is what it was before its bodies became blobs, without _blob', () => {
    assert.deepEqual(back, entry);
    assert.equal(JSON.stringify(back).includes('_blob'), false);
    assert.equal(inlined(small, new Map()), small);
  });
  check('a body whose blob this browser does not hold is marked _blobMissing, as a server marks one', () =>
    assert.deepEqual(missing.request.postData, { mimeType: 'application/octet-stream', _encoding: 'base64', _blobMissing: true }));
  // One entry whose request sends the same bytes as text that its response
  // gives back in base64, as an echo served as application/octet-stream:
  // one blob, kept as the response's base64, the body hashed first, which
  // the request's text is made from, as a server writes back each.
  const echo = `\ufeff${big}é😀`;
  const echoed = await toReferences(
    {
      ...entry,
      request: { ...entry.request, postData: { mimeType: 'application/json', text: echo } },
      response: { ...entry.response, content: { size: Buffer.byteLength(echo), mimeType: 'application/octet-stream', encoding: 'base64', text: Buffer.from(echo).toString('base64') } },
    },
    { ...ID, maxOpBytes: limit },
  );
  const [echoBlob] = echoed.blobs;
  const echoBack = inlined(echoed.entry, new Map([[echoBlob.digest, { text: echoBlob.payload, encoding: echoBlob.encoding }]]));
  check('a body of text and one in base64 of the same bytes are one blob, and each is put back as it is encoded', () => {
    assert.deepEqual([echoed.blobs.length, echoBlob.encoding], [1, 'base64']);
    assert.equal(referenceDigest(echoed.entry.request.postData), echoBlob.digest);
    assert.equal(echoBack.request.postData.text, echo);
    assert.deepEqual([echoBack.response.content.text, echoBack.response.content.encoding], [Buffer.from(echo).toString('base64'), 'base64']);
  });
  check('payloadFor makes base64 of a blob stored as text, and text of one stored as base64, a byte order mark kept', () => {
    const bytes = Buffer.from(echo);
    assert.equal(payloadFor({ text: echo, encoding: 'text' }, true), bytes.toString('base64'));
    assert.equal(payloadFor({ text: bytes.toString('base64'), encoding: 'base64' }, false), echo);
    assert.equal(payloadFor({ text: echo, encoding: 'text' }, false), echo);
    // Of every length modulo 3, around the pieces it is encoded in.
    for (const n of [24_575, 24_576, 24_577, 49_153]) {
      const text = 'a'.repeat(n);
      assert.equal(payloadFor({ text, encoding: 'text' }, true), Buffer.from(text).toString('base64'));
    }
    assert.equal(payloadFor(null, true), null);
    assert.equal(payloadFor({ text: null, encoding: 'text' }, false), null);
  });
  check('skippedBody leaves a body out as fitEntry does', () => {
    assert.deepEqual(skippedBody('content', { size: 1, mimeType: 'x', text: 'a', encoding: 'base64' }, 'too-large-for-server'), {
      size: 1,
      mimeType: 'x',
      _bodySkipped: 'too-large-for-server',
    });
  });
}

// --- references, as a server counts them ---------------------------------------------------------------
{
  const d = (n) => `sha256:${String(n).repeat(64)}`;
  const ref = (n, bytes = 70_000) => ({ _blob: { digest: d(n), bytes } });
  const entries = [
    { request: { postData: ref(1) }, response: { content: ref(2) } },
    { request: {}, response: { content: ref(2) } },
    // Not references: a text beside the _blob, even an empty one; a
    // malformed digest or length; a _blob elsewhere.
    { response: { content: { ...ref(3), text: '' } } },
    { response: { content: { _blob: { digest: 'sha256:ABC', bytes: 1 } } } },
    { response: { content: { _blob: { digest: d(4), bytes: -1 } } } },
    { _blob: { digest: d(5), bytes: 1 }, response: {} },
    null,
  ];
  const events = [{ detail: { shot: ref(6), nested: [{ part: ref(7) }], also: { ...ref(8), text: null } } }, { detail: ref(9) }, { kind: 'x', _blob: ref(5)._blob }];
  check('references are counted where the server counts them, each digest once', () => {
    assert.deepEqual([...referencesOf(entries)].sort(), [d(1), d(2)]);
    assert.deepEqual([...referencesOf(entries, events)].sort(), [d(1), d(2), d(6), d(7), d(9)]);
    assert.equal(referencesOf([]).size, 0);
  });
}

// --- have, and uploads without it ---------------------------------------------------------
check("a body is asked about with have; a screenshot's or a document's blob, which rarely recurs, is uploaded without", () => {
  const plan = blobPlan([
    { digest: 'a', state: 'pending', have: true },
    { digest: 'b', state: 'present', have: true },
    { digest: 'c', state: 'pending', have: false },
    { digest: 'd', state: 'present', have: false },
    { digest: 'e', state: 'pending' },
    undefined,
    { digest: 'f', state: 'rejected', reason: 'too-large-for-server', have: true },
    { digest: 'g', state: 'rejected', have: false },
  ]);
  assert.deepEqual(plan, {
    ask: ['a', 'e'],
    upload: ['c'],
    refused: new Map([
      ['f', 'too-large-for-server'],
      ['g', 'blob-rejected'],
    ]),
  });
});
// --- snapshots -------------------------------------------------------------------
{
  const css = { request: { method: 'GET', url: 'https://blog.example.com/a.css' }, response: { status: 200, content: { size: 9, mimeType: 'text/css', text: 'a{color:0}' } } };
  const png = { request: { method: 'GET', url: 'https://blog.example.com/i.png' }, response: { status: 200, content: { size: 2, mimeType: 'image/png', encoding: 'base64', text: 'AAE=' } } };
  const empty = { request: { method: 'GET', url: 'https://blog.example.com/e.css' }, response: { status: 200, content: { size: 0, mimeType: 'text/css', text: '' } } };
  const asset = () => true;
  const small = await toReferences(css, { ...ID, maxOpBytes: 1_000_000, large: false, asset });
  const image = await toReferences(png, { ...ID, maxOpBytes: 1_000_000, large: false, asset });
  const none = await toReferences(empty, { ...ID, maxOpBytes: 1_000_000, large: false, asset });
  const notAsset = await toReferences(css, { ...ID, maxOpBytes: 1_000_000, large: false });
  const big = { request: { method: 'POST', url: 'https://blog.example.com/api', postData: { mimeType: 'text/plain', text: 'x'.repeat(BLOB_MIN_BYTES) } }, response: { status: 200, content: { size: 1, mimeType: 'text/plain', text: 'y'.repeat(BLOB_MIN_BYTES) } } };
  const capped = await toReferences(big, { ...ID, maxOpBytes: 1_000_000, large: false, asset: () => false });
  check("with snapshots on, an asset's response body is a blob at any size, an empty one none, and without `large` no other body is one", () => {
    assert.deepEqual(small.entry.response.content, { size: 9, mimeType: 'text/css', _blob: { digest: digestOf(Buffer.from('a{color:0}')), bytes: 10 } });
    assert.deepEqual(image.entry.response.content._blob, { digest: digestOf(Buffer.from([0, 1])), bytes: 2 });
    assert.equal(image.blobs[0].encoding, 'base64');
    assert.equal(none.entry, empty);
    assert.equal(notAsset.entry, css);
    assert.equal(capped.entry, big);
  });
}
{
  const event = {
    id: 'q7m2xa.33',
    kind: 'snapshot',
    detail: {
      doc: { mimeType: 'text/html', _blob: { digest: `sha256:${'1'.repeat(64)}`, bytes: 10 } },
      frames: [{ path: [0], doc: { mimeType: 'text/html', _blob: { digest: `sha256:${'2'.repeat(64)}`, bytes: 5 } } }],
      resources: [{ url: 'https://blog.example.com/a.css', mimeType: 'text/css', _blob: { digest: `sha256:${'3'.repeat(64)}`, bytes: 3 } }],
    },
  };
  const one = withoutEventBlobs(event, new Map([[`sha256:${'2'.repeat(64)}`, 'blob-rejected']]));
  const all = withoutEventBlobs(event, null);
  check("an event's references the server refused are left out, saying why, and the rest kept; for a server without blobs, every one", () => {
    assert.deepEqual(one.detail.frames[0].doc, { mimeType: 'text/html', _blobSkipped: 'blob-rejected' });
    assert.equal(one.detail.doc, event.detail.doc);
    assert.equal(one.detail.resources, event.detail.resources);
    assert.equal(referencesOf([], [all]).size, 0);
    assert.equal(all.detail.resources[0]._blobSkipped, 'server-unsupported');
    assert.equal(event.detail.frames[0].doc._blob.bytes, 5, 'the event itself is unchanged');
    assert.equal(withoutEventBlobs(event, new Map()), event);
    assert.equal(withoutEventBlobs({ kind: 'click' }, null).kind, 'click');
  });
}
check('a batch refers to at most 64 MiB of blobs the server may lack', () => {
  assert.equal(BATCH_BLOB_BYTES, 64 * 1024 * 1024);
});

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
