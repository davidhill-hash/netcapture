// One origin of an inventory as an OpenAPI 3.1.0 document
// (cli/inventory/openapi.mjs), from captures written to make a point: a
// capture whose start is not a time gives the document no version from it,
// and a body member called examples, or a form field or response type
// called __proto__, is described as any other.
//
//   node cli/tests/inventory/openapi.test.mjs

import assert from 'node:assert/strict';

import { createDigester } from '../../inventory/digest.mjs';
import { buildInventory } from '../../inventory/merge.mjs';
import { openApiDocument } from '../../inventory/openapi.mjs';
import { parseRules } from '../../inventory/rules.mjs';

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

const NONE = parseRules('');
const ORIGIN = 'https://shop.example.com';
const T = Date.UTC(2026, 9, 27, 12);
/** An XHR entry `ms` after T. */
const call = (ms, method, url, { status = 200, mime = 'application/json', text, post, headers = [] } = {}) => ({
  startedDateTime: new Date(T + ms).toISOString(),
  time: 10,
  _resourceType: 'XHR',
  request: { method, url, headers, ...(post ? { postData: { mimeType: post[0], text: post[1] } } : {}) },
  response: { status, headers: [], content: { mimeType: mime, ...(text === undefined ? {} : { text }) } },
});
/** The inventory of captures, each { id, startedAt, entries }, digested whole. */
function inventoryOf(captures, rules = NONE) {
  const digested = captures.map(({ id, startedAt = new Date(T).toISOString(), entries }) => {
    const d = createDigester({ rules });
    for (const entry of entries) d.addEntry(entry);
    return { id, startedAt, endedAt: null, status: 'finished', digests: [JSON.parse(JSON.stringify(d.finish().digest))] };
  });
  return buildInventory({ project: 'acme-shop', captures: digested, rules, version: '0.0.0' }).inventory;
}

check('a capture whose start is not a time gives no version, and the newest that is one does', () => {
  const entries = [call(0, 'GET', `${ORIGIN}/api/cart`, { text: '{"id":1}' })];
  const odd = inventoryOf([
    { id: 'a', startedAt: 1789208120412, entries },
    { id: 'b', startedAt: 'yesterday', entries },
  ]);
  assert.equal(openApiDocument(odd, ORIGIN).info.version, '0');
  const mixed = inventoryOf([
    { id: 'a', startedAt: 1789208120412, entries },
    { id: 'b', startedAt: '2026-10-25T09:00:00.000Z', entries },
    { id: 'c', startedAt: '2026-10-27T23:30:00.000Z', entries },
  ]);
  assert.equal(openApiDocument(mixed, ORIGIN).info.version, '2026-10-27');
});

check('a body member called examples is a member, and a field or type called __proto__ is one, whatever --examples says', () => {
  const inventory = inventoryOf([
    {
      id: 'a',
      entries: [
        call(0, 'GET', `${ORIGIN}/api/report`, { text: '{"examples":[1,2],"a":1}' }),
        call(10, 'POST', `${ORIGIN}/api/form`, { post: ['application/x-www-form-urlencoded', '__proto__=1&constructor=2&name=x'], text: '{}' }),
        call(20, 'GET', `${ORIGIN}/api/odd`, { mime: '__proto__', text: 'x' }),
      ],
    },
  ]);
  for (const examples of [false, true]) {
    const doc = JSON.parse(JSON.stringify(openApiDocument(inventory, ORIGIN, { examples })));
    const report = doc.paths['/api/report'].get.responses['200'].content['application/json'].schema;
    assert.deepEqual(Object.keys(report.properties), ['a', 'examples'], `examples: ${examples}`);
    assert.deepEqual(report.required, ['a', 'examples']);
    assert.deepEqual(report.properties.examples.items.type, 'integer');
    assert.equal(Object.hasOwn(report, 'examples'), false, 'no example of the body itself');
    if (examples) assert.deepEqual(report.properties.a.examples, [1]);
    else assert.equal(Object.hasOwn(report.properties.a, 'examples'), false);
    const form = doc.paths['/api/form'].post.requestBody.content['application/x-www-form-urlencoded'].schema;
    assert.deepEqual(Object.keys(form.properties).sort(), ['__proto__', 'constructor', 'name']);
    assert.deepEqual(form.required, ['__proto__', 'constructor', 'name']);
    assert.deepEqual(Object.keys(doc.paths['/api/odd'].get.responses['200'].content), ['__proto__']);
  }
});

console.log('openapi');
console.log(results.join('\n'));
