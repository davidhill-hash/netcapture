// The upload client's part of the protocol's features (extension/upload.js):
// what it learns from the handshake, that a start carries `policy` only to a
// server that lists the policy feature, and a chunk's `events` field.
//
//   node extension/tests/upload.test.mjs
//
// fetch is replaced by a server that answers the handshake as told and
// records every upload.

import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';

const server = {
  /**
   * The handshake's body, null for a server that does not answer it, or a
   * Response it answers with.
   */
  caps: { protocol: 1, maxChunkBytes: 20_000_000 },
  /** Decoded upload bodies, in order. */
  posts: [],
};
globalThis.fetch = async (_url, init = {}) => {
  if ((init.method || 'GET') === 'GET') {
    if (!server.caps) throw new TypeError('fetch failed');
    return server.caps instanceof Response ? server.caps : Response.json(server.caps);
  }
  const body = JSON.parse(gunzipSync(Buffer.from(init.body)).toString());
  server.posts.push(body);
  if (server.reply) return server.reply(body);
  return Response.json({ ok: true });
};

const { Uploader } = await import('../upload.js');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the uploader before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const POLICY = { v: 1, preset: 'network', bodies: 'text', pages: ['blog.example.test'] };
const config = { serverBase: 'https://netcapture.example.test', ingestSecret: 'test-secret', project: 'acme-shop', uploadEnabled: true };
const capture = { captureId: '20261015-120000-policy', label: 'policy', scope: 'all-tabs', bodies: 'text', redacted: false };

/** The start an uploader sends after a handshake with `caps`, with the policy or without one. */
async function startAfter(caps, { withPolicy = true, uploader = new Uploader(config) } = {}) {
  server.caps = caps;
  await uploader.handshake();
  server.posts.length = 0;
  await uploader.start({ ...capture, ...(withPolicy ? { policy: POLICY } : {}) });
  return { uploader, start: server.posts[0] };
}

{
  const { uploader, start } = await startAfter({ protocol: 1, maxChunkBytes: 20_000_000, features: ['policy', 'acme.audit'] });
  check('a server listing the policy feature: the uploader knows its features', () =>
    assert.deepEqual(uploader.features, ['policy', 'acme.audit']));
  check('a server listing the policy feature: the start carries the policy', () => {
    assert.equal(start.op, 'start');
    assert.equal(start.project, 'acme-shop');
    assert.equal(start.captureId, capture.captureId);
    assert.deepEqual(start.policy, POLICY);
  });
  const without = await startAfter({ protocol: 1, features: ['policy'] }, { withPolicy: false });
  check('a start without a policy carries none', () => assert.equal('policy' in without.start, false));
}

for (const [label, caps] of [
  ['a server of 1.0, without features', { protocol: 1, maxChunkBytes: 20_000_000 }],
  ['a server listing other features', { protocol: 1, features: ['acme.audit'] }],
  ['a server with features that is not a list', { protocol: 1, features: 'policy' }],
  ['a server that does not answer the handshake', null],
]) {
  const { uploader, start } = await startAfter(caps);
  check(`${label}: the start carries no policy, and everything else`, () => {
    assert.equal('policy' in start, false);
    assert.deepEqual(start, { op: 'start', project: 'acme-shop', ...capture });
  });
  check(`${label}: the uploader knows of no policy feature`, () => assert.equal(uploader.features.includes('policy'), false));
}

{
  // A server that listed the feature, then did not answer a later
  // handshake: what it said last still holds.
  const uploader = new Uploader(config);
  server.caps = { protocol: 1, features: ['policy'] };
  await uploader.handshake();
  const { start } = await startAfter(null, { uploader });
  check('a handshake that fails keeps the features the last one gave', () => assert.deepEqual(start.policy, POLICY));
}

for (const [label, answer, expected] of [
  ['a 404, from a server without the handshake', () => new Response('Not Found', { status: 404 }), {}],
  ['a page that is not JSON', () => new Response('<h1>Welcome</h1>', { status: 200 }), {}],
  ['JSON that is not an object', () => Response.json(['policy']), {}],
  ['a 503, from a server that cannot serve now', () => new Response('unavailable', { status: 503 }), null],
  ['a 429', () => new Response('slow down', { status: 429 }), null],
  ['no answer at all', () => null, null],
]) {
  // Each after a handshake that listed the policy feature.
  const uploader = new Uploader(config);
  server.caps = { protocol: 1, maxChunkBytes: 4_000_000, features: ['policy'] };
  await uploader.handshake();
  server.caps = answer();
  const caps = await uploader.handshake();
  if (expected) {
    check(`a handshake answered with ${label} has answered, offering nothing`, () => {
      assert.deepEqual(caps, expected);
      assert.deepEqual(uploader.features, []);
      assert.equal(uploader.handshakeError, null);
    });
  } else {
    check(`a handshake answered with ${label} is unanswered, and what the last one said holds`, () => {
      assert.equal(caps, null);
      assert.deepEqual(uploader.features, ['policy']);
      assert.equal(uploader.maxChunkBytes, 4_000_000);
      assert.ok(uploader.handshakeError, 'no reason');
    });
  }
}

