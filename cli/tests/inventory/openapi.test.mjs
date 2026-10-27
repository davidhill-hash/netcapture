// One origin of an inventory as an OpenAPI 3.1.0 document
// (cli/inventory/openapi.mjs), from captures written to make a point: a
// capture whose start is not a time gives the document no version from it.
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

console.log('openapi');
console.log(results.join('\n'));
