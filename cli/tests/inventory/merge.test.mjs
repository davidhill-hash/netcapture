// A project's inventory (cli/inventory/merge.mjs) and how it is printed
// (cli/inventory/text.mjs), from the digests of the recorded shop walks:
// endpoints templated across captures, their parameters, data flows from
// templated sources, screens, statuses and evidence; channels; the origin
// that serves no pages; a URL a document in one capture and an API call in
// another; --types all and --origin; the notes of a template that
// changed; the same document whatever order the captures come in; and what
// a page wrote printed escaped.
//
//   node cli/tests/inventory/merge.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createDigester, createSources } from '../../inventory/digest.mjs';
import { FORMAT, buildInventory, canonicalJson, matchesOrigin, templateNotes } from '../../inventory/merge.mjs';
import { parseRules } from '../../inventory/rules.mjs';
import { channelsLines, endpointLines, endpointsLines } from '../../inventory/text.mjs';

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
const BLOG = 'http://blog.example.test:8790';
const fixture = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), 'utf8'));
/** A HAR as a capture of digests, its entries cut into `cut` seqs. */
function captureOf(har, { rules = NONE, cut = 3 } = {}) {
  const digests = [];
  const sources = createSources();
  let state = null;
  let offset = 0;
  const entries = har.log.entries;
  const size = Math.ceil(entries.length / cut);
  for (let i = 0; i < entries.length; i += size) {
    const d = createDigester({ rules, state, offset, sources });
    for (const page of har.log.pages) d.addPage(page);
    for (const event of har.log._events ?? []) d.addEvent(event);
    for (const entry of entries.slice(i, i + size)) d.addEntry(entry);
    const done = d.finish();
    digests.push(JSON.parse(JSON.stringify(done.digest)));
    state = done.state;
    offset += done.digest.entries;
  }
  const c = har.log._capture;
  return { id: c.id, startedAt: c.startedAt, endedAt: c.endedAt ?? null, status: 'finished', digests };
}
const network = captureOf(fixture('acme-shop-network.har'));
const light = captureOf(fixture('acme-shop-light.har'));
const { inventory, templates } = buildInventory({ project: 'acme-shop', captures: [network, light], rules: NONE, version: '1.2.0' });
const find = (method, path) => inventory.endpoints.find((e) => e.method === method && e.path === path);

check('the inventory names its format, the captures it read and what they held', () => {
  assert.equal(inventory.format, FORMAT);
  assert.deepEqual(inventory.generator, { name: 'netcapture', version: '1.2.0', algorithm: 4 });
  assert.deepEqual(inventory.captures.map((c) => c.id), [network.id, light.id]);
  assert.equal(inventory.requests, 104);
  assert.deepEqual(inventory.templates, { values: 1, siblings: 0, rules: 0 });
});

check('API endpoints only by default, each once across both captures, templated', () => {
  assert.deepEqual(
    inventory.endpoints.map((e) => `${e.method} ${e.origin}${e.path}${e.operation ? ` ${e.operation}` : ''} ${e.calls}`),
    [
      `GET ${BLOG}/api/lookup 2`,
      `POST ${BLOG}/graphql graphql:SearchProducts 6`,
      `GET ${BLOG}/shop/api/cart 6`,
      `PATCH ${BLOG}/shop/api/cart/customer 4`,
      `GET ${BLOG}/shop/api/customers/lookup 2`,
      `GET ${BLOG}/shop/api/orders 6`,
      `POST ${BLOG}/shop/api/orders 4`,
      `GET ${BLOG}/shop/api/orders/{orderId} 14`,
      `POST ${BLOG}/shop/sign-in 2`,
      'POST http://cdn.example.test:8792/v2/collect 6',
    ],
  );
  const order = find('GET', '/shop/api/orders/{orderId}');
  assert.deepEqual(order.statuses, { 200: 12, 404: 2 });
  assert.equal(order.captures, 2);
  assert.deepEqual(order.template, { source: 'values', params: [{ name: 'orderId', index: 3, shapes: ['integer'], source: 'values' }] });
  assert.deepEqual(order.screens, [
    { screen: `${BLOG}/shop`, calls: 12 },
    { screen: `${BLOG}/shop/orders/{orderId}`, calls: 2 },
  ]);
  assert.deepEqual(order.evidence.map((e) => e.capture), [network.id, network.id, network.id, light.id]);
});

