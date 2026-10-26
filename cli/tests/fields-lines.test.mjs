// How `netcapture fields` prints the map from the fields on screen to the
// fields of an API (cli/lib/fields.mjs): the requests that carry a value
// entered on the page, from link events and index rows only, each with what
// the value was entered in and where it went; strings a page wrote printed
// so they cannot pass for anything else; --grep and the JSON form.
//
//   node cli/tests/fields-lines.test.mjs

import assert from 'node:assert/strict';

import { plain } from '../lib/events.mjs';
import { enteredIn, fieldJson, fieldLines, fieldMap, linkNote, linksRecorded, requestLine } from '../lib/fields.mjs';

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

let n = 0;
const ev = (fields) => ({ n: n++, seq: 1, id: `q7m2xa.${n}`, t: 1_789_208_121_000 + n, tab: 3, ...fields });
const email = ev({ kind: 'input', state: 'commit', role: 'textbox', name: 'Email', field: 'session[email]', value: 'ada@example.com' });
const password = ev({ kind: 'input', state: 'commit', role: 'textbox', name: 'Password', field: 'session[password]', value: { masked: 'password' } });
const search = ev({ kind: 'input', state: 'commit', role: 'searchbox', name: 'Search posts', field: 'q', value: 'draft' });
const status = ev({ kind: 'input', state: 'commit', role: 'combobox', name: 'Status', field: 'post[status]', value: 'published', selected: ['Published'] });
const category = ev({ kind: 'input', state: 'commit', role: 'combobox', name: 'Category', via: 'option', value: 'News', optionValue: 'cat-news' });
const cover = ev({ kind: 'file', name: 'Cover image', field: 'post[cover]', via: 'picker', files: [{ name: 'cover.jpg', size: 2048 }] });
const tag = ev({ kind: 'dialog', dialog: 'prompt', message: 'New tag', result: true, value: 'gardening' });
const link = (entered, req, at, match = 'exact', extra = {}) => ev({ kind: 'link', e: entered.id, req, at, match, ...extra });
const EVENTS = [
  email,
  password,
  link(email, 'R214', 'form:session[email]'),
  link(password, 'R214', 'form:session[password]', 'exact', { masked: 'password' }),
  search,
  link(search, 'R402', 'query:q', 'prefix'),
  link(search, 'R403', 'query:q', 'typing'),
  status,
  category,
  cover,
  link(status, 'R618', 'body:$.post.status', 'option'),
  link(category, 'R618', 'body:$.post.category', 'option'),
  link(cover, 'R622', 'part:post[cover]'),
  tag,
  link(tag, 'G1', 'body:$.variables.name'),
  link(email, 'WS1', 'ws:3:$.email', 'case'),
  link(email, 'GONE', 'path:2', 'digits'),
];
const INDEX = [
  { n: 214, req: 'R214', method: 'POST', url: 'https://blog.example.com/session' },
  // A redirect's hops share the request id: the first names it.
  { n: 215, req: 'R214', method: 'GET', url: 'https://blog.example.com/admin' },
  { n: 402, req: 'R402', method: 'GET', url: 'https://blog.example.com/api/lookup?q=dra' },
  { n: 403, req: 'R403', method: 'POST', url: 'https://blog.example.com/api/autosave' },
  { n: 618, req: 'R618', method: 'PATCH', url: 'https://blog.example.com/api/posts/42' },
  { n: 622, req: 'R622', method: 'POST', url: 'https://blog.example.com/admin/posts/42/cover' },
  { n: 700, req: 'G1', method: 'POST', url: 'https://blog.example.com/graphql' },
  { n: 20, req: 'WS1', method: 'GET', url: 'wss://blog.example.com/live' },
  { n: 900, req: 'OTHER', method: 'GET', url: 'https://blog.example.com/' },
];

check('the map lists the requests that carry a value, in index order, each named by its first row, then those the index does not hold', () => {
  const map = fieldMap(EVENTS, INDEX);
  assert.deepEqual(
    map.requests.map((r) => [r.row?.n ?? null, r.req, r.links.length]),
    [[20, 'WS1', 1], [214, 'R214', 2], [402, 'R402', 1], [403, 'R403', 1], [618, 'R618', 2], [622, 'R622', 1], [700, 'G1', 1], [null, 'GONE', 1]],
  );
});

check('fields prints each request, then what each value was entered in, where it went and how, in columns', () => {
  assert.deepEqual(fieldLines(fieldMap(EVENTS, INDEX)), [
    '8 requests carry values entered on the page',
    'r20  GET     wss://blog.example.com/live',
    '        e0  textbox "Email" [field=session[email]]  ws:3:$.email  (other case)',
    'r214  POST    https://blog.example.com/session',
    '        e0  textbox "Email" [field=session[email]]        form:session[email]',
    '        e1  textbox "Password" [field=session[password]]  form:session[password]  <masked password>',
    'r402  GET     https://blog.example.com/api/lookup?q=dra',
    '        e2  searchbox "Search posts" [field=q]  query:q  (prefix while typing)',
    'r403  POST    https://blog.example.com/api/autosave',
    '        e2  searchbox "Search posts" [field=q]  query:q  (while typing)',
    'r618  PATCH   https://blog.example.com/api/posts/42',
    '        e3  combobox "Status" [field=post[status]]  body:$.post.status  (option "Published" = "published")',
    '        e4  combobox "Category"                     body:$.post.category  (option "News" = "cat-news")',
    'r622  POST    https://blog.example.com/admin/posts/42/cover',
    '        e5  file "Cover image" [field=post[cover]]  part:post[cover]  ("cover.jpg")',
    'r700  POST    https://blog.example.com/graphql',
    '        e6  prompt "New tag"  body:$.variables.name',
    'r?    req GONE  (not in the index)',
    '        e0  textbox "Email" [field=session[email]]  path:2  (digits only)',
  ]);
});

