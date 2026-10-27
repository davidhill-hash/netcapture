// A chunk's digest (cli/inventory/digest.mjs) of the shop walk the browser
// tests record (cli/tests/fixtures/), and of entries written to make a
// point: what an entry is (an API call, a document, a static file, a live
// channel, a preflight passed over), endpoints keyed by method, skeleton and
// operation, 304s read as 200s, bodies not seen, a method override, split
// and route rules, every line of an NDJSON body, a URL both a document and
// an API call; data flows from a list's ids, a created id, a CSRF <meta>
// tag and a hidden field, within 30 minutes only and never the name of the
// operation; screens by navigate events, a single-page app's route and a
// hash route included, and by a page's document without events; the state
// and the flow sources carried from one seq to the next, or primed by
// reading the seqs before again; channels by discriminator; and nothing of
// a password, a CSRF token or a value kept but masked.
//
//   node cli/tests/inventory/digest.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { classify, createDigester, createSources, primeSources } from '../../inventory/digest.mjs';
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

/** A digest as the cache keeps it: JSON. */
const plain = (value) => JSON.parse(JSON.stringify(value));
const fixture = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), 'utf8'));
const NETWORK = fixture('acme-shop-network.har');
const LIGHT = fixture('acme-shop-light.har');
const BLOG = 'http://blog.example.test:8790';
const NONE = parseRules('');

/** The digest of `har` read whole, or of its entries cut into `cut` seqs, with the state carried. */
function digestOf(har, { rules = NONE, cut = 0 } = {}) {
  const entries = har.log.entries;
  if (!cut) {
    const d = createDigester({ rules });
    for (const page of har.log.pages ?? []) d.addPage(page);
    for (const event of har.log._events ?? []) d.addEvent(event);
    for (const entry of entries) d.addEntry(entry);
    return [plain(d.finish().digest)];
  }
  const out = [];
  const sources = createSources();
  let state = null;
  let offset = 0;
  const size = Math.ceil(entries.length / cut);
  for (let i = 0; i < entries.length; i += size) {
    const d = createDigester({ rules, state, offset, sources });
    for (const page of har.log.pages ?? []) d.addPage(page);
    for (const event of har.log._events ?? []) d.addEvent(event);
    for (const entry of entries.slice(i, i + size)) d.addEntry(entry);
    const done = d.finish();
    out.push(plain(done.digest));
    state = done.state;
    offset += done.digest.entries;
  }
  return out;
}

/** What digests say of each endpoint, added up: calls, statuses, flows, screens with each page filed by its document. */
function totals(digests) {
  const out = {};
  const pages = Object.assign({}, ...digests.map((d) => d.pages));
  for (const digest of digests) {
    for (const [key, e] of Object.entries(digest.endpoints)) {
      const t = (out[key] ??= { kind: e.kind, calls: 0, status: {}, flows: {}, screens: {}, background: 0 });
      t.calls += e.calls;
      t.background += e.background;
      for (const [s, n] of Object.entries(e.status)) t.status[s] = (t.status[s] ?? 0) + n;
      for (const [s, n] of Object.entries(e.screens)) t.screens[s] = (t.screens[s] ?? 0) + n;
      for (const [page, n] of Object.entries(e.pagerefs)) {
        if (pages[page]) t.screens[pages[page]] = (t.screens[pages[page]] ?? 0) + n;
        else t.background += n;
      }
      for (const [target, from] of Object.entries(e.flows ?? {})) for (const [source, n] of Object.entries(from)) (t.flows[target] ??= {})[source] = (t.flows[target][source] ?? 0) + n;
    }
  }
  return out;
}

const [whole] = digestOf(NETWORK);
const all = totals([whole]);

