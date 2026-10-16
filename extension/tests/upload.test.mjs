// The upload client's part of the protocol's features (extension/upload.js):
// what it learns from the handshake, and that a start carries `policy` only
// to a server that lists the policy feature.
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
  server.posts.push(JSON.parse(gunzipSync(Buffer.from(init.body)).toString()));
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

console.log('upload');
console.log(results.join('\n'));
