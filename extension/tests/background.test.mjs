// The recorder's upload path in background.js, end to end: the real worker and
// store modules against stand-ins for chrome.*, IndexedDB and a netcapture
// server. No tabs exist, so entries are queued straight into the store, as
// capture.js would after recording them.
//
//   node extension/tests/background.test.mjs

import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';

import { installFakeIndexedDB } from './fake-indexeddb.mjs';

installFakeIndexedDB();

// --- chrome.*, only what background.js calls --------------------------------
const listeners = {};
const event = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
const storage = {};
globalThis.chrome = {
  runtime: {
    lastError: undefined,
    onConnect: event('connect'),
    onMessage: event('message'),
    getManifest: () => ({ version: '0.0.0-test' }),
  },
  storage: {
    local: {
      get: async (defaults) => ({ ...defaults, ...structuredClone(storage) }),
      set: async (values) => void Object.assign(storage, structuredClone(values)),
    },
  },
  action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
  offscreen: { hasDocument: async () => false, createDocument: async () => {}, closeDocument: async () => {} },
  alarms: { create: async () => {}, clear: async () => true, onAlarm: event('alarm') },
  tabs: {
    query: async () => [],
    get: async () => null,
    onCreated: event('tabCreated'),
    onUpdated: event('tabUpdated'),
    onRemoved: event('tabRemoved'),
  },
  debugger: {
    attach: (_target, _version, done) => done(),
    detach: (_target, done) => done(),
    sendCommand: (_target, _method, _params, done) => done({}),
    onEvent: event('debuggerEvent'),
    onDetach: event('debuggerDetach'),
  },
  downloads: { download: async () => 1 },
};

// --- a netcapture server ------------------------------------------------------
const server = { up: true, maxChunkBytes: 20_000_000, posts: [] };
globalThis.fetch = async (_url, init = {}) => {
  if ((init.method || 'GET') === 'GET') return Response.json({ protocol: 1, maxChunkBytes: server.maxChunkBytes });
  if (!server.up) return new Response('unavailable', { status: 503 });
  // The limit applies after decompression, as on a real server.
  const text = gunzipSync(Buffer.from(init.body)).toString();
  if (Buffer.byteLength(text) > server.maxChunkBytes) {
    return Response.json({ error: 'chunk too large', maxChunkBytes: server.maxChunkBytes }, { status: 413 });
  }
  server.posts.push(JSON.parse(text));
  return Response.json({ ok: true });
};
const chunks = (captureId) => server.posts.filter((p) => p.op === 'chunk' && p.captureId === captureId);

Object.assign(storage, { serverBase: 'https://netcapture.example.test', ingestSecret: 'test-secret', uploadEnabled: true });

const store = await import('../store.js');
await import('../background.js');
const send = (msg) => new Promise((resolve) => listeners.message(msg, {}, resolve));

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the worker, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the worker before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const entry = (path) => ({
  startedDateTime: '2026-10-14T00:00:00.000Z',
  request: { method: 'GET', url: `https://example.com/${path}`, headers: [] },
  response: { status: 200, headers: [], content: { size: 0, mimeType: 'text/plain' } },
});

// --- an entry larger than the server accepts --------------------------------
{
  server.maxChunkBytes = 200_000;
  const capture = await send({ type: 'start', label: 'socket', project: 'acme-shop' });
  // A socket left open for a while: 70 frames of 64,000 characters.
  await store.appendEntry({
    ...entry('socket'),
    _resourceType: 'WebSocket',
    _webSocketMessages: Array.from({ length: 70 }, (_, i) => ({ type: 'receive', time: i, opcode: 1, data: 'x'.repeat(64_000) })),
  });
  await store.appendEntry(entry('after-1'));
  await store.appendEntry(entry('after-2'));
  const refused = await send({ type: 'flush' });
  await send({ type: 'flush' });
  const sent = chunks(capture.captureId).flatMap((c) => c.entries);
  const queued = (await store.counts()).entries;
  await send({ type: 'stop' });

  check('the first attempt is refused as too large', () => assert.match(refused.lastError || '', /too large/));
  check('an entry over the limit does not hold up the queue behind it', () => {
    assert.deepEqual(sent.map((e) => e.request.url.split('/').pop()), ['socket', 'after-1', 'after-2']);
    assert.equal(queued, 0);
  });
  check('it is uploaded without the frames that did not fit', () => {
    const socket = sent[0];
    assert.ok(socket._webSocketMessages.length > 0 && socket._webSocketMessages.length < 70);
    assert.equal(socket._webSocketMessagesDropped, 70 - socket._webSocketMessages.length);
  });
  server.maxChunkBytes = 20_000_000;
}

console.log('background');
console.log(results.join('\n'));
