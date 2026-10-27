// JSON shapes (cli/inventory/shapes.mjs) and what a digest masks
// (cli/inventory/mask.mjs): shapes merged from many bodies with presence
// counts, required only when always there, enums by quicktype's rule, maps,
// tagged unions, formats, int64, the caps; bodies read through XSSI
// prefixes, JSONP and NDJSON, and JSON sniffed whatever its type; values
// kept as examples only masked and clipped; and hostile keys (__proto__,
// deep nesting) taken as data.
//
//   node cli/tests/inventory/shapes.test.mjs

import assert from 'node:assert/strict';

import { maskedValue } from '../../inventory/mask.mjs';
import { LIMITS, keySet, leafLines, mergeNodes, newNode, observe, observeText, parseBody, schemaOf } from '../../inventory/shapes.mjs';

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

const shapeOf = (...values) => {
  const node = newNode();
  for (const v of values) observe(node, v);
  return node;
};

check('a shape merged from several bodies counts where each member was, and requires only what was always there', () => {
  const node = shapeOf({ order: { id: 1, coupon: null, lines: [{ sku: 'a' }] } }, { order: { id: 2, coupon: { code: 'X' }, lines: [] } }, { order: { id: 3, lines: [{ sku: 'b' }, { sku: 'c' }] } });
  assert.deepEqual(leafLines(node), [
    '$.order.coupon object|null 2/3 (optional)',
    '$.order.coupon.code string 1/1',
    '$.order.id integer 3/3',
    '$.order.lines[] array 0–2',
    '$.order.lines[].sku string 3/3',
  ]);
  const schema = schemaOf(node);
  assert.deepEqual(schema.required, ['order']);
  assert.deepEqual(schema.properties.order.required, ['id', 'lines']);
  assert.deepEqual(schema.properties.order.properties.coupon.type, ['object', 'null']);
  assert.equal(schema.properties.order.properties.lines.items.properties.sku.type, 'string');
});

check('merging two nodes is observing both bodies', () => {
  const a = shapeOf({ x: 1 }, { x: 2, y: 'a' });
  const b = shapeOf({ x: 'z' });
  assert.deepEqual(mergeNodes(a, b), shapeOf({ x: 1 }, { x: 2, y: 'a' }, { x: 'z' }));
  assert.deepEqual(leafLines(mergeNodes(a, b)), ['$.x integer|string 3/3', '$.y string 1/3 (optional)']);
  assert.deepEqual(mergeNodes(newNode(), a), a);
});

check('enums by quicktype: at least 10 values, fewer than their square root distinct', () => {
  const statuses = Array.from({ length: 16 }, (_, i) => ({ status: ['paid', 'shipped', 'new'][i % 3] }));
  const schema = schemaOf(shapeOf(...statuses));
  assert.deepEqual(schema.properties.status.enum, ['new', 'paid', 'shipped']);
  assert.deepEqual(leafLines(shapeOf(...statuses)), ['$.status string (3 values) 16/16']);
  assert.equal(schemaOf(shapeOf(...statuses.slice(0, 9))).properties.status.enum, undefined, 'nine values are too few');
  const names = Array.from({ length: 16 }, (_, i) => ({ name: `name ${i % 5}` }));
  assert.equal(schemaOf(shapeOf(...names)).properties.name.enum, undefined, 'five distinct of 16 is not fewer than 4');
});

check('maps: numeric, uuid or hex keys, or 20 keys of one shape, are a map of their values', () => {
  const prices = shapeOf({ prices: { 101: 1.5, 102: 2, 103: 3.25 } }, { prices: { 104: 9 } });
  assert.deepEqual(schemaOf(prices).properties.prices, { type: 'object', additionalProperties: { type: 'number' } });
  const wide = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, { on: true }]));
  assert.deepEqual(schemaOf(shapeOf({ flags: wide })).properties.flags.additionalProperties.properties.on, { type: 'boolean' });
  assert.deepEqual(leafLines(prices), ['$.prices{} number 4/4']);
});