check('a path parameter\'s values and where they came from, its sources templated and most frequent first', () => {
  const [param] = find('GET', '/shop/api/orders/{orderId}').parameters;
  assert.deepEqual({ ...param, flows: undefined, examples: undefined }, { in: 'path', name: 'orderId', types: ['integer'], format: null, seen: 14, of: 14, distinct: null, examples: undefined, flows: undefined });
  assert.deepEqual(param.flows.map((f) => [f.from.method, f.from.path, f.from.status, f.from.at, f.count, f.of]), [
    ['GET', '/shop/api/orders', 200, '$.items[].id', 8, 14],
    ['POST', '/shop/api/orders', 201, '$.order.id', 4, 14],
  ]);
  const csrf = find('GET', '/shop/api/cart').parameters.find((p) => p.in === 'header');
  assert.equal(csrf.name, 'x-csrf-token');
  assert.deepEqual(csrf.examples, ['[masked:token]']);
  assert.deepEqual([csrf.flows[0].from.path, csrf.flows[0].from.at, csrf.flows[0].count, csrf.flows[0].of], ['/shop', 'html meta csrf-token', 6, 6]);
});

check('a form body\'s fields, a password masked, and a response with a Location and no body', () => {
  const signIn = find('POST', '/shop/sign-in');
  assert.deepEqual(signIn.requestBody.fields.map((f) => [f.in, f.name, f.examples]), [
    ['form', '_csrf', ['[masked:token]']],
    ['form', 'email', ['ada@example.com']],
    ['form', 'password', ['[masked:password]']],
  ]);
  assert.ok(signIn.requestBody.fields[0].flows.some((f) => f.from.path === '/shop/sign-in' && f.from.at === 'html input _csrf' && f.count === 2 && f.of === 2), JSON.stringify(signIn.requestBody.fields[0].flows));
  assert.deepEqual(signIn.responses.map((r) => [r.status, r.mime, r.count, r.location, r.bodiesNotSeen]), [[302, 'none', 2, 2, 0]]);
});

check('live channels: opened, captures, screens, messages by direction', () => {
  assert.deepEqual(
    inventory.channels.map((c) => [c.kind, `${c.origin}${c.path}`, c.opened, c.captures, c.screens.map((s) => s.screen), c.messages.map((m) => `${m.direction} ${m.discriminator} ${m.count}`)]),
    [
      ['eventsource', `${BLOG}/sse`, 6, 2, [`${BLOG}/shop`], ['recv event=tick 18']],
      ['websocket', 'ws://blog.example.test:8790/ws', 6, 2, [`${BLOG}/shop`], ['recv event=cart.updated 6', 'recv event=order.status 6', 'send type=subscribe 6']],
    ],
  );
  assert.equal(inventory.capturesWithChannels, 2);
});

check('origins: which serve pages, and --types all lists documents and static files', () => {
  assert.deepEqual(inventory.origins, [
    { origin: BLOG, servesPages: true, api: 9, other: 5 },
    { origin: 'http://cdn.example.test:8792', servesPages: false, api: 1, other: 1 },
  ]);
  const all = buildInventory({ project: 'acme-shop', captures: [network], rules: NONE, types: 'all' }).inventory;
  assert.ok(all.endpoints.some((e) => e.kind === 'document' && e.path === '/shop/orders/{orderId}' && e.titleTails?.Shop === 1), JSON.stringify(all.endpoints.map((e) => e.path)));
  assert.ok(all.endpoints.some((e) => e.kind === 'static' && e.path === '/shop/logo.png'));
  const cdn = buildInventory({ project: 'acme-shop', captures: [network], rules: NONE, origin: 'cdn.example.test:8792' }).inventory;
  assert.deepEqual(cdn.endpoints.map((e) => e.path), ['/v2/collect']);
  assert.deepEqual(cdn.channels, []);
  assert.equal(matchesOrigin('http://cdn.example.test:8792', 'cdn.example.test'), true);
  assert.equal(matchesOrigin('http://cdn.example.test:8792', 'http://cdn.example.test:8792/'), true);
  assert.equal(matchesOrigin('http://cdn.example.test:8792', 'blog.example.test'), false);
});