check('the walk read whole: its API endpoints, documents and static files, keyed by method, skeleton and operation', () => {
  const kinds = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, v.kind]));
  assert.deepEqual(kinds, {
    'GET http://cdn.example.test:8792/shop/logo.png': 'static',
    [`GET ${BLOG}/shop/shop.css`]: 'static',
    [`GET ${BLOG}/shop`]: 'document',
    [`GET ${BLOG}/shop/shop.js`]: 'static',
    [`GET ${BLOG}/shop/api/cart`]: 'api',
    [`GET ${BLOG}/shop/api/orders`]: 'api',
    [`GET ${BLOG}/shop/api/orders/{:integer}`]: 'api',
    [`POST ${BLOG}/graphql graphql:SearchProducts`]: 'api',
    'POST http://cdn.example.test:8792/v2/collect': 'api',
    [`GET ${BLOG}/api/lookup`]: 'api',
    [`GET ${BLOG}/shop/api/customers/lookup`]: 'api',
    [`PATCH ${BLOG}/shop/api/cart/customer`]: 'api',
    [`POST ${BLOG}/shop/api/orders`]: 'api',
    [`GET ${BLOG}/shop/orders/{:integer}`]: 'document',
    [`GET ${BLOG}/shop/sign-in`]: 'document',
    [`POST ${BLOG}/shop/sign-in`]: 'api',
  });
  assert.deepEqual(all[`GET ${BLOG}/shop/api/orders/{:integer}`].status, { 200: 6, 404: 1 });
  assert.deepEqual(all[`PATCH ${BLOG}/shop/api/cart/customer`].status, { 200: 1, 422: 1 });
  assert.equal(whole.entries, NETWORK.log.entries.length);
});

check('data flows: an order read by the id the list or the new order gave, the CSRF token from the page, the form field from its hidden input', () => {
  const byOrder = all[`GET ${BLOG}/shop/api/orders/{:integer}`].flows;
  assert.equal(byOrder['path:3'][`GET ${BLOG}/shop/api/orders\t200\t$.items[].id`], 4);
  assert.equal(byOrder['path:3'][`POST ${BLOG}/shop/api/orders\t201\t$.order.id`], 2);
  assert.equal(byOrder['header:x-csrf-token'][`GET ${BLOG}/shop\t200\thtml meta csrf-token`], 7);
  const signIn = all[`POST ${BLOG}/shop/sign-in`].flows;
  assert.equal(signIn['form:_csrf'][`GET ${BLOG}/shop/sign-in\t200\thtml input _csrf`], 1);
  assert.equal(whole.endpoints[`GET ${BLOG}/shop/api/orders/{:integer}`].carried['path:3'], 7);
  assert.equal(all[`POST ${BLOG}/graphql graphql:SearchProducts`].flows['body:$.operationName'], undefined, 'the operation is no value handed on');
});

check('screens: each request under the document its tab showed, without events', () => {
  assert.deepEqual(all[`GET ${BLOG}/shop/api/orders/{:integer}`].screens, { [`${BLOG}/shop`]: 6, [`${BLOG}/shop/orders/{:integer}`]: 1 });
  assert.deepEqual(all['POST http://cdn.example.test:8792/v2/collect'].screens, { [`${BLOG}/shop`]: 3 });
  assert.deepEqual(all[`POST ${BLOG}/shop/sign-in`].screens, { [`${BLOG}/shop/sign-in`]: 1 });
});

check('cut into seqs, with the state and the sources carried, the digests add up to the whole', () => {
  for (const cut of [2, 5, 13]) assert.deepEqual(totals(digestOf(NETWORK, { cut })), all, `${cut} seqs`);
  const light = totals(digestOf(LIGHT));
  assert.deepEqual(totals(digestOf(LIGHT, { cut: 7 })), light);
});

check('a seq digested again, its sources primed by reading the seqs before it, flows as it did read in order', () => {
  const entries = NETWORK.log.entries;
  const cut = Math.ceil(entries.length / 2);
  const sources = createSources();
  primeSources(sources, entries.slice(0, cut), NONE);
  const d = createDigester({ rules: NONE, sources, offset: cut });
  for (const page of NETWORK.log.pages) d.addPage(page);
  for (const entry of entries.slice(cut)) d.addEntry(entry);
  const again = plain(d.finish().digest);
  const inOrder = digestOf(NETWORK, { cut: 2 })[1];
  const flows = (digest) => Object.fromEntries(Object.entries(digest.endpoints).map(([k, e]) => [k, e.flows ?? null]));
  assert.equal(inOrder.entries, entries.length - cut);
  assert.deepEqual(flows(again), flows(inOrder));
});

check('evidence: the first three entries of an endpoint and its last, by n across the seqs', () => {
  const ns = NETWORK.log.entries.map((e, n) => [e, n]).filter(([e]) => /\/shop\/api\/orders\/\d+$/.test(e.request.url)).map(([, n]) => n);
  assert.deepEqual(whole.endpoints[`GET ${BLOG}/shop/api/orders/{:integer}`].evidence, [...ns.slice(0, 3), ns.at(-1)]);
  const cutUp = digestOf(NETWORK, { cut: 3 }).flatMap((d) => d.endpoints[`GET ${BLOG}/shop/api/orders/{:integer}`]?.evidence ?? []);
  assert.deepEqual([...cutUp.slice(0, 3), cutUp.at(-1)], [...ns.slice(0, 3), ns.at(-1)], JSON.stringify(cutUp));
});