check("a redirect's links are each under the hop their place is in: a URL's in the first hop whose URL has it, a body's in the first that sent one", () => {
  // GET /search?q=spring, answered 301 to /search/spring; POST /session, answered 302 to /admin.
  const box = { n: 0, id: 'r9.1', kind: 'input', state: 'commit', role: 'searchbox', name: 'Search', field: 'q', value: 'spring' };
  const hop = (n, req, at) => ({ n, id: `r9.${n + 1}`, kind: 'link', e: box.id, req, at, match: 'exact' });
  const events = [box, hop(1, 'R12', 'query:q'), hop(2, 'R12', 'path:1'), hop(3, 'R30', 'form:q'), hop(4, 'R30', 'query:missing')];
  const index = [
    { n: 12, req: 'R12', method: 'GET', url: 'https://blog.example.com/search?q=spring', posted: false },
    { n: 13, req: 'R12', method: 'GET', url: 'https://blog.example.com/search/spring', posted: false },
    { n: 30, req: 'R30', method: 'POST', url: 'https://blog.example.com/session', posted: true },
    { n: 31, req: 'R30', method: 'GET', url: 'https://blog.example.com/admin?q=spring', posted: false },
  ];
  assert.deepEqual(
    fieldMap(events, index).requests.map((r) => [r.row.n, r.links.map((l) => l.link.at)]),
    [[12, ['query:q']], [13, ['path:1']], [30, ['form:q', 'query:missing']]],
  );
});

check('a masked choice says it was an option and nothing of it; an event not in the capture is named so', () => {
  assert.equal(linkNote({ match: 'option', masked: 'credential' }, { kind: 'input', via: 'option', value: { masked: 'credential' } }), '(option)  <masked credential>');
  assert.equal(enteredIn(null), 'an event not in the capture');
  const map = fieldMap([{ n: 0, id: 'x.1', kind: 'link', e: 'x.0', req: 'R1', at: 'form:a' }], [{ n: 1, req: 'R1', method: 'POST', url: 'https://blog.example.com/' }]);
  assert.deepEqual(fieldLines(map).slice(1), ['r1  POST    https://blog.example.com/', '        e?  an event not in the capture  form:a']);
  assert.deepEqual(fieldLines(fieldMap([], INDEX)), ['no request carries a value entered on the page']);
  assert.equal(fieldLines(fieldMap(EVENTS.slice(0, 4), INDEX))[0], '1 request carries values entered on the page');
});

check('--grep keeps the links whose line, or whose request\'s line, it finds, case-insensitively', () => {
  assert.deepEqual(fieldLines(fieldMap(EVENTS, INDEX), { grep: 'PASSWORD' }), [
    '1 request carries values entered on the page',
    'r214  POST    https://blog.example.com/session',
    '        e1  textbox "Password" [field=session[password]]  form:session[password]  <masked password>',
  ]);
  assert.deepEqual(fieldLines(fieldMap(EVENTS, INDEX), { grep: 'graphql' }).slice(1), ['r700  POST    https://blog.example.com/graphql', '        e6  prompt "New tag"  body:$.variables.name']);
});

check('what a page wrote is printed quoted and escaped when it is not plain: names, places, URLs, request ids', () => {
  const hostile = ev({ kind: 'input', state: 'commit', role: 'textbox', name: 'Title\u001b[2J', field: 'a b', value: 'x' });
  const map = fieldMap([hostile, ev({ kind: 'link', e: hostile.id, req: 'R1 "x"', at: 'body:$["first name"]', match: 'exact' })], [{ n: 5, req: 'R1 "x"', method: 'POST', url: 'https://blog.example.com/a b' }]);
  const lines = fieldLines(map);
  assert.ok(!lines.join('\n').includes('\u001b'), lines.join('\n'));
  assert.equal(lines[1], 'r5  POST    "https://blog.example.com/a b"');
  assert.equal(lines[2], '        e17  textbox "Title\\u001b[2J" [field="a b"]  "body:$[\\"first name\\"]"');
  assert.equal(requestLine({ row: null, req: 'R1 "x"' }), 'r?    req "R1 \\"x\\""  (not in the index)');
  assert.equal(plain('x'.repeat(200), 20), `${'x'.repeat(19)}…`);
});

check('--format json gives each request with its row, and each link with what it was entered in', () => {
  const json = fieldJson(fieldMap(EVENTS, INDEX));
  assert.deepEqual(json[1], {
    n: 214,
    req: 'R214',
    method: 'POST',
    url: 'https://blog.example.com/session',
    fields: [
      { e: 0, id: 'q7m2xa.1', kind: 'input', role: 'textbox', name: 'Email', field: 'session[email]', at: 'form:session[email]', match: 'exact', masked: null },
      { e: 1, id: 'q7m2xa.2', kind: 'input', role: 'textbox', name: 'Password', field: 'session[password]', at: 'form:session[password]', match: 'exact', masked: 'password' },
    ],
  });
  assert.equal(json.at(-1).n, null);
});

check('value links were recorded only by a capture whose policy has page activity on, and not turned off', () => {
  assert.equal(linksRecorded({ policy: { v: 1, actions: true } }), true);
  assert.equal(linksRecorded({ policy: { v: 1, actions: false } }), false);
  assert.equal(linksRecorded({ policy: { v: 1, actions: true, off: { actions: 'extension' } } }), false);
  assert.equal(linksRecorded({ bodies: 'text' }), false, 'a capture of release 1.0, with no policy');
  assert.equal(linksRecorded(null), false);
});

console.log('fields lines');
console.log(results.join('\n'));
