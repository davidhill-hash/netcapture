// Path templating (cli/inventory/templates.mjs) and the rules file
// (cli/inventory/rules.mjs): segments a value's shape makes sure of (UUIDs of
// any version, v7 included, ULIDs, ObjectIds, hex, dates, prefixed ids,
// integers, int64, tokens, JWTs and padded base64), hashed asset names,
// hash routes, three or more literal siblings whose responses agree, never
// a reserved word, the concrete path winning over a template, an id and a
// slug merged into one parameter, parameter names, and the rules: path,
// literal, split, route and ignore.
//
//   node cli/tests/inventory/templates.test.mjs

import assert from 'node:assert/strict';

import { parseRules, ruleMatchesPath } from '../../inventory/rules.mjs';
import { buildTemplates, screenSkeleton, segmentShape, singular, skeletonOf } from '../../inventory/templates.mjs';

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

check('a value shape makes a segment a parameter', () => {
  const cases = {
    '42': 'integer',
    '0': 'integer',
    '1234567890123456789': 'int64',
    '0190a5f0-7c3e-7d4a-9b1e-3f2a1c0d9e8f': 'uuid', // v7
    'f47ac10b-58cc-4372-a567-0e02b2c3d479': 'uuid', // v4
    '01ARZ3NDEKTSV4RRFFQ69G5FAV': 'ulid',
    '507f1f77bcf86cd799439011': 'objectid',
    '3f9a1c2e5b7d9f00': 'hex',
    '2026-10-27': 'date',
    '2026-10-27T14:17:55Z': 'date-time',
    '2026-10-27T14:17:55.418+02:00': 'date-time',
    'INV-00123': 'prefixed',
    cus_9s8d7f6gQ: 'prefixed',
    a8f3k2l9d0s7j6h5g4f3: 'token',
    'aB3dE5fG7hJ9kL1mN3pQ5rS': 'token',
  };
  for (const [segment, shape] of Object.entries(cases)) assert.equal(segmentShape(segment), shape, segment);
  for (const segment of ['orders', 'api', 'v2', 'new', 'spring-update', 'page-2', 'deadbeef', 'abcdefabcdefabcdef', 'index.php', '2024-spring-update-for-all', 'my-very-long-post-title-here', '']) {
    assert.equal(segmentShape(segment), null, segment);
  }
  assert.equal(segmentShape('app.3f9a1c2e.js'), 'asset');
  assert.equal(segmentShape('3f9a1c2e5b7d.css'), 'asset');
});

check('a path names its parameters once whatever the method, from the shapes of them all or a rule', () => {
  const o = 'https://shop.example.com';
  const t = buildTemplates([
    { method: 'GET', origin: o, path: '/api/reports/{:date}', calls: 3 },
    { method: 'DELETE', origin: o, path: '/api/reports/{:integer}', calls: 1 },
    { method: 'GET', origin: o, path: '/api/reports/new', calls: 1 },
    { method: 'GET', origin: o, path: '/carts/{:token}/items', calls: 1 },
    { method: 'POST', origin: o, path: '/carts/{:token}/items', calls: 1 },
  ], parseRules('path POST /carts/{cart}/items'));
  assert.equal(t.get(`GET ${o}/api/reports/{:date}`).path, '/api/reports/{reportId}');
  assert.deepEqual(t.get(`GET ${o}/api/reports/{:date}`).params, [{ name: 'reportId', index: 2, shapes: ['date'], source: 'values' }]);
  assert.equal(t.get(`DELETE ${o}/api/reports/{:integer}`).path, '/api/reports/{reportId}');
  assert.equal(t.get(`GET ${o}/api/reports/new`).path, '/api/reports/new', 'a literal path stays one');
  assert.equal(t.get(`POST ${o}/carts/{:token}/items`).path, '/carts/{cart}/items');
  assert.equal(t.get(`GET ${o}/carts/{:token}/items`).path, '/carts/{cart}/items', 'the rule names it for every method');
});

