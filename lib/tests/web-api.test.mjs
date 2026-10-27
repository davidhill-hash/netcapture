// How the web UI calls the API (app/captures/api.ts): the secret in its
// header on every call, with the caller's own headers kept beside it, and
// what a failure becomes.
//
//   node lib/tests/web-api.test.mjs
//
// fetch is replaced here by one that records what it was given. The
// TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`web api: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { ApiError, aborted, apiFetch, apiJson } = await import('../../app/captures/api.ts');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the calls before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

/** fetch as the browser's, answering `answer(url, init)`, and every call it was given. */
const calls = [];
let answer = () => new Response('{}', { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init) => {
  calls.push({ url, init, headers: new Headers(init?.headers) });
  return answer(url, init);
};
const last = () => calls.at(-1);

const SECRET = 'web-ui-secret';

await apiFetch(SECRET, '/api/captures?view=projects');
check('a call carries the secret in its header', () => {
  assert.equal(last().url, '/api/captures?view=projects');
  assert.equal(last().headers.get('x-netcapture-secret'), SECRET);
});

await apiFetch(SECRET, '/api/captures?id=x&project=acme-shop', { method: 'DELETE', headers: { Accept: 'application/json', 'X-Acme-Trace': 't1' } });
check("the caller's headers are kept beside it, and the rest of what it asked for", () => {
  assert.equal(last().init.method, 'DELETE');
  assert.equal(last().headers.get('accept'), 'application/json');
  assert.equal(last().headers.get('x-acme-trace'), 't1');
  assert.equal(last().headers.get('x-netcapture-secret'), SECRET);
});

await apiFetch(SECRET, '/a', { headers: new Headers({ Range: 'bytes=0-9' }) });
await apiFetch(SECRET, '/b', { headers: [['If-None-Match', '"v1"']] });
check('as a Headers object or as pairs, too', () => {
  assert.equal(calls.at(-2).headers.get('range'), 'bytes=0-9');
  assert.equal(calls.at(-1).headers.get('if-none-match'), '"v1"');
  assert.ok(calls.slice(-2).every((call) => call.headers.get('x-netcapture-secret') === SECRET));
});

const given = new Headers({ 'x-netcapture-secret': 'another', Accept: 'text/plain' });
await apiFetch(SECRET, '/c', { headers: given });
check("a secret header the caller gave is the UI's secret all the same, and the caller's headers are left as they were", () => {
  assert.equal(last().headers.get('x-netcapture-secret'), SECRET);
  assert.equal(given.get('x-netcapture-secret'), 'another');
  assert.equal([...last().headers.keys()].filter((name) => name === 'x-netcapture-secret').length, 1);
});

// --- apiJson ------------------------------------------------------------------
answer = () => new Response(JSON.stringify({ projects: [{ project: 'blog' }] }), { headers: { 'content-type': 'application/json' } });
const read = await apiJson(SECRET, '/api/captures?view=projects');
check('apiJson reads the JSON of a 200', () => assert.deepEqual(read, { projects: [{ project: 'blog' }] }));

/** What apiJson rejects with, or null when it resolves. */
const failure = (init) => apiJson(SECRET, '/x', init).then(() => null, (err) => err);

answer = () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
const refused = await failure();
answer = () => new Response('<html>bad gateway</html>', { status: 502 });
const broken = await failure();
answer = () => Promise.reject(new TypeError('Failed to fetch'));
const unreachable = await failure();
const controller = new AbortController();
controller.abort();
answer = () => Promise.reject(new DOMException('aborted', 'AbortError'));
const cancelled = await failure({ signal: controller.signal });
check("a refusal is an ApiError of its status, with the server's error", () => {
  assert.ok(refused instanceof ApiError);
  assert.equal(refused.status, 401);
  assert.equal(refused.message, 'unauthorized');
});
check('one without an error in JSON says its status', () => {
  assert.ok(broken instanceof ApiError);
  assert.equal(broken.status, 502);
  assert.equal(broken.message, 'failed (502)');
});
check('a server that cannot be reached is an ApiError of status 0', () => {
  assert.ok(unreachable instanceof ApiError);
  assert.equal(unreachable.status, 0);
});
check("an abort is the caller's own, passed through as it is", () => {
  assert.ok(!(cancelled instanceof ApiError) && aborted(cancelled), String(cancelled));
});

// A 200 whose body breaks off, as a server's streamed view does when a read
// fails after its status went out, or that is not JSON.
answer = () => new Response('{"capture":"x","count":3,"events":[{"n":0},', { status: 200, headers: { 'content-type': 'application/json' } });
const cutOff = await failure();
answer = () => new Response('<html>a proxy page</html>', { status: 200 });
const notJson = await failure();
const midway = new AbortController();
answer = () =>
  new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"a":'));
        midway.abort();
        c.error(new DOMException('aborted', 'AbortError'));
      },
    }),
    { status: 200 },
  );
const abortedBody = await failure({ signal: midway.signal });
check('a 200 whose body is cut off, or is not JSON, is an ApiError that says so, not a parse error', () => {
  for (const err of [cutOff, notJson]) {
    assert.ok(err instanceof ApiError, String(err));
    assert.equal(err.status, 200);
    assert.match(err.message, /answer could not be read/);
  }
});
check('and an abort while the body is read is still the caller\'s own', () => assert.ok(!(abortedBody instanceof ApiError) && aborted(abortedBody), String(abortedBody)));

console.log('web api');
console.log(results.join('\n'));