check('live channels: by origin and skeleton, each opened once, their messages by direction and discriminator, samples masked', () => {
  const ws = whole.channels['websocket ws://blog.example.test:8790/ws'];
  assert.equal(Object.keys(ws.opens).length, 3);
  assert.deepEqual(Object.keys(ws.messages).sort(), ['recv event=cart.updated', 'recv event=order.status', 'send type=subscribe']);
  assert.equal(ws.messages['recv event=cart.updated'].n, 3);
  assert.deepEqual(ws.messages['recv event=cart.updated'].samples, ['{"event":"cart.updated","cart":{"id":5001,"total":12.5}}']);
  assert.deepEqual(Object.keys(ws.query).sort(), ['feed', 'quiet', 'token']);
  const sse = whole.channels['eventsource http://blog.example.test:8790/sse'];
  assert.equal(sse.messages['recv event=tick'].n, 9);
  assert.deepEqual(sse.messages['recv event=tick'].samples, ['{"i":0,"token":"[masked:token]"}', '{"i":1,"token":"[masked:token]"}']);
  assert.deepEqual(Object.values(sse.opens), NETWORK.log.pages.filter((p) => /^Shop /.test(p.title)).map((p) => ({ page: p.id })), 'each opened once, filed by its page, for the merge');
  assert.equal(whole.pages[NETWORK.log.pages.find((p) => /^Shop /.test(p.title)).id], `${BLOG}/shop`);
});

check('nothing of a password, a CSRF token or the walk\'s token is kept; masked examples say why', () => {
  for (const har of [NETWORK, LIGHT]) {
    const text = JSON.stringify(digestOf(har));
    assert.ok(!text.includes('walk-password-1'), 'the password');
    assert.ok(!text.includes('csrf-walk-7f3a9c2e'), 'the CSRF token');
  }
  const signIn = whole.endpoints[`POST ${BLOG}/shop/sign-in`];
  assert.deepEqual(signIn.form.password.ex, ['[masked:password]']);
  assert.deepEqual(signIn.form._csrf.ex, ['[masked:token]']);
  assert.deepEqual(whole.endpoints[`GET ${BLOG}/shop/api/cart`].headers['x-csrf-token'].node.ex, ['[masked:token]']);
});

check('with events, a request is filed under the route its tab showed: a pushState route and a hash route', () => {
  const T = Date.UTC(2026, 9, 27, 12);
  const at = (ms) => new Date(T + ms).toISOString();
  const call = (ms, url) => ({ startedDateTime: at(ms), time: 5, pageref: 'p1', _tabId: 7, _resourceType: 'Fetch', request: { method: 'GET', url, headers: [] }, response: { status: 200, headers: [], content: { mimeType: 'application/json', text: '{"ok":true}' } } });
  const d = createDigester({ rules: NONE });
  d.addPage({ id: 'p1', startedDateTime: at(0), title: 'App' });
  for (const event of [
    { kind: 'navigate', how: 'load', t: T, tab: 7, page: 'p1', url: 'https://app.example.com/app' },
    { kind: 'navigate', how: 'same-document', t: T + 100, tab: 7, page: 'p1', url: 'https://app.example.com/app/orders/42' },
    { kind: 'navigate', how: 'same-document', t: T + 200, tab: 7, page: 'p1', url: 'https://app.example.com/app#/settings/profile' },
  ]) d.addEvent(event);
  d.addEntry(call(50, 'https://api.example.com/v1/me'));
  d.addEntry(call(150, 'https://api.example.com/v1/orders/42'));
  d.addEntry(call(250, 'https://api.example.com/v1/profile'));
  const done = d.finish();
  const { state } = done;
  const digest = plain(done.digest);
  assert.deepEqual(digest.endpoints['GET https://api.example.com/v1/me'].screens, { 'https://app.example.com/app': 1 });
  assert.deepEqual(digest.endpoints['GET https://api.example.com/v1/orders/{:integer}'].screens, { 'https://app.example.com/app/orders/{:integer}': 1 });
  assert.deepEqual(digest.endpoints['GET https://api.example.com/v1/profile'].screens, { 'https://app.example.com/app#/settings/profile': 1 });
  assert.equal(state.routes['7'].screen, 'https://app.example.com/app#/settings/profile');
  // The next seq has no events, and its request is still filed under the route.
  const next = createDigester({ rules: NONE, state });
  next.addEntry(call(400, 'https://api.example.com/v1/profile'));
  assert.deepEqual(plain(next.finish().digest).endpoints['GET https://api.example.com/v1/profile'].screens, { 'https://app.example.com/app#/settings/profile': 1 });
});

