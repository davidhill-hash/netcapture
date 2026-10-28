// One origin of an inventory as an OpenAPI 3.1.0 document
// (cli/inventory/openapi.mjs), from captures written to make a point: a
// capture whose start is not a time gives the document no version from it,
// a body member called examples, or a form field or response type called
// __proto__, is described as any other, the operations of one URL whose
// bodies look alike accept every body recorded and are described with all
// that each of them sent and was answered, and a query name, a form
// field or a multipart part sent twice in one call is required only when
// every call sent it, and is an array of its values.
//
//   node cli/tests/inventory/openapi.test.mjs

import assert from 'node:assert/strict';

import { createDigester } from '../../inventory/digest.mjs';
import { buildInventory } from '../../inventory/merge.mjs';
import { openApiDocument } from '../../inventory/openapi.mjs';
import { parseRules } from '../../inventory/rules.mjs';
import { openApiProblems, schemaAccepts } from '../openapi-problems.mjs';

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

check('without --examples masked, no value recorded is written: no example and no enum, but the tags of a union', () => {
  // One person's details, the same in every call, as in a capture of one user: an enum by quicktype's rule.
  const lookups = Array.from({ length: 12 }, (_, i) =>
    call(i * 100, 'GET', `${ORIGIN}/api/customers/lookup?email=alice.smith%40example.com&phone=%2B1-555-0100`, {
      headers: [{ name: 'X-Customer-Name', value: 'Alice Smith' }],
      text: '{"name":"Alice Smith","address":"12 High St","items":[{"type":"post","id":1},{"type":"page","id":2}]}',
    }),
  );
  const saves = Array.from({ length: 12 }, (_, i) => call(2000 + i * 100, 'POST', `${ORIGIN}/api/customers`, { post: ['application/x-www-form-urlencoded', 'city=Springfield'], text: '{}' }));
  const inventory = inventoryOf([{ id: 'a', entries: [...lookups, ...saves] }]);
  const recorded = ['alice.smith@example.com', '+1-555-0100', 'Alice Smith', '12 High St', 'Springfield'];
  const none = JSON.stringify(openApiDocument(inventory, ORIGIN));
  for (const value of recorded) assert.ok(!none.includes(value), value);
  assert.ok(!none.includes('"enum"') && !none.includes('"examples"'), none);
  const lookup = JSON.parse(none).paths['/api/customers/lookup'].get;
  assert.deepEqual(lookup.parameters.find((p) => p.name === 'email').schema, { type: 'string', format: 'email' });
  const items = lookup.responses['200'].content['application/json'].schema.properties.items.items;
  assert.deepEqual(items.oneOf.map((v) => v.properties.type), [{ const: 'page' }, { const: 'post' }], 'a union\'s tags name its variants');
  const masked = JSON.parse(JSON.stringify(openApiDocument(inventory, ORIGIN, { examples: true })));
  const email = masked.paths['/api/customers/lookup'].get.parameters.find((p) => p.name === 'email').schema;
  assert.deepEqual(email.enum, ['alice.smith@example.com'], 'with --examples masked, the enum');
  assert.deepEqual(masked.paths['/api/customers/lookup'].get.responses['200'].content['application/json'].schema.properties.name.enum, ['Alice Smith']);
});

check('one path of several methods names its parameters once, as OpenAPI requires', () => {
  const inventory = inventoryOf([
    {
      id: 'a',
      entries: [
        call(0, 'GET', `${ORIGIN}/api/reports/2026-10-01`, { text: '{"id":1}' }),
        call(10, 'DELETE', `${ORIGIN}/api/reports/1234`, { status: 204 }),
        call(20, 'GET', `${ORIGIN}/api/reports/2026-10-01/lines/7`, { text: '[]' }),
        call(30, 'PUT', `${ORIGIN}/api/reports/1234/lines/0190a5f0-7c3e-7d4a-9b1e-3f2a1c0d9e8f`, { text: '{}' }),
      ],
    },
  ]);
  const doc = openApiDocument(inventory, ORIGIN);
  assert.deepEqual(openApiProblems(doc), []);
  assert.deepEqual(Object.keys(doc.paths), ['/api/reports/{reportId}', '/api/reports/{reportId}/lines/{lineId}']);
  assert.deepEqual(Object.keys(doc.paths['/api/reports/{reportId}']), ['delete', 'get']);
  assert.deepEqual(doc.paths['/api/reports/{reportId}'].get.parameters, [{ name: 'reportId', in: 'path', required: true, schema: { type: 'string', format: 'date' } }]);
});