check('a URL loaded as a document in one capture and fetched in another is one API endpoint, on an origin that serves pages', () => {
  const T = Date.UTC(2026, 9, 27, 12);
  const captureWith = (id, type, mime, text) => {
    const d = createDigester({ rules: NONE });
    d.addEntry({ startedDateTime: new Date(T).toISOString(), time: 10, _resourceType: type, request: { method: 'GET', url: 'https://x.example.com/orders/42', headers: [] }, response: { status: 200, headers: [], content: { mimeType: mime, text } } });
    return { id, startedAt: null, endedAt: null, status: 'finished', digests: [JSON.parse(JSON.stringify(d.finish().digest))] };
  };
  // Captures merge in the order of their ids: the page's first, then the fetch's first.
  for (const [pageId, fetchId] of [['a', 'b'], ['b', 'a']]) {
    const captures = [captureWith(pageId, 'Document', 'text/html', '<title>Order 42 – Shop</title>'), captureWith(fetchId, 'Fetch', 'application/json', '{"id":42}')];
    const { endpoints, origins } = buildInventory({ project: 'acme-shop', captures, rules: NONE }).inventory;
    assert.deepEqual(endpoints.map((e) => [e.kind, e.path, e.calls, e.types, e.responses.map((r) => r.mime)]), [['api', '/orders/{orderId}', 2, { document: 1, fetch: 1 }, ['application/json']]]);
    assert.deepEqual(origins, [{ origin: 'https://x.example.com', servesPages: true, api: 1, other: 0 }]);
  }
});

check('the same document, byte for byte, whatever order the captures come in', () => {
  const again = buildInventory({ project: 'acme-shop', captures: [light, network], rules: NONE, version: '1.2.0' }).inventory;
  assert.equal(canonicalJson(again), canonicalJson(inventory));
  const text = canonicalJson(inventory);
  assert.ok(text.indexOf('"captures"') < text.indexOf('"endpoints"') && text.indexOf('"endpoints"') < text.indexOf('"format"'), 'keys sorted');
});

check('rules: an ignored origin is left out, a path rule names a parameter', () => {
  const rules = parseRules('ignore origin cdn.example.test\npath /shop/api/orders/{id}');
  const ruled = buildInventory({ project: 'acme-shop', captures: [network], rules }).inventory;
  assert.ok(!ruled.endpoints.some((e) => e.origin.includes('cdn')));
  assert.ok(ruled.endpoints.some((e) => e.path === '/shop/api/orders/{id}' && e.template.source === 'rules'));
  assert.equal(ruled.templates.rules, 1);
});

check('a template that changed since the last run is noted', () => {
  const changed = templateNotes({ 'GET https://x.example.com/posts/spring-update': '/posts/spring-update', 'GET https://x.example.com/a': '/a' }, { 'GET https://x.example.com/posts/spring-update': '/posts/{slug}', 'GET https://x.example.com/a': '/a' });
  assert.deepEqual(changed, [{ method: 'GET', origin: 'https://x.example.com', was: '/posts/spring-update', now: '/posts/{slug}' }]);
  assert.ok(endpointsLines(inventory, { changed }).includes('template changed: GET https://x.example.com/posts/spring-update is now GET https://x.example.com/posts/{slug}'));
  assert.equal(templates[`GET ${BLOG}/shop/api/orders/{:integer}`], '/shop/api/orders/{orderId}');
});

check('a template change is printed as the endpoints are, a method a page wrote escaped', () => {
  const evil = 'G\u001b]0;pwned\u0007';
  const before = { [`${evil} https://x.example.com/posts/spring-update`]: '/posts/spring-update\u202e' };
  const after = { [`${evil} https://x.example.com/posts/spring-update`]: '/posts/{slug}' };
  const lines = endpointsLines(inventory, { changed: templateNotes(before, after) });
  const note = lines.find((l) => l.startsWith('template changed: '));
  assert.equal(note, 'template changed: "G\\u001b]0…" "https://x.example.com/posts/spring-update\\u202e" is now "G\\u001b]0…" https://x.example.com/posts/{slug}');
  for (const line of lines) assert.ok(!/[\u0000-\u001f\u202e]/.test(line), line);
});