{
  // The handshake's viewOrigin: where the server shows snapshots from, when
  // it is not its own origin, which nothing is recorded on either.
  const uploader = new Uploader(config);
  server.caps = { protocol: 1, viewOrigin: 'https://view.example.test' };
  await uploader.handshake();
  const named = uploader.viewOrigin;
  server.caps = { protocol: 1, viewOrigin: 'http://view.example.test:8443' };
  await uploader.handshake();
  const withPort = uploader.viewOrigin;
  const refused = [];
  for (const value of [
    'https://view.example.test/',
    'https://view.example.test/view',
    'https://view.example.test?x=1',
    'https://view.example.test#x',
    'https://u:p@view.example.test',
    'https://VIEW.example.test',
    'ftp://view.example.test',
    'javascript:alert(1)',
    'view.example.test',
    '',
    `https://${'a'.repeat(300)}.example.test`,
    42,
    null,
    ['https://view.example.test'],
    { origin: 'https://view.example.test' },
  ]) {
    server.caps = { protocol: 1, viewOrigin: 'https://view.example.test' };
    await uploader.handshake();
    server.caps = { protocol: 1, viewOrigin: value };
    await uploader.handshake();
    refused.push([value, uploader.viewOrigin]);
  }
  server.caps = { protocol: 1, viewOrigin: 'https://view.example.test' };
  await uploader.handshake();
  server.caps = { protocol: 1 };
  await uploader.handshake();
  const gone = uploader.viewOrigin;
  server.caps = { protocol: 1, viewOrigin: 'https://view.example.test' };
  await uploader.handshake();
  server.caps = null;
  await uploader.handshake();
  const unanswered = uploader.viewOrigin;
  server.caps = new Response('Not Found', { status: 404 });
  await uploader.handshake();
  const noHandshake = uploader.viewOrigin;
  check("a handshake's viewOrigin is kept when it is an http(s) origin written as one, port included", () => {
    assert.equal(named, 'https://view.example.test');
    assert.equal(withPort, 'http://view.example.test:8443');
  });
  check('anything else is no view origin, and no error', () => {
    for (const [value, kept] of refused) assert.equal(kept, null, JSON.stringify(value));
  });
  check('a handshake that names none clears it, as does one from a server without the handshake; one unanswered keeps it', () => {
    assert.equal(gone, null);
    assert.equal(unanswered, 'https://view.example.test');
    assert.equal(noHandshake, null);
  });
}

{
  // Events go in a chunk's events field when given, and only then.
  const uploader = new Uploader(config);
  server.caps = { protocol: 1, maxChunkBytes: 20_000_000, features: ['events'] };
  await uploader.handshake();
  server.posts.length = 0;
  const events = [{ id: 'k3f9qa.1', kind: 'mark', t: 1_789_208_121_004.3, tab: 3, text: 'é' }];
  await uploader.chunk(capture.captureId, 1, [], [], events);
  await uploader.chunk(capture.captureId, 2, [], []);
  check('a chunk carries the events it is given, and none otherwise', () => {
    assert.deepEqual(server.posts[0].events, events);
    assert.equal('events' in server.posts[1], false);
  });
  check("a chunk's overhead counts an events field when it will carry one", () => {
    const bare = uploader.chunkOverhead(capture.captureId, 3);
    assert.equal(uploader.chunkOverhead(capture.captureId, 3, [], []) - bare, ',"events":[]'.length);
    const full = uploader.chunkOverhead(capture.captureId, 3, [], events);
    assert.equal(full, Buffer.byteLength(JSON.stringify(uploader.chunkPayload(capture.captureId, 3, [], [], events))));
  });
}