check('the Light walk files its requests by its navigate events as the Network-only walk does by its pages', () => {
  const light = totals(digestOf(LIGHT));
  for (const key of [`GET ${BLOG}/shop/api/orders/{:integer}`, `POST ${BLOG}/shop/sign-in`, `GET ${BLOG}/shop/api/cart`]) assert.deepEqual(light[key].screens, all[key].screens, key);
});

/** A digest of `entries` written by hand. */
const digestEntries = (entries, rules = NONE) => {
  const d = createDigester({ rules });
  for (const entry of entries) d.addEntry(entry);
  return plain(d.finish().digest);
};
const T = Date.UTC(2026, 9, 27, 12);
const make = (ms, method, url, { status = 200, mime = 'application/json', text, post, type = 'Fetch', headers = [], response = {}, ...rest } = {}) => ({
  startedDateTime: new Date(T + ms).toISOString(),
  time: 10,
  _resourceType: type,
  request: { method, url, headers, ...(post ? { postData: { mimeType: post[0], text: post[1] } } : {}) },
  response: { status, headers: [], content: { mimeType: mime, ...(text === undefined ? {} : { text }) }, ...response },
  ...rest,
});

check('what an entry is: preflights and data: URLs passed over, a form POST an API call, an unknown type by its method and body', () => {
  assert.equal(classify(make(0, 'OPTIONS', 'https://x.example.com/a', { type: 'Preflight' })), 'skip');
  assert.equal(classify(make(0, 'GET', 'data:text/plain,x')), 'skip');
  assert.equal(classify(make(0, 'POST', 'https://x.example.com/login', { type: 'Document', mime: 'text/html' })), 'api');
  assert.equal(classify(make(0, 'GET', 'https://x.example.com/', { type: 'Document', mime: 'text/html' })), 'document');
  assert.equal(classify(make(0, 'GET', 'https://x.example.com/a.png', { type: 'Image', mime: 'image/png' })), 'static');
  assert.equal(classify(make(0, 'GET', 'https://x.example.com/a', { type: undefined, mime: 'application/json' })), 'api');
  assert.equal(classify(make(0, 'GET', 'wss://x.example.com/live', { type: 'WebSocket' })), 'channel');
  assert.equal(classify(make(0, 'GET', 'https://x.example.com/feed', { type: 'Other', mime: 'text/event-stream' })), 'channel');
});

check('a revalidated 304 counts as its 200, a body not stored as not seen, a method override under its method', () => {
  const digest = digestEntries([
    make(0, 'GET', 'https://x.example.com/api/a', { status: 304, text: '{"a":1}' }),
    make(10, 'GET', 'https://x.example.com/api/a', { status: 200 }),
    make(20, 'POST', 'https://x.example.com/api/posts/42', { post: ['application/x-www-form-urlencoded', '_method=PATCH&title=x'], _methodOverride: 'PATCH' }),
  ]);
  const a = digest.endpoints['GET https://x.example.com/api/a'];
  assert.deepEqual(a.status, { 200: 2 });
  assert.equal(a.responses['200 application/json'].n, 2);
  assert.equal(a.responses['200 application/json'].unseen, 1);
  const patch = digest.endpoints['PATCH https://x.example.com/api/posts/{:integer}'];
  assert.equal(patch.via, 'POST');
  assert.deepEqual(Object.keys(patch.form).sort(), ['_method', 'title']);
});