check('endpoints prints the summary, where it was read from, and a line per endpoint under its origin', () => {
  const lines = endpointsLines(inventory, { read: { cached: 1, read: 1, chunks: 3, bytes: 102_400 } });
  assert.deepEqual(lines.slice(0, 3), [
    'acme-shop · 2 captures (Oct 27) · 104 requests · 10 API endpoints on 2 origins',
    'cache: 1 capture cached, 1 read (3 chunks, 100.0K) · templates: 1 from values',
    BLOG,
  ]);
  assert.ok(lines.includes(`  GET    /shop/api/orders/{orderId}       14×  200·12 404·2     json  2 captures  2 screens`), lines.join('\n'));
  assert.ok(lines.includes('http://cdn.example.test:8792  (serves no pages)'));
  assert.ok(lines.some((l) => /^ {2}POST {3}\/graphql \?token {2}SearchProducts +6× /.test(l)), lines.join('\n'));
  assert.equal(lines.at(-1).startsWith('  POST   /v2/collect'), true);
});

check('endpoint prints one endpoint whole: parameters with their sources, headers, bodies, evidence', () => {
  const lines = endpointLines(find('GET', '/shop/api/orders/{orderId}'));
  assert.equal(lines[0], `GET ${BLOG}/shop/api/orders/{orderId} · 14 calls in 2 captures · from /shop (12), /shop/orders/{orderId} (2)`);
  assert.equal(lines[1], 'path');
  assert.equal(lines[2], '  {orderId}  integer  14/14  e.g. 1001, 2001, 2002  ← GET /shop/api/orders 200 $.items[].id (8/14) · ← POST /shop/api/orders 201 $.order.id (4/14)');
  assert.ok(lines.includes('  x-csrf-token  string  14/14  e.g. "[masked:token]"  ← GET /shop 200 html meta csrf-token (14/14) · ← GET /shop/orders/{orderId} 200 html meta csrf-token (6/14)'), lines.join('\n'));
  assert.ok(lines.includes('200 application/json (12)') && lines.includes('  $.order.id integer 12/12') && lines.includes('404 application/json (2)'), lines.join('\n'));
  assert.equal(lines.at(-1), `evidence ${network.id} r6 r18 r20 · ${light.id} r46`);
});

check('channels prints each channel and its messages', () => {
  assert.deepEqual(channelsLines(inventory), [
    'acme-shop · 2 channels in 2 captures',
    `${BLOG}/sse (SSE)  6 opened in 2 captures  opened by /shop`,
    '  recv  event=tick                  18×  $.i integer · $.token string',
    'ws://blog.example.test:8790/ws  6 opened in 2 captures  opened by /shop',
    '  recv  event=cart.updated           6×  $.cart.id integer · $.cart.total number · $.event string',
    '  recv  event=order.status           6×  $.event string · $.order.id integer · $.status string',
    '  send  type=subscribe               6×  $.channel string · $.type string',
  ]);
});

check('what a page wrote is printed escaped: a path, an operation, a key and a discriminator', () => {
  const T = Date.UTC(2026, 9, 27);
  const d = createDigester({ rules: NONE });
  d.addEntry({
    startedDateTime: new Date(T).toISOString(),
    time: 3,
    _resourceType: 'Fetch',
    _operation: 'graphql:Evil‮Op',
    request: { method: 'POST', url: 'https://x.example.com/api/a%20b/\u001b[31m', headers: [{ name: 'X-Evil‮', value: 'v' }], postData: { mimeType: 'application/json', text: '{"k\\u001b[2J":1}' } },
    response: { status: 200, headers: [], content: { mimeType: 'application/json', text: '{"\\u202ex":1}' } },
  });
  d.addEntry({ startedDateTime: new Date(T).toISOString(), time: 3, _resourceType: 'WebSocket', _requestId: 'w', request: { method: 'GET', url: 'wss://x.example.com/live', headers: [] }, response: { status: 101, headers: [], content: {} }, _webSocketMessages: [{ type: 'receive', time: T / 1000, opcode: 1, data: '{"type":"a\\u001b[31m"}' }] });
  const inv = buildInventory({ project: 'p', captures: [{ id: 'c', digests: [JSON.parse(JSON.stringify(d.finish().digest))] }], rules: NONE }).inventory;
  const text = [...endpointsLines(inv), ...endpointLines(inv.endpoints[0]), ...channelsLines(inv)].join('\n');
  assert.ok(!/[\u001b‮]/.test(text), text);
  assert.ok(text.includes('\\u202e') && text.includes('\\u001b'), text);
});

console.log('merge');
console.log(results.join('\n'));
