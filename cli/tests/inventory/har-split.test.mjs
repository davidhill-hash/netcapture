// The incremental HAR splitter (cli/inventory/har-split.mjs): a HAR read a
// piece at a time, cut anywhere, gives each of its entries, pages and
// events, parsed, and its other log members, as JSON.parse() would; strings
// that hold brackets, braces and escaped quotes do not confuse it; a HAR
// that ends early, or is not one, is an error, which says where and never
// quotes what it could not read; a member too large to keep is passed
// over; with items: false, the elements of the split arrays are read past.
//
//   node cli/tests/inventory/har-split.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { createHarSplitter, harItems } from '../../inventory/har-split.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') throw new Error('check bodies must be synchronous');
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

/** Every item of `text` split into pieces of `size` characters. */
function split(text, size, options) {
  const splitter = createHarSplitter(options);
  const items = [];
  for (let i = 0; i < text.length; i += size) items.push(...splitter.write(text.slice(i, i + size)));
  items.push(...splitter.end());
  return items;
}

const tricky = {
  log: {
    version: '1.2',
    creator: { name: 'x', version: '1' },
    pages: [{ id: 'p1', title: 'a "quoted" ] } [ { title' }],
    entries: [
      { request: { url: 'https://example.com/?q=]}' }, response: { content: { text: '{"a":"\\"]}","b":[1,{}]}' } } },
      { request: { url: 'https://example.com/ ' }, nested: [[[]], {}, ''], escaped: '\\\\' },
      {},
    ],
    _capture: { id: 'c', policy: { v: 1 } },
    _events: [{ kind: 'navigate', url: 'https://example.com/' }, { kind: 'click', name: '\\"}' }],
  },
};
const text = JSON.stringify(tricky, null, 2);

const of = (items, kind) => items.filter((i) => i.kind === kind).map((i) => i.value);

for (const size of [1, 2, 3, 7, 64, text.length]) {
  const items = split(text, size);
  check(`cut every ${size} characters, it gives every entry, page and event as JSON.parse does`, () => {
    assert.deepEqual(of(items, 'entry'), tricky.log.entries);
    assert.deepEqual(of(items, 'page'), tricky.log.pages);
    assert.deepEqual(of(items, 'event'), tricky.log._events);
    assert.deepEqual(
      items.filter((i) => i.kind === 'entry').map((i) => i.n),
      [0, 1, 2],
    );
  });
  check(`cut every ${size} characters, it gives the other log members by name`, () => {
    const members = Object.fromEntries(items.filter((i) => i.kind === 'member').map((i) => [i.name, i.value]));
    assert.deepEqual(members, { version: '1.2', creator: tricky.log.creator, _capture: tricky.log._capture });
  });
}

check('with items: false, the entries, pages and events are read past, counted, and the other members given as before', () => {
  for (const size of [1, 7, text.length]) {
    const items = split(text, size, { items: false });
    assert.deepEqual(
      items.filter((i) => i.kind !== 'member').map((i) => [i.kind, i.n, i.skipped, i.value]),
      [['page', 0, true, undefined], ['entry', 0, true, undefined], ['entry', 1, true, undefined], ['entry', 2, true, undefined], ['event', 0, true, undefined], ['event', 1, true, undefined]],
    );
    assert.deepEqual(Object.fromEntries(items.filter((i) => i.kind === 'member').map((i) => [i.name, i.value])), { version: '1.2', creator: tricky.log.creator, _capture: tricky.log._capture });
  }
});

check('a HAR with no whitespace splits the same', () => {
  const items = split(JSON.stringify(tricky), 5);
  assert.deepEqual(of(items, 'entry'), tricky.log.entries);
});

check('a member larger than memberMax is passed over, and named', () => {
  const big = { log: { _capture: { label: 'x'.repeat(200) }, entries: [{ a: 1 }] } };
  const items = split(JSON.stringify(big), 9, { memberMax: 100 });
  assert.deepEqual(items.find((i) => i.kind === 'member'), { kind: 'member', name: '_capture', value: undefined, skipped: true });
  assert.deepEqual(of(items, 'entry'), [{ a: 1 }]);
});

check('an empty log gives nothing, and no error', () => {
  assert.deepEqual(split('{"log":{"entries":[],"pages":[]}}', 4), []);
});

check('a HAR that ends early is an error', () => {
  assert.throws(() => split(text.slice(0, text.length - 10), 50), /ends before/);
});

check('what is not a HAR is an error', () => {
  assert.throws(() => split('[1,2]', 1), /not a HAR/);
  assert.throws(() => split('{"log":{"entries":[{"a":}]}}', 3), /not a HAR/);
  assert.throws(() => split('{"log":{"entries":[{"a":1}]}} trailing', 3), /not a HAR/);
});

check('an error says where what is not JSON is, and never quotes a control character or a bidi override', () => {
  // Raw, as a page or a server can send them; and as JSON escapes, which a member's name decodes.
  const evil = '\u001b]0;pwned\u0007‮';
  const escaped = '\\u001b]0;pwned\\u0007\\u202e';
  const message = (text) => {
    try {
      split(text, 7);
    } catch (err) {
      return err.message;
    }
    throw new Error('no error');
  };
  const messages = [
    message(`{"log":{"entries":[{"a":1},{"x": ${evil}}]}}`),
    message(`{"log":{"version": ${evil}}}`),
    message(`{"log":{"v${escaped}": ${evil}}}`),
    message(`{"log":{"a${evil}":1}}`),
    message(`{"log":{${evil}}}`),
  ];
  assert.deepEqual(messages, [
    'not a HAR: entry 1, at character 27, is not JSON',
    'not a HAR: its member "version", at character 19, is not JSON',
    'not a HAR: its member "v\\u001b]0;pwned\\u0007\\u202e", at character 39, is not JSON',
    'not a HAR: a key ending at character 21 is not JSON',
    'not a HAR: a key expected at character 8, not "\\u001b"',
  ]);
  for (const text of messages) assert.ok(!/[\u0000-\u001f\u007f-\u009f‮]/.test(text), text);
});

const fixture = fileURLToPath(new URL('../fixtures/acme-shop-light.har', import.meta.url));
const har = JSON.parse(readFileSync(fixture, 'utf8'));
const streamed = [];
for await (const item of harItems(Readable.from((function* () {
  const bytes = readFileSync(fixture);
  // Pieces that cut UTF-8 sequences in two, as a network read can.
  for (let i = 0; i < bytes.length; i += 4093) yield bytes.subarray(i, i + 4093);
})()))) streamed.push(item);
check('a recorded capture streamed as bytes gives its entries, pages and events, a character cut in two included', () => {
  assert.deepEqual(of(streamed, 'entry'), har.log.entries);
  assert.deepEqual(of(streamed, 'page'), har.log.pages);
  assert.deepEqual(of(streamed, 'event'), har.log._events);
});

console.log('har-split');
console.log(results.join('\n'));