check('a path segment the value shape calls a token is kept masked, whatever its length', () => {
  const digest = digestEntries([
    make(0, 'GET', 'https://x.example.com/api/invites/Kq7RzT2mWx9PbN4vLc8Y/accept'),
    make(10, 'GET', 'https://x.example.com/api/invites/kq7rzt2mwx9pbn4vlc8y31/accept'),
    make(20, 'GET', 'https://x.example.com/api/orders/1001'),
  ]);
  const invites = digest.endpoints['GET https://x.example.com/api/invites/{:token}/accept'];
  assert.deepEqual(invites.path['2'].ex, ['[masked:token]']);
  assert.deepEqual(invites.path['2'].v, []);
  assert.deepEqual(digest.endpoints['GET https://x.example.com/api/orders/{:integer}'].path['2'].ex, [1001], 'an id is kept');
  const text = JSON.stringify(digest);
  assert.ok(!/Kq7RzT2mWx9PbN4vLc8Y|kq7rzt2mwx9pbn4vlc8y31/.test(text), text);
});

check('a JWT or padded base64 in a path is a token: neither key, screen nor example holds it', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const padded = 'q8Zk3Lm0PpRr7Tt2Vv9XxYy%2BZz1Aa4Bb%3D%3D';
  const d = createDigester({ rules: NONE });
  d.addPage({ id: 'p1', startedDateTime: new Date(T).toISOString(), title: `https://x.example.com/reset/${padded}` });
  d.addEntry(make(0, 'POST', `https://x.example.com/api/auth/magic/${jwt}`));
  d.addEntry(make(10, 'GET', `https://x.example.com/api/reset/${padded}`));
  d.addEntry(make(20, 'GET', `https://x.example.com/magic/${jwt}`, { type: 'Document', mime: 'text/html', text: '<title>Signing in</title>', pageref: 'p1' }));
  const digest = plain(d.finish().digest);
  assert.ok(Object.hasOwn(digest.endpoints, 'POST https://x.example.com/api/auth/magic/{:token}'), Object.keys(digest.endpoints).join(' '));
  assert.ok(Object.hasOwn(digest.endpoints, 'GET https://x.example.com/api/reset/{:token}'));
  assert.ok(Object.hasOwn(digest.endpoints, 'GET https://x.example.com/magic/{:token}'));
  assert.deepEqual(digest.pages, { p1: 'https://x.example.com/reset/{:token}' }, 'by its title, a URL');
  const text = JSON.stringify(digest);
  for (const token of [jwt, padded, decodeURIComponent(padded), jwt.split('.')[2]]) assert.ok(!text.includes(token), token);
});

check('a frame time on Chrome\'s monotonic clock, as release 1.0.0 recorded it, is no time of day', () => {
  const socket = (frameTime, id) => ({
    startedDateTime: new Date(T).toISOString(),
    time: 5000,
    _resourceType: 'WebSocket',
    _requestId: id,
    request: { method: 'GET', url: 'wss://x.example.com/live', headers: [] },
    response: { status: 101, headers: [], content: {} },
    _webSocketMessages: [{ type: 'receive', time: frameTime, opcode: 1, data: `{"type":"${id}"}` }],
  });
  const stream = (eventTime) => ({ ...make(0, 'GET', 'https://x.example.com/feed', { type: 'EventSource', mime: 'text/event-stream' }), _eventSourceMessages: [{ time: eventTime, eventName: 'tick', data: '{"i":1}' }] });
  const digest = digestEntries([socket(431_234.567, 'old'), socket(T / 1000 + 2, 'new'), stream(431_236.5)]);
  const ws = digest.channels['websocket wss://x.example.com/live'];
  assert.deepEqual([ws.messages['recv type=old'].first, ws.messages['recv type=old'].last], [null, null]);
  assert.deepEqual([ws.messages['recv type=new'].first, ws.messages['recv type=new'].last], [T + 2000, T + 2000]);
  const tick = digest.channels['eventsource https://x.example.com/feed'].messages['recv event=tick'];
  assert.deepEqual([tick.first, tick.last, tick.n], [null, null, 1]);
});

check('a method that is no HTTP method is passed over, and an override that is none is not taken', () => {
  const digest = digestEntries([
    make(0, 'GET X', 'https://x.example.com/api/a'),
    make(10, 'G\u001b]0;pwned\u0007', 'https://x.example.com/api/a'),
    make(20, 'POST', 'https://x.example.com/api/a', { _methodOverride: 'PATCH ME' }),
    make(30, 'post', 'https://x.example.com/api/a', { _methodOverride: 'delete' }),
    make(40, 'PROPFIND', 'https://x.example.com/dav/a'),
  ]);
  assert.equal(digest.entries, 5);
  assert.deepEqual(Object.keys(digest.endpoints).sort(), ['DELETE https://x.example.com/api/a', 'POST https://x.example.com/api/a', 'PROPFIND https://x.example.com/dav/a']);
  assert.equal(digest.endpoints['POST https://x.example.com/api/a'].via, null);
  assert.equal(digest.endpoints['DELETE https://x.example.com/api/a'].via, 'POST');
});