check('tagged unions: array items told apart by a type, kind, __typename or event of few values', () => {
  const feed = shapeOf({ items: [{ type: 'post', id: 1, title: 'a' }, { type: 'photo', id: 2, url: 'u' }] }, { items: [{ type: 'post', id: 3, title: 'b' }] });
  const items = schemaOf(feed).properties.items.items;
  assert.equal(items.oneOf.length, 2);
  assert.deepEqual(items.oneOf.map((s) => s.properties.type.const), ['photo', 'post']);
  assert.deepEqual(items.oneOf[1].required, ['id', 'title', 'type']);
  assert.deepEqual(items.discriminator, { propertyName: 'type' });
  assert.ok(leafLines(feed).includes('$.items[] (type=post).title string 2/2'), leafLines(feed).join('\n'));
});

check('formats: date-time, date, uuid, email, uri; integers past 2^53 are int64', () => {
  const schema = schemaOf(
    shapeOf({ at: '2026-10-27T14:17:55.418Z', day: '2026-10-27', id: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', email: 'ada@example.com', link: 'https://example.com/x', big: 12345678901234567890 }),
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, v.format ?? null])),
    { at: 'date-time', big: 'int64', day: 'date', email: 'email', id: 'uuid', link: 'uri' },
  );
});

check('the caps: depth, properties and items, each said', () => {
  let deep = 'end';
  for (let i = 0; i < 40; i++) deep = { d: deep };
  const lines = leafLines(shapeOf(deep));
  assert.ok(lines.at(-1).endsWith('(deeper not read)'), lines.at(-1));
  assert.equal(lines.at(-1).split('.d').length - 1, LIMITS.depth);
  const wide = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`key ${String(i).padStart(3, '0')}`, i % 2 ? 'x' : true]));
  const node = shapeOf(wide);
  assert.equal(Object.keys(node.p).length, LIMITS.properties);
  assert.equal(node.pm, true);
  const long = shapeOf({ list: Array.from({ length: 5000 }, (_, i) => i) });
  assert.equal(long.p.list.i.n, LIMITS.items);
  assert.deepEqual(long.p.list.al, [5000, 5000]);
});

check('hostile keys are data: __proto__ and constructor are properties, nothing is polluted', () => {
  const node = shapeOf(JSON.parse('{"__proto__":{"polluted":1},"constructor":{"prototype":2}}'));
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(node.p).sort(), ['__proto__', 'constructor']);
  assert.deepEqual(leafLines(node), ['$.__proto__.polluted integer 1/1', '$.constructor.prototype integer 1/1']);
  const schema = schemaOf(node);
  assert.ok(Object.hasOwn(schema.properties, '__proto__'));
  assert.equal(JSON.parse(JSON.stringify(schema)).properties.__proto__.properties.polluted.type, 'integer');
});

check('bodies: JSON sniffed whatever its type, XSSI prefixes, JSONP, NDJSON; what is not JSON is null', () => {
  assert.deepEqual(parseBody('{"a":1}', 'text/plain'), { format: 'json', values: [{ a: 1 }] });
  assert.deepEqual(parseBody(")]}',\n{\"a\":1}", 'application/json'), { format: 'json', values: [{ a: 1 }] });
  assert.deepEqual(parseBody('for(;;);[1]', 'application/json'), { format: 'json', values: [[1]] });
  assert.deepEqual(parseBody('while(1);{"a":2}', 'text/javascript'), { format: 'json', values: [{ a: 2 }] });
  assert.deepEqual(parseBody('cb_1.done({"a":1});', 'application/javascript'), { format: 'jsonp', values: [{ a: 1 }] });
  assert.deepEqual(parseBody('{"a":1}\n{"a":2}\n', 'application/x-ndjson'), { format: 'ndjson', values: [{ a: 1 }, { a: 2 }] });
  assert.equal(parseBody('<html></html>', 'text/html'), null);
  assert.equal(parseBody('{"a":', 'application/json'), null);
  assert.equal(parseBody(`{"a":"${'x'.repeat(LIMITS.bodyChars)}"}`, 'application/json'), null, 'over 5 MB is not parsed');
  assert.deepEqual(parseBody(Buffer.from('{"b":true}').toString('base64'), 'application/json', 'base64'), { format: 'json', values: [{ b: true }] });
});

