// What the web UI's entry panel shows of a request (app/captures/entry-view.ts):
// how many of a live channel's entries it reads, and what it cuts of what
// they hold, so that a socket left open for an hour, or an imported HAR
// whose entries do not join, is a bounded amount of work and of text.
//
//   node lib/tests/entry-view.test.mjs
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`entry view: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const view = await import('../../app/captures/entry-view.ts');
const { joinChannel } = await import('../../cli/lib/normalise.mjs');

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

const { BODY_LIMIT, ENTRIES_READ, FRAMES_SHOWN, FRAME_LIMIT } = view;
const T = Date.UTC(2026, 9, 27, 9, 0, 0);
const at = (ms) => new Date(T + ms).toISOString();

/** A socket of `segments` segments after its handshake, each of `frames` frames of `bytes` characters. */
function socket(segments, frames, bytes) {
  const base = { _requestId: 'R1', _tabId: 3, _resourceType: 'WebSocket', request: { method: 'GET', url: 'wss://blog.example.com/live' } };
  const out = [{ ...base, _segment: 0, startedDateTime: at(0), time: 5, response: { status: 101, content: { size: 0, text: '' } } }];
  for (let s = 1; s <= segments; s++) {
    out.push({
      ...base,
      _segment: s,
      startedDateTime: at(s * 10_000),
      time: 10_000,
      response: { status: 101 },
      _webSocketMessages: Array.from({ length: frames }, (_, i) => ({ type: i % 2 ? 'receive' : 'send', time: (T + s * 10_000 + i) / 1000, opcode: 1, data: `${s}:${i}:`.padEnd(bytes, 'x') })),
    });
  }
  return out;
}
const sizeOf = (value) => JSON.stringify(value).length;

check('a channel of hundreds of segments is read by its first entries only, and says how many it left', () => {
  const rows = Array.from({ length: 361 }, (_, i) => 40 + i);
  const plan = view.entryReads(rows);
  assert.equal(plan.read.length, ENTRIES_READ);
  assert.deepEqual(plan.read, rows.slice(0, ENTRIES_READ));
  assert.equal(plan.left, 361 - ENTRIES_READ);
  assert.ok(ENTRIES_READ >= 2 && ENTRIES_READ <= 50, String(ENTRIES_READ));
  assert.deepEqual(view.entryReads([7]), { read: [7], left: 0 });
});

check("a joined channel's frames are cut to the first FRAMES_SHOWN, each frame's data to FRAME_LIMIT, and the rest counted", () => {
  const entries = socket(ENTRIES_READ - 1, 300, 5_000);
  const joined = joinChannel(entries);
  const before = JSON.stringify(joined);
  const trimmed = view.trimEntry(joined);
  const frames = trimmed.value._webSocketMessages;
  assert.equal(frames.length, FRAMES_SHOWN + 1, `${frames.length} items`);
  assert.equal(frames.at(-1), `… ${((ENTRIES_READ - 1) * 300 - FRAMES_SHOWN).toLocaleString('en-US')} more frames`);
  for (const frame of frames.slice(0, -1)) assert.ok(frame.data.length <= FRAME_LIMIT + 40, `${frame.data.length} characters`);
  assert.ok(frames[0].data.startsWith('1:0:') && frames[0].data.endsWith(`… [${(5_000 - FRAME_LIMIT).toLocaleString('en-US')} more characters]`), frames[0].data.slice(-60));
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.framesLeft, (ENTRIES_READ - 1) * 300 - FRAMES_SHOWN);
  // What is drawn is bounded, whatever the channel held.
  assert.ok(sizeOf(trimmed.value) < 1_000_000, `${sizeOf(trimmed.value)} characters drawn of ${before.length}`);
  assert.equal(JSON.stringify(joined), before, 'the entry read is left as it was');
});

check("an event stream's messages are cut as a socket's frames are", () => {
  const entry = { _eventSourceMessages: Array.from({ length: FRAMES_SHOWN + 3 }, (_, i) => ({ time: i, eventName: 'tick', data: 'y'.repeat(FRAME_LIMIT + 1) })) };
  const trimmed = view.trimEntry(entry);
  assert.equal(trimmed.value._eventSourceMessages.length, FRAMES_SHOWN + 1);
  assert.equal(trimmed.value._eventSourceMessages.at(-1), '… 3 more frames');
  assert.equal(trimmed.framesLeft, 3);
  assert.ok(trimmed.value._eventSourceMessages[0].data.length < FRAME_LIMIT + 40);
});

check('entries that do not join, as an imported HAR can hold, are each cut as one entry is', () => {
  const big = 'z'.repeat(BODY_LIMIT * 3);
  const entries = [
    { request: { postData: { text: big } }, response: { content: { text: big } } },
    { response: { content: { text: 'small' } }, _webSocketMessages: Array.from({ length: FRAMES_SHOWN * 2 }, () => ({ data: big })) },
  ];
  const trimmed = view.trimEntry(entries);
  assert.ok(Array.isArray(trimmed.value));
  assert.ok(trimmed.value[0].request.postData.text.length < BODY_LIMIT + 60);
  assert.ok(trimmed.value[0].response.content.text.length < BODY_LIMIT + 60);
  assert.equal(trimmed.value[1].response.content.text, 'small');
  assert.equal(trimmed.value[1]._webSocketMessages.length, FRAMES_SHOWN + 1);
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.framesLeft, FRAMES_SHOWN);
  assert.ok(sizeOf(trimmed.value) < 1_000_000, `${sizeOf(trimmed.value)} characters`);
  assert.equal(entries[0].request.postData.text.length, big.length, 'the entries read are left as they were');
});

check('a body over BODY_LIMIT is cut and says by how much; one within it, and an entry without bodies, are as they were', () => {
  const trimmed = view.trimEntry({ response: { content: { text: 'a'.repeat(BODY_LIMIT + 5) } } });
  assert.equal(trimmed.value.response.content.text, `${'a'.repeat(BODY_LIMIT)}… [5 more characters]`);
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.framesLeft, 0);
  const small = { request: { postData: { text: 'b' } }, response: { content: { text: 'c' } } };
  assert.deepEqual(view.trimEntry(small), { value: small, truncated: false, framesLeft: 0 });
  assert.deepEqual(view.trimEntry(null), { value: null, truncated: false, framesLeft: 0 });
});

check('the JSON drawn writes out what reorders or breaks a line, as \\u escapes JSON reads back, and stays the same JSON', () => {
  const hostile = ['\u202e', '\u202a', '\u2066', '\u2069', '\u200f', '\u061c', '\ufeff', '\u2028', '\u2029', '\u0085', '\u009b', '\u001b'];
  const entry = { response: { content: { text: `x${hostile.join('y')}z` } }, ['k\u202e']: 'gnp.exe\u202e', _webSocketMessages: [{ data: '\u202eemarf' }] };
  const text = view.entryText(entry);
  for (const c of hostile) assert.ok(!text.includes(c), `U+${c.codePointAt(0).toString(16)} drawn as itself`);
  assert.ok(text.includes('\\u202eemarf') && text.includes('"k\\u202e": "gnp.exe\\u202e"'), text);
  assert.deepEqual(JSON.parse(text), entry);
  // Laid out as JSON.stringify lays it out: its own line breaks kept.
  assert.equal(view.entryText({ a: [1, 'é ü 漢字 🙂'] }), JSON.stringify({ a: [1, 'é ü 漢字 🙂'] }, null, 2));
});

console.log('entry view');
console.log(results.join('\n'));