{
  // A server that stores a chunk and answers 200, whose reply is then cut
  // off as it is read, or is not JSON.
  const uploader = new Uploader(config);
  server.caps = { protocol: 1, maxChunkBytes: 20_000_000, features: ['events'] };
  await uploader.handshake();
  const events = [{ id: 'k3f9qa.1', kind: 'mark', t: 1_789_208_121_004.3, tab: 3 }];
  const cutOff = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true,"seq":1,"entr'));
          controller.error(new Error('connection reset'));
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const outcome = async (promise) => promise.then((reply) => ({ reply }), (err) => ({ err }));
  const results_ = {};
  for (const [label, answer] of [['cut off', cutOff], ['not JSON', () => new Response('<p>ok</p>', { status: 200 })]]) {
    server.reply = answer;
    results_[label] = {
      withEvents: await outcome(uploader.chunk(capture.captureId, 1, [], [], events)),
      without: await outcome(uploader.chunk(capture.captureId, 1, [], [])),
      start: await outcome(uploader.start(capture)),
    };
  }
  server.reply = null;
  for (const [label, got] of Object.entries(results_)) {
    check(`a chunk with events whose reply is ${label} fails, to be sent again`, () => {
      assert.ok(got.withEvents.err, JSON.stringify(got.withEvents.reply));
      assert.match(got.withEvents.err.message, /reply could not be read/);
    });
    check(`a chunk without events, and a start, whose reply is ${label} succeed, as with a server of 1.0`, () => {
      assert.deepEqual(got.without.reply, {});
      assert.deepEqual(got.start.reply, {});
    });
  }
}

// --- the blobs feature's ops ------------------------------------------------------
{
  const uploader = new Uploader(config);
  server.caps = { protocol: 1, maxChunkBytes: 20_000_000, features: ['blobs'] };
  await uploader.handshake();
  server.posts.length = 0;
  const digest = `sha256:${'a'.repeat(64)}`;
  server.reply = (body) => (body.op === 'have' ? Response.json({ ok: true, missing: body.digests }) : Response.json({ ok: true, digest: body.digest, bytes: body.bytes }));
  const have = await uploader.have(capture.captureId, [digest]);
  await uploader.blob(capture.captureId, { digest, bytes: 3, encoding: 'base64', payload: 'AAAA' });
  await uploader.blob(capture.captureId, { digest, bytes: 3, encoding: 'text', payload: 'abc' });
  const [askedHave, asData, asText] = server.posts;
  const outcome = async (promise) => promise.then((reply) => ({ reply }), (err) => ({ err }));
  server.reply = () => Response.json({ error: 'digest mismatch' }, { status: 400 });
  const refused = await outcome(uploader.blob(capture.captureId, { digest, bytes: 3, encoding: 'text', payload: 'abd' }));
  server.reply = () => Response.json({ error: 'too large', maxChunkBytes: 1_000 }, { status: 413 });
  const tooLarge = await outcome(uploader.blob(capture.captureId, { digest, bytes: 3, encoding: 'text', payload: 'abc' }));
  server.reply = () => new Response('<p>ok</p>', { status: 200 });
  const unread = await outcome(uploader.have(capture.captureId, [digest]));
  const unreadRefs = await outcome(uploader.chunk(capture.captureId, 1, [], [], undefined, { refs: 1 }));
  const unreadNone = await outcome(uploader.chunk(capture.captureId, 1, [], [], undefined, { refs: 0 }));
  server.reply = null;
  check('have asks about digests for the capture and project, and gives the reply', () => {
    assert.deepEqual(askedHave, { op: 'have', captureId: capture.captureId, project: 'acme-shop', digests: [digest] });
    assert.deepEqual(have.missing, [digest]);
  });
  check('a blob goes as base64 data or as text, with its digest and length', () => {
    assert.deepEqual(asData, { op: 'blob', captureId: capture.captureId, project: 'acme-shop', digest, bytes: 3, data: 'AAAA' });
    assert.deepEqual(asText, { op: 'blob', captureId: capture.captureId, project: 'acme-shop', digest, bytes: 3, text: 'abc' });
  });
  check("a blob the server refuses fails with the refusal's status, and a 413 as too large, its limit learnt", () => {
    assert.equal(refused.err?.status, 400);
    assert.equal(tooLarge.err?.tooBig, true);
    assert.equal(uploader.maxChunkBytes, 1_000);
  });
  check("a have, or a chunk with references, whose reply cannot be read fails: it says nothing of what the server has", () => {
    assert.match(unread.err?.message ?? '', /reply could not be read/);
    assert.match(unreadRefs.err?.message ?? '', /reply could not be read/);
    assert.deepEqual(unreadNone.reply, {});
  });
}

console.log('upload');
console.log(results.join('\n'));