check('operations of one URL whose bodies look alike: the document accepts every body that was recorded', () => {
  const rpc = (ms, method) => call(ms, 'POST', `${ORIGIN}/rpc`, { post: ['application/json', JSON.stringify({ jsonrpc: '2.0', id: ms, method, params: { cartId: 5 } })], text: JSON.stringify({ jsonrpc: '2.0', id: ms, result: true }) });
  const graphql = (ms, name, data) => ({
    ...call(ms, 'POST', `${ORIGIN}/graphql`, { post: ['application/json', JSON.stringify({ operationName: name, query: `query ${name} { viewer { id } }`, variables: {} })], text: JSON.stringify({ data }) }),
    _operation: `graphql:${name}`,
  });
  const entries = [rpc(0, 'cart.clear'), rpc(10, 'cart.lock'), graphql(20, 'Viewer', { viewer: { id: 1 } }), graphql(30, 'ViewerName', { viewer: { id: 1, name: 'Ada' } })];
  const inventory = inventoryOf([{ id: 'a', entries }], parseRules('split POST /rpc by body:$.method'));
  for (const examples of [false, true]) {
    const doc = openApiDocument(inventory, ORIGIN, { examples });
    assert.deepEqual(openApiProblems(doc), []);
    for (const entry of entries) {
      const op = doc.paths[new URL(entry.request.url).pathname].post;
      const body = JSON.parse(entry.request.postData.text);
      assert.ok(schemaAccepts(op.requestBody.content['application/json'].schema, body), `request ${entry.request.postData.text}`);
      assert.ok(schemaAccepts(op.responses['200'].content['application/json'].schema, JSON.parse(entry.response.content.text)), `response ${entry.response.content.text}`);
    }
  }
});

check('a query name sent twice in one URL counts once a call, whichever captures hold the calls', () => {
  const search = (ms, query) => call(ms, 'GET', `${ORIGIN}/api/search${query}`, { text: '[]' });
  const inventory = inventoryOf([
    { id: 'a', entries: [search(0, '?tag=red&tag=blue&q=x')] },
    { id: 'b', entries: [search(0, '?tag=red&tag=green&q=y')] },
    { id: 'c', entries: [search(0, '?q=z')] },
  ]);
  const tag = inventory.endpoints[0].parameters.find((p) => p.name === 'tag');
  assert.deepEqual([tag.seen, tag.of, tag.repeated], [2, 3, true]);
  const parameters = openApiDocument(inventory, ORIGIN).paths['/api/search'].get.parameters;
  assert.deepEqual(parameters.map((p) => [p.name, p.required]), [['q', true], ['tag', false]]);
});

/** A multipart body of `parts`, each [name, value, file name or none], and its type. */
const multipart = (parts) => [
  'multipart/form-data; boundary=nc-test',
  `${parts.map(([name, value, file]) => `--nc-test\r\nContent-Disposition: form-data; name="${name}"${file ? `; filename="${file}"\r\nContent-Type: image/png` : ''}\r\n\r\n${value}\r\n`).join('')}--nc-test--\r\n`,
];

check('a form field or a multipart part sent twice in one body counts once a call', () => {
  const inventory = inventoryOf([
    {
      id: 'a',
      entries: [
        call(0, 'POST', `${ORIGIN}/api/filters`, { post: ['application/x-www-form-urlencoded', 'color=red&color=blue&size=m'], text: '{}' }),
        call(10, 'POST', `${ORIGIN}/api/filters`, { post: ['application/x-www-form-urlencoded', 'size=l'], text: '{}' }),
        call(20, 'POST', `${ORIGIN}/api/photos`, { post: multipart([['title', 'Spring'], ['tag', 'a'], ['tag', 'b'], ['file', 'PNG1', 'a.png'], ['file', 'PNG2', 'b.png']]), text: '{}' }),
        call(30, 'POST', `${ORIGIN}/api/photos`, { post: multipart([['title', 'Summer']]), text: '{}' }),
      ],
    },
  ]);
  const fields = (path) => inventory.endpoints.find((e) => e.path === path).requestBody.fields.map((f) => [f.name, f.seen, f.of, f.repeated ?? false]);
  assert.deepEqual(fields('/api/filters'), [['color', 1, 2, true], ['size', 2, 2, false]]);
  assert.deepEqual(fields('/api/photos'), [['file', 1, 2, true], ['tag', 1, 2, true], ['title', 2, 2, false]]);
  const doc = openApiDocument(inventory, ORIGIN);
  assert.deepEqual(doc.paths['/api/filters'].post.requestBody.content['application/x-www-form-urlencoded'].schema.required, ['size']);
  assert.deepEqual(doc.paths['/api/photos'].post.requestBody.content['multipart/form-data'].schema.required, ['title']);
});