check('a JWT and padded or URL-unsafe base64 are tokens, as the masker reads them, never literal segments', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const padded = 'q8Zk3Lm0PpRr7Tt2Vv9XxYy%2BZz1Aa4Bb%3D%3D';
  assert.equal(segmentShape(jwt), 'token');
  assert.equal(segmentShape(padded), 'token');
  assert.equal(segmentShape('dGhpcyBpcyBhIHJlc2V0IGxpbms='), 'token');
  assert.deepEqual(skeletonOf(`https://shop.example.com/api/auth/magic/${jwt}`), { origin: 'https://shop.example.com', path: '/api/auth/magic/{:token}' });
  assert.deepEqual(skeletonOf(`https://shop.example.com/api/reset/${padded}`), { origin: 'https://shop.example.com', path: '/api/reset/{:token}' });
  assert.equal(screenSkeleton(`https://shop.example.com/app#/reset/${padded}`), 'https://shop.example.com/app#/reset/{:token}');
  for (const segment of ['my-very-long-post-title-here', '2024-spring-update-for-all', 'index.php', 'release-notes.v2.html']) assert.equal(segmentShape(segment), null, segment);
});

check('a skeleton keeps the origin, replaces what it is sure of, and leaves the rest literal', () => {
  assert.deepEqual(skeletonOf('https://shop.example.com/api/orders/1001?x=1#top'), { origin: 'https://shop.example.com', path: '/api/orders/{:integer}' });
  assert.deepEqual(skeletonOf('https://shop.example.com:8443/posts/spring-update/'), { origin: 'https://shop.example.com:8443', path: '/posts/spring-update/' });
  assert.deepEqual(skeletonOf('wss://shop.example.com/live'), { origin: 'wss://shop.example.com', path: '/live' });
  assert.equal(skeletonOf('data:text/plain,x'), null);
  assert.equal(skeletonOf('not a url'), null);
  // A segment percent-encoded is compared decoded, and kept as written.
  assert.deepEqual(skeletonOf('https://example.com/files/%32%30%32%36'), { origin: 'https://example.com', path: '/files/{:integer}' });
  assert.deepEqual(skeletonOf('https://example.com/a%7Bb%7D'), { origin: 'https://example.com', path: '/a%7Bb%7D' });
});

check('a literal rule keeps a path literal, whatever its segments look like', () => {
  const rules = parseRules('literal /api/v2/2024\nliteral GET https://example.com/years/2025');
  assert.equal(skeletonOf('https://example.com/api/v2/2024', { rules, method: 'GET' }).path, '/api/v2/2024');
  assert.equal(skeletonOf('https://example.com/years/2025', { rules, method: 'GET' }).path, '/years/2025');
  assert.equal(skeletonOf('https://example.com/years/2025', { rules, method: 'POST' }).path, '/years/{:integer}');
  assert.equal(skeletonOf('https://other.example.com/years/2025', { rules, method: 'GET' }).path, '/years/{:integer}');
});

check('hash routes are templated as paths; other fragments are anchors', () => {
  assert.equal(screenSkeleton('https://app.example.com/#/orders/42'), 'https://app.example.com/#/orders/{:integer}');
  assert.equal(screenSkeleton('https://app.example.com/app#!/users/0190a5f0-7c3e-7d4a-9b1e-3f2a1c0d9e8f/edit'), 'https://app.example.com/app#!/users/{:uuid}/edit');
  assert.equal(screenSkeleton('https://app.example.com/docs#install'), 'https://app.example.com/docs');
  assert.equal(screenSkeleton('https://app.example.com/orders/7?tab=x'), 'https://app.example.com/orders/{:integer}');
});

check('parameter names: the singular of the segment before, else what the value is', () => {
  for (const [plural, one] of Object.entries({ orders: 'order', categories: 'category', addresses: 'address', boxes: 'box', status: 'status', posts: 'post', 'line-items': 'lineItem', user_profiles: 'userProfile', people: 'person', news: 'news' })) {
    assert.equal(singular(plural), one, plural);
  }
});