check('split and route rules make an endpoint of each value they read; a literal rule keeps a path', () => {
  const rules = parseRules('split POST /rpc by body:$.method\nroute /index.php by query:page\nliteral /api/v2/2024');
  const digest = digestEntries(
    [
      make(0, 'POST', 'https://x.example.com/rpc', { post: ['application/json', '{"method":"cart.get"}'] }),
      make(10, 'POST', 'https://x.example.com/rpc', { post: ['application/json', '{"method":"cart.add","password":"x"}'] }),
      make(20, 'GET', 'https://x.example.com/index.php?page=orders'),
      make(30, 'GET', 'https://x.example.com/api/v2/2024'),
    ],
    rules,
  );
  assert.deepEqual(Object.keys(digest.endpoints).sort(), [
    'GET https://x.example.com/api/v2/2024',
    'GET https://x.example.com/index.php page=orders',
    'POST https://x.example.com/rpc $.method=cart.add',
    'POST https://x.example.com/rpc $.method=cart.get',
  ]);
});

check('an NDJSON body is read a line at a time: each line has its part in the shapes and the data flows', () => {
  const digest = digestEntries([
    make(0, 'GET', 'https://x.example.com/api/feed', { mime: 'application/x-ndjson', text: '{"id":123456}\n{"id":234567,"next":"page-2"}\n' }),
    make(50, 'GET', 'https://x.example.com/api/items/234567'),
    make(60, 'POST', 'https://x.example.com/api/bulk', { post: ['application/x-ndjson', '{"index":{"_id":"a"}}\n{"title":"Spring update"}\n'] }),
  ]);
  const feed = digest.endpoints['GET https://x.example.com/api/feed'].responses['200 application/x-ndjson'];
  assert.deepEqual([feed.node.n, feed.node.po, feed.node.p.id.n, feed.node.p.next?.n], [2, 2, 2, 1]);
  assert.deepEqual(feed.format, { ndjson: 1 });
  assert.deepEqual(digest.endpoints['GET https://x.example.com/api/items/{:integer}'].flows['path:2'], { 'GET https://x.example.com/api/feed\t200\t$.id': 1 }, 'the second line\'s id');
  const bulk = digest.endpoints['POST https://x.example.com/api/bulk'].body;
  assert.deepEqual([bulk.n, Object.keys(bulk.p).sort()], [2, ['index', 'title']]);
});

check('a URL loaded as a document and fetched as an API call is one API endpoint, whichever came first', () => {
  const page = (ms) => make(ms, 'GET', 'https://x.example.com/orders/42', { type: 'Document', mime: 'text/html', text: '<title>Order 42 – Shop</title>' });
  const fetched = (ms) => make(ms, 'GET', 'https://x.example.com/orders/42?format=json', { text: '{"id":42}' });
  for (const entries of [[page(0), fetched(10)], [fetched(0), page(10)]]) {
    const e = digestEntries(entries).endpoints['GET https://x.example.com/orders/{:integer}'];
    assert.deepEqual([e.kind, e.calls, e.type], ['api', 2, { document: 1, fetch: 1 }]);
    assert.deepEqual(Object.keys(e.responses), ['200 application/json'], 'the API call\'s response');
    assert.deepEqual(Object.keys(e.query), ['format']);
    assert.deepEqual(e.titles, { Shop: 1 }, 'and the document\'s title');
  }
});

check('a flow needs its source to have ended before, and within 30 minutes', () => {
  const list = (ms) => make(ms, 'GET', 'https://x.example.com/api/orders', { text: '{"items":[{"id":12345}]}' });
  const one = (ms) => make(ms, 'GET', 'https://x.example.com/api/orders/12345');
  const flowed = (entries) => digestEntries(entries).endpoints['GET https://x.example.com/api/orders/{:integer}'].flows['path:2'] ?? null;
  assert.deepEqual(flowed([list(0), one(20)]), { 'GET https://x.example.com/api/orders\t200\t$.items[].id': 1 });
  assert.equal(flowed([one(0), list(5)]), null, 'the list came after');
  assert.equal(flowed([list(0), one(31 * 60_000)]), null, 'more than 30 minutes later');
});

console.log('digest');
console.log(results.join('\n'));