check('values kept as examples are masked: credentials by name, tokens, JWTs, card numbers; and clipped', () => {
  assert.deepEqual(maskedValue('password', '', 'hunter22'), { value: '[masked:password]', masked: 'password' });
  assert.deepEqual(maskedValue('number', 'card', '4111111111111111'), { value: '[masked:card]', masked: 'card' });
  assert.deepEqual(maskedValue('note', '', '4242 4242 4242 4242'), { value: '[masked:card]', masked: 'card' });
  assert.deepEqual(maskedValue('order', '', '4242424242424242'), { value: '4242424242424242', masked: null }, 'an order number is not a card');
  assert.deepEqual(maskedValue('x-csrf-token', '', 'csrf-walk-7f3a9c2e'), { value: '[masked:token]', masked: 'token' });
  assert.deepEqual(maskedValue('sessionId', '', 'abc'), { value: '[masked:token]', masked: 'token' });
  assert.deepEqual(maskedValue('data', '', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'), { value: '[masked:token]', masked: 'token' });
  assert.deepEqual(maskedValue('ref', '', '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'), { value: '[masked:token]', masked: 'token' });
  assert.deepEqual(maskedValue('ref', '', 'QWxhZGRpbjpvcGVuIHNlc2FtZQ=='), { value: '[masked:token]', masked: 'token' });
  assert.deepEqual(maskedValue('id', '', 'f47ac10b-58cc-4372-a567-0e02b2c3d479'), { value: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', masked: null }, 'a UUID is an id');
  assert.deepEqual(maskedValue('pw', '', '[masked:password]'), { value: '[masked:password]', masked: 'password' });
  assert.deepEqual(maskedValue('email', '', 'ada@example.com'), { value: 'ada@example.com', masked: null });
  assert.deepEqual(maskedValue('n', '', 7), { value: 7, masked: null });
  const node = shapeOf({ user: { password: 'hunter22', name: 'Ada' } }, { user: { password: 'other', name: `${'y'.repeat(100)}` } });
  assert.deepEqual(node.p.user.p.password.ex, ['[masked:password]']);
  assert.deepEqual(node.p.user.p.password.v, []);
  assert.deepEqual(node.p.user.p.name.ex, ['Ada', `${'y'.repeat(79)}…`]);
  assert.deepEqual(schemaOf(node, { examples: true }).properties.user.properties.password.examples, ['[masked:password]']);
  assert.equal(schemaOf(node).properties.user.properties.password.examples, undefined, 'no examples unless asked for');
});

check('values of a query or a form are typed by what they hold', () => {
  const node = newNode();
  for (const text of ['12', '7', 'true', '1.5', 'abc', '2026-10-27']) observeText(node, text, 'q');
  assert.deepEqual(node.t, { i: 2, b: 1, f: 1, s: 2 });
  assert.equal(schemaOf(observeText(newNode(), '123456789012345678', 'id')).format, 'int64');
});

check('keySet: the keys of a JSON response, two levels down, for siblings to compare', () => {
  assert.deepEqual([...keySet(shapeOf({ order: { id: 1, lines: [] }, ok: true }))].sort(), ['$.ok', '$.order', '$.order.id', '$.order.lines']);
  assert.equal(keySet(shapeOf('text')).size, 0);
});

console.log('shapes');
console.log(results.join('\n'));