/** buildTemplates() over request facts written short: [method, origin + path, keys of the JSON response]. */
const build = (list, rules = parseRules('')) =>
  buildTemplates(
    list.map(([method, url, keys = null, calls = 1]) => {
      const { origin, path } = skeletonOf(url, { rules, method });
      return { method, origin, path, calls, keys: keys && new Set(keys) };
    }),
    rules,
  );
const name = (templates, method, url) => {
  const { origin, path } = skeletonOf(url);
  return templates.get(`${method} ${origin}${path}`)?.path;
};

check('value-shaped segments are named after the segment before them', () => {
  const t = build([
    ['GET', 'https://shop.example.com/api/orders/1001'],
    ['GET', 'https://shop.example.com/api/orders/1001/lines/7'],
    ['GET', 'https://shop.example.com/api/users/0190a5f0-7c3e-7d4a-9b1e-3f2a1c0d9e8f'],
    ['GET', 'https://shop.example.com/api/reports/2026-10-27'],
    ['GET', 'https://shop.example.com/api/{x}/12'],
    ['GET', 'https://shop.example.com/12/34'],
    ['GET', 'https://shop.example.com/api/accounts/1234567890123456789'],
  ]);
  assert.equal(name(t, 'GET', 'https://shop.example.com/api/orders/1001'), '/api/orders/{orderId}');
  assert.equal(name(t, 'GET', 'https://shop.example.com/api/orders/1001/lines/7'), '/api/orders/{orderId}/lines/{lineId}');
  assert.equal(name(t, 'GET', 'https://shop.example.com/api/users/0190a5f0-7c3e-7d4a-9b1e-3f2a1c0d9e8f'), '/api/users/{userId}');
  assert.equal(name(t, 'GET', 'https://shop.example.com/api/reports/2026-10-27'), '/api/reports/{date}');
  assert.equal(name(t, 'GET', 'https://shop.example.com/12/34'), '/{id}/{id2}');
  const long = t.get(`GET https://shop.example.com${skeletonOf('https://shop.example.com/api/accounts/1234567890123456789').path}`);
  assert.deepEqual(long.params, [{ name: 'accountId', index: 2, shapes: ['int64'], source: 'values' }]);
});

check('three literal siblings whose responses agree become one parameter; reserved words and lone pairs do not', () => {
  const post = ['id', 'title', 'body', 'author'];
  const t = build([
    ['GET', 'https://blog.example.com/api/posts/spring-update', post],
    ['GET', 'https://blog.example.com/api/posts/summer-plans', post],
    ['GET', 'https://blog.example.com/api/posts/winter-notes', [...post, 'tags']],
    ['GET', 'https://blog.example.com/api/posts/new', ['form']],
    ['GET', 'https://blog.example.com/api/posts/search', ['results']],
    ['GET', 'https://blog.example.com/api/tags/alpha-one', ['id']],
    ['GET', 'https://blog.example.com/api/tags/beta-two', ['id']],
  ]);
  assert.equal(name(t, 'GET', 'https://blog.example.com/api/posts/spring-update'), '/api/posts/{slug}');
  assert.equal(name(t, 'GET', 'https://blog.example.com/api/posts/winter-notes'), '/api/posts/{slug}');
  assert.equal(t.get('GET https://blog.example.com/api/posts/spring-update').params[0].source, 'siblings');
  assert.equal(name(t, 'GET', 'https://blog.example.com/api/posts/new'), '/api/posts/new', 'a reserved word stays');
  assert.equal(name(t, 'GET', 'https://blog.example.com/api/posts/search'), '/api/posts/search');
  assert.equal(name(t, 'GET', 'https://blog.example.com/api/tags/alpha-one'), '/api/tags/alpha-one', 'two siblings are not enough');
});