check('a query name, a form field or a part sent twice in a call is an array of its values, as OpenAPI serialises repeats', () => {
  const inventory = inventoryOf([
    {
      id: 'a',
      entries: [
        call(0, 'GET', `${ORIGIN}/api/search?tag=red&tag=blue&q=x`, { text: '[]' }),
        call(10, 'GET', `${ORIGIN}/api/search?tag=red&q=y`, { text: '[]' }),
        call(20, 'POST', `${ORIGIN}/api/filters`, { post: ['application/x-www-form-urlencoded', 'color=red&color=blue&size=m'], text: '{}' }),
        call(30, 'POST', `${ORIGIN}/api/photos`, { post: multipart([['title', 'Spring'], ['tag', 'a'], ['tag', 'b'], ['file', 'PNG1', 'a.png'], ['file', 'PNG2', 'b.png']]), text: '{}' }),
      ],
    },
  ]);
  for (const examples of [false, true]) {
    const doc = JSON.parse(JSON.stringify(openApiDocument(inventory, ORIGIN, { examples })));
    const query = Object.fromEntries(doc.paths['/api/search'].get.parameters.map((p) => [p.name, p.schema]));
    assert.deepEqual(query.tag, { type: 'array', items: { type: 'string', ...(examples ? { examples: ['red', 'blue'] } : {}) } }, `examples: ${examples}`);
    assert.deepEqual(query.q, { type: 'string', ...(examples ? { examples: ['x', 'y'] } : {}) });
    const form = doc.paths['/api/filters'].post.requestBody.content['application/x-www-form-urlencoded'].schema.properties;
    assert.equal(form.color.type, 'array');
    assert.equal(form.size.type, 'string');
    const parts = doc.paths['/api/photos'].post.requestBody.content['multipart/form-data'].schema.properties;
    assert.deepEqual(parts.file, { type: 'array', items: { type: 'string', format: 'binary', contentMediaType: 'image/png' } });
    assert.equal(parts.tag.type, 'array');
    assert.equal(parts.title.type, 'string');
    assert.deepEqual(openApiProblems(doc), []);
  }
});

check('operations of one URL: a status counts every operation\'s calls, and what only the less called sent is kept, not required', () => {
  const op = (ms, name, url, extra = {}) => ({ ...call(ms, 'POST', `${ORIGIN}${url}`, { text: '{"ok":true}', ...extra }), _operation: `jsonrpc:${name}` });
  const ping = (ms) => op(ms, 'cart.ping', '/rpc', { headers: [{ name: 'X-Client', value: 'web' }] });
  const entries = [ping(0), ping(10), ping(20), op(30, 'cart.add', '/rpc?trace=1', { post: ['application/json', '{"sku":"a-1","qty":2}'] })];
  const doc = openApiDocument(inventoryOf([{ id: 'a', entries }]), ORIGIN);
  assert.deepEqual(openApiProblems(doc), []);
  const rpc = doc.paths['/rpc'].post;
  assert.equal(rpc.responses['200'].description, 'Seen 4 times');
  assert.equal(rpc.requestBody?.required, false, 'cart.ping sent none');
  const schema = rpc.requestBody.content['application/json'].schema;
  assert.ok(schemaAccepts(schema, { sku: 'a-1', qty: 2 }));
  assert.deepEqual(schema.required, ['qty', 'sku']);
  assert.deepEqual(rpc.parameters.map((p) => [p.in, p.name, p.required]), [['header', 'X-Client', false], ['query', 'trace', false]]);
});

console.log('openapi');
console.log(results.join('\n'));