check('siblings whose responses disagree, or that do not look like values, stay literal', () => {
  const t = build([
    ['GET', 'https://example.com/api/cart', ['cart']],
    ['GET', 'https://example.com/api/orders', ['items']],
    ['GET', 'https://example.com/api/session', ['user']],
    ['GET', 'https://example.com/p/alpha-1', ['a']],
    ['GET', 'https://example.com/p/beta-2', ['b']],
    ['GET', 'https://example.com/p/gamma-3', ['c']],
    ['GET', 'https://example.com/q/alpha-1'],
    ['GET', 'https://example.com/q/beta-2'],
    ['GET', 'https://example.com/q/gamma-3'],
  ]);
  assert.equal(name(t, 'GET', 'https://example.com/api/cart'), '/api/cart');
  assert.equal(name(t, 'GET', 'https://example.com/p/alpha-1'), '/p/alpha-1', 'their responses share no keys');
  assert.equal(name(t, 'GET', 'https://example.com/q/alpha-1'), '/q/alpha-1', 'no response to compare');
});

check('a concrete path wins over a template, and an id and a slug merge into one parameter of both types', () => {
  const t = build([
    ['GET', 'https://blog.example.com/posts/42'],
    ['GET', 'https://blog.example.com/posts/new'],
    ['GET', 'https://blog.example.com/posts/spring-update', ['id', 'title']],
    ['GET', 'https://blog.example.com/posts/summer-plans', ['id', 'title']],
    ['GET', 'https://blog.example.com/posts/winter-notes', ['id', 'title']],
  ]);
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/new'), '/posts/new');
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/42'), '/posts/{postId}');
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/spring-update'), '/posts/{postId}');
  assert.deepEqual(t.get(`GET https://blog.example.com${skeletonOf('https://blog.example.com/posts/42').path}`).params[0].shapes, ['integer', 'slug']);
});

check('the rules: a path template names what it matches, ignore drops an origin, and both match by method and origin', () => {
  const rules = parseRules(['# comments and blank lines are skipped', '', 'path /posts/{slug}', 'path POST https://shop.example.com/carts/{cartToken}/items', 'ignore origin metrics.example.com'].join('\n'));
  const t = build(
    [
      ['GET', 'https://blog.example.com/posts/spring-update'],
      ['GET', 'https://blog.example.com/posts/7'],
      ['POST', 'https://shop.example.com/carts/abc/items'],
      ['GET', 'https://shop.example.com/carts/abc/items'],
    ],
    rules,
  );
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/spring-update'), '/posts/{slug}');
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/7'), '/posts/{slug}');
  assert.equal(t.get('GET https://blog.example.com/posts/spring-update').params[0].source, 'rules');
  assert.equal(name(t, 'POST', 'https://shop.example.com/carts/abc/items'), '/carts/{cartToken}/items');
  assert.equal(name(t, 'GET', 'https://shop.example.com/carts/abc/items'), '/carts/abc/items');
  assert.equal(rules.ignores('https://metrics.example.com'), true);
  assert.equal(rules.ignores('http://metrics.example.com:8080'), true);
  assert.equal(rules.ignores('https://shop.example.com'), false);
});

check('a literal rule keeps the paths it names as they are: no sibling of theirs, nor a path rule, makes them a template', () => {
  const post = ['id', 'title', 'body'];
  const t = build(
    [
      ['GET', 'https://blog.example.com/posts/spring-update', post],
      ['GET', 'https://blog.example.com/posts/summer-plans', post],
      ['GET', 'https://blog.example.com/posts/winter-notes', post],
      ['GET', 'https://blog.example.com/posts/archive', post],
      ['GET', 'https://blog.example.com/tags/alpha-one', ['id']],
      ['GET', 'https://blog.example.com/tags/beta-two', ['id']],
      ['GET', 'https://blog.example.com/tags/gamma-three', ['id']],
    ],
    parseRules('literal /posts/archive\nliteral /tags/alpha-one'),
  );
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/archive'), '/posts/archive');
  assert.equal(name(t, 'GET', 'https://blog.example.com/posts/spring-update'), '/posts/{slug}', 'its siblings still are one');
  assert.equal(name(t, 'GET', 'https://blog.example.com/tags/beta-two'), '/tags/beta-two', 'nor does it count as one of three');
  const ruled = build([['GET', 'https://blog.example.com/posts/spring-update'], ['GET', 'https://blog.example.com/posts/archive']], parseRules('path /posts/{slug}\nliteral /posts/archive'));
  assert.equal(name(ruled, 'GET', 'https://blog.example.com/posts/archive'), '/posts/archive');
  assert.equal(name(ruled, 'GET', 'https://blog.example.com/posts/spring-update'), '/posts/{slug}');
});

check('split and route rules name what discriminates a request, and match the paths they name', () => {
  const rules = parseRules('split POST /rpc by body:$.method\nroute /index.php by query:page\nsplit POST https://api.example.com/v1 by header:x-action');
  assert.deepEqual(rules.split.map(({ method, origin, path, by }) => ({ method, origin, path, by })), [
    { method: 'POST', origin: null, path: '/rpc', by: { in: 'body', at: '$.method' } },
    { method: 'POST', origin: 'https://api.example.com', path: '/v1', by: { in: 'header', at: 'x-action' } },
  ]);
  assert.deepEqual(rules.route.map(({ path, by }) => ({ path, by })), [{ path: '/index.php', by: { in: 'query', at: 'page' } }]);
  assert.equal(ruleMatchesPath(rules.route[0], 'GET', 'https://example.com', '/index.php'), true);
  assert.equal(ruleMatchesPath(rules.split[0], 'GET', 'https://example.com', '/rpc'), false);
  assert.match(rules.digestKey, /^[0-9a-f]{16}$/);
  assert.equal(parseRules('path /a/{b}').digestKey, parseRules('').digestKey, 'rules applied when merging leave digests as they are');
  assert.notEqual(parseRules('literal /a/1').digestKey, parseRules('').digestKey);
});

check('a rules file that cannot be read says where', () => {
  assert.throws(() => parseRules('path /a/{b}\nbogus /b'), /line 2: unknown rule "bogus"/);
  assert.throws(() => parseRules('path /a/b'), /line 1: a path rule names at least one parameter/);
  assert.throws(() => parseRules('path posts/{slug}'), /line 1: .*begin with \//);
  assert.throws(() => parseRules('split POST /rpc'), /line 1: split takes/);
  assert.throws(() => parseRules('split POST /rpc by cookie:x'), /line 1: .*body:, query: or header:/);
  assert.throws(() => parseRules('ignore host x'), /line 1: ignore takes/);
  assert.throws(() => parseRules('attr data-x'), /line 1: attr takes/);
  assert.throws(() => parseRules('attr data-x opens .class'), /line 1: attr takes/);
  assert.throws(() => parseRules('attr data-x means'), /line 1: attr takes .*not "means"/);
  assert.throws(() => parseRules('attr data-x request'), /line 1: attr \.\.\. request takes a method/);
  assert.throws(() => parseRules('attr "x" click'), /line 1: "\\"x\\"" is not an attribute's name/);
});

check('attr rules add to the conventions table, before its own entries, and change what a digest holds', () => {
  const rules = parseRules('attr data-bs-target opens #id\nattr data-post request POST\nattr @tap click\nattr data-method link');
  assert.deepEqual(rules.attr, [
    { name: 'data-bs-target', means: 'opens' },
    { name: 'data-post', means: 'request', method: 'POST' },
    { name: '@tap', means: 'click' },
    { name: 'data-method', means: 'link' },
  ]);
  assert.deepEqual(rules.conventions.slice(0, 4), rules.attr);
  assert.ok(rules.conventions.some((e) => e.name === 'data-method' && e.means === 'method'), 'the table\'s own entry is still there, after the rule');
  assert.equal(parseRules('').conventions.length, rules.conventions.length - 4);
  assert.notEqual(parseRules('attr data-x click').digestKey, parseRules('').digestKey);
});

console.log('templates');
console.log(results.join('\n'));
