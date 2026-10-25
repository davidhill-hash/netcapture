// Value links (links.js): the leaves read from requests and frames, how
// values compare, the windows and rings, links made from either side, and
// the caps. links.js is pure, so it runs in Node with a clock of its own.
//
//   node extension/tests/links.test.mjs

import assert from 'node:assert/strict';

import { LINKS, MATCHES, ValueLinker, frameLeaves, matchOf, requestLeaves } from '../links.js';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the events, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the events before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const T0 = 1_789_208_120_000;
const TAB = 3;

/** A linker on a clock of its own, and the events it emits. */
function makeLinker(limits = LINKS) {
  const env = { clock: T0, events: [] };
  let n = 0;
  const linker = new ValueLinker({
    emit: (fields) => {
      const event = { id: `k3f9qa.${++n}`, ...fields };
      for (const key of Object.keys(event)) if (event[key] === undefined) delete event[key];
      env.events.push(event);
      return event;
    },
    now: () => env.clock,
    limits,
  });
  const links = () => env.events.filter((e) => e.kind === 'link');
  return { linker, env, links };
}

/** A HAR entry, as capture.js emits it before masking. */
function entry({ url = 'https://blog.example.com/api/sink', method = 'POST', t = T0, req = 'R1', tab = TAB, body, type = 'application/json', base64 = false } = {}) {
  const request = { method, url, headers: [] };
  if (body != null) request.postData = { mimeType: type, text: body, ...(base64 ? { _encoding: 'base64' } : {}) };
  return { startedDateTime: new Date(t).toISOString(), request, _requestId: req, _tabId: tab };
}

/** A commit as page.js hands it over. */
const commit = (fields) => ({ tab: TAB, e: 'k3f9qa.1', t: T0, ...fields });

const ats = (leaves) => leaves.map((l) => `${l.at}=${l.value}`);
const linkOf = (l) => `${l.e} ${l.req} ${l.at} ${l.match}${l.masked ? ` masked:${l.masked}` : ''}`;

// --- leaves --------------------------------------------------------------------

check('a URL gives its query fields, decoded (+ as a space), and its path segments by index', () => {
  const leaves = requestLeaves(entry({ method: 'GET', url: 'https://blog.example.com/admin/posts/spring%20update?q=spring+up&tag=a%26b#top' }));
  assert.deepEqual(ats(leaves), ['query:q=spring up', 'query:tag=a&b', 'path:0=admin', 'path:1=posts', 'path:2=spring update']);
});

check('a urlencoded body gives form fields; one holding JSON, its values one level down', () => {
  const body = 'post%5Btitle%5D=Spring+update&_method=PATCH&data=%7B%22slug%22%3A%22spring%22%7D';
  assert.deepEqual(ats(requestLeaves(entry({ body, type: 'application/x-www-form-urlencoded' }))), [
    'path:0=api',
    'path:1=sink',
    'form:post[title]=Spring update',
    'form:_method=PATCH',
    'form:data={"slug":"spring"}',
    'form:data>$.slug=spring',
  ]);
});

check('a JSON body gives its paths, booleans as booleans, and a JSON string inside a value one level down', () => {
  const body = JSON.stringify({ post: { title: 'Spring', status: 'draft', featured: true, n: 42 }, tags: ['a', 'b'], meta: JSON.stringify({ note: 'deep' }) });
  const leaves = requestLeaves(entry({ url: 'https://blog.example.com/x', body }));
  assert.deepEqual(ats(leaves), [
    'path:0=x',
    'body:$.post.title=Spring',
    'body:$.post.status=draft',
    'body:$.post.featured=true',
    'body:$.post.n=42',
    'body:$.tags[0]=a',
    'body:$.tags[1]=b',
    'body:$.meta={"note":"deep"}',
    'body:$.meta>$.note=deep',
  ]);
  assert.deepEqual(leaves.filter((l) => l.bool).map((l) => l.at), ['body:$.post.featured']);
});

check('GraphQL: the variables of a mutation by their JSON paths, and string arguments written into its query', () => {
  const body = JSON.stringify({ operationName: 'AddTag', query: 'mutation AddTag($name: String!) { addTag(name: $name, colour: "teal") { id } }', variables: { name: 'spring' } });
  const leaves = ats(requestLeaves(entry({ url: 'https://app.example.test/graphql', body })));
  assert.ok(leaves.includes('body:$.variables.name=spring'), leaves.join(' '));
  assert.ok(leaves.includes('body:$.query>colour=teal'), leaves.join(' '));
  // A GET sends its variables in the query string.
  const get = ats(requestLeaves(entry({ method: 'GET', url: `https://app.example.test/graphql?operationName=Post&variables=${encodeURIComponent('{"slug":"spring"}')}` })));
  assert.ok(get.includes('query:variables>$.slug=spring'), get.join(' '));
});

check('an XML body gives its elements and attributes by path, as body:/post/title and body:/post/@id', () => {
  const body = '<?xml version="1.0"?><post id="p42"><title>Spring update</title><tags><tag>garden</tag><tag>spring</tag></tags></post>';
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/x', body, type: 'application/xml' }))), [
    'path:0=x',
    'body:/post/@id=p42',
    'body:/post/title=Spring update',
    'body:/post/tags/tag=garden',
    'body:/post/tags/tag=spring',
  ]);
});

check('an XML value is read as the server reads it: references decoded, CDATA sections joined with the text around them', () => {
  const body = '<post id="p&#52;2" by="Ada &amp; Bo"><title>Fish &amp; chips &#x26; peas</title><body>Spring<![CDATA[ & <summer>]]> notes</body></post>';
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/x', body, type: 'application/xml' }))), [
    'path:0=x',
    'body:/post/@id=p42',
    'body:/post/@by=Ada & Bo',
    'body:/post/title=Fish & chips & peas',
    'body:/post/body=Spring & <summer> notes',
  ]);
});

check('a GraphQL document sent as application/graphql gives its string arguments by name, body:<argument>', () => {
  const body = 'mutation AddTag { addTag(name: "gardening", colour: "teal") { id } }';
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://app.example.test/graphql', body, type: 'application/graphql' }))), ['path:0=graphql', 'body:name=gardening', 'body:colour=teal']);
});

const BOUNDARY = '----nc7xq';
const multipart = (parts) =>
  `${parts.map(([head, value]) => `--${BOUNDARY}\r\n${head}\r\n\r\n${value}\r\n`).join('')}--${BOUNDARY}--\r\n`;

check('a multipart body gives its text parts and the file names of its file parts, as part:<name>', () => {
  const body = multipart([
    ['Content-Disposition: form-data; name="caption"', 'Cover for spring'],
    ['Content-Disposition: form-data; name="post[cover]"; filename="cover.jpg"\r\nContent-Type: image/jpeg', 'JPEGBYTES'],
  ]);
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/u', body, type: `multipart/form-data; boundary=${BOUNDARY}` }))), [
    'path:0=u',
    'part:caption=Cover for spring',
    'part:post[cover]=cover.jpg',
  ]);
});

check('a binary multipart body (base64) is read from its bytes: UTF-8 text parts and file names; other binary bodies give nothing', () => {
  const bytes = Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="caption"\r\n\r\nCafé crème\r\n`),
    Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="cover"; filename="naïve.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);
  const leaves = requestLeaves(entry({ url: 'https://blog.example.com/u', body: bytes.toString('base64'), base64: true, type: `multipart/form-data; boundary=${BOUNDARY}` }));
  assert.deepEqual(ats(leaves), ['path:0=u', 'part:caption=Café crème', 'part:cover=naïve.png']);
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/u', body: 'AAEC', base64: true, type: 'application/octet-stream' }))), ['path:0=u']);
});

check('a body of no format is one value, whole: body', () => {
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/', body: 'hello there', type: 'text/plain' }))), ['body=hello there']);
});

check('WebSocket frames: ws:<i>:<path> for JSON, ws:<i> for text of no format', () => {
  assert.deepEqual(ats(frameLeaves(4, JSON.stringify({ type: 'say', text: 'hello there', urgent: false }))), ['ws:4:$.type=say', 'ws:4:$.text=hello there', 'ws:4:$.urgent=false']);
  assert.deepEqual(ats(frameLeaves(0, 'plain words')), ['ws:0=plain words']);
});

check('at most 5,000 leaves are read from one request, nothing longer than a live value, and over 1 MB a body is not parsed', () => {
  const many = JSON.stringify(Array.from({ length: 6000 }, (_, i) => `v${i}`));
  assert.equal(requestLeaves(entry({ url: 'https://blog.example.com/', body: many })).length, LINKS.entryLeaves);
  const long = JSON.stringify({ a: 'x'.repeat(LINKS.valueChars + 1), b: 'kept' });
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/', body: long }))), ['body:$.b=kept']);
  const huge = JSON.stringify({ a: 'kept', pad: 'x'.repeat(LINKS.parseChars) });
  assert.deepEqual(ats(requestLeaves(entry({ url: 'https://blog.example.com/', body: huge }))), []);
});

check('URLs other than http(s) and ws(s) give nothing', () => {
  assert.deepEqual(requestLeaves(entry({ method: 'GET', url: 'data:text/plain,hello%20there' })), []);
  assert.deepEqual(requestLeaves(entry({ method: 'GET', url: 'not a url' })), []);
});

// --- matching --------------------------------------------------------------------

/** A commit record ready for matchOf(), made through a linker. */
function recordOf(c) {
  const { linker } = makeLinker();
  linker.commit({ ...c, tab: 1, e: 'e1' });
  return linker.tabs.get(1).commits[0];
}
const leafOf = (value, extra = {}) => {
  const text = value.trim();
  const digits = /^[\d\s.()/+-]+$/.test(text) && text.replace(/\D+/g, '').length >= 6 ? text.replace(/\D+/g, '') : null;
  return { at: 'body:$.x', text, fold: text.toLowerCase(), digits, ...extra };
};

check('each match kind: exact (trimmed), case, digits, option, typing, prefix', () => {
  const typed = recordOf({ t: T0, editAt: T0 - 4000, values: [{ value: '  Spring Update ', match: 'exact' }], typed: [{ value: 'Spring Up', at: T0 - 1500 }] });
  assert.equal(matchOf(typed, leafOf('Spring Update'), T0 + 10), 'exact');
  assert.equal(matchOf(typed, leafOf('spring update'), T0 + 10), 'case');
  assert.equal(matchOf(typed, leafOf('Spring Up'), T0 - 1000), 'typing');
  assert.equal(matchOf(typed, leafOf('Spring Up'), T0 + 1000), null, 'what was typed, only in a request sent before the commit');
  assert.equal(matchOf(typed, leafOf('spr'), T0 - 2000), 'prefix');
  assert.equal(matchOf(typed, leafOf('Spring Updates'), T0 + 10), null);
  const phone = recordOf({ t: T0, values: [{ value: '(555) 010-9999', match: 'exact' }] });
  assert.equal(matchOf(phone, leafOf('5550109999'), T0 + 10), 'digits');
  assert.equal(matchOf(phone, leafOf('call 5550109999'), T0 + 10), null, 'digits are compared only in a value of digits and separators');
  const short = recordOf({ t: T0, values: [{ value: '12-34', match: 'exact' }] });
  assert.equal(matchOf(short, leafOf('1234'), T0 + 10), null, 'fewer than 6 digits are not compared as digits');
  const select = recordOf({ t: T0, values: [{ value: 'published', match: 'option' }, { value: 'Published', match: 'option' }] });
  assert.equal(matchOf(select, leafOf('published'), T0 + 10), 'option');
  assert.equal(matchOf(select, leafOf('PUBLISHED'), T0 + 10), 'option');
  assert.deepEqual(MATCHES, ['exact', 'option', 'case', 'digits', 'typing', 'prefix']);
});

check('what was typed links only when it is at least 3 characters: the first of every edit are in too many requests', () => {
  const c = recordOf({ t: T0, editAt: T0 - 3000, values: [{ value: 'spring', match: 'exact' }], typed: [{ value: 's', at: T0 - 2500 }, { value: 'sp', at: T0 - 2200 }, { value: 'spr', at: T0 - 1900 }] });
  assert.equal(matchOf(c, leafOf('s'), T0 - 2400), null);
  assert.equal(matchOf(c, leafOf('sp'), T0 - 2100), null);
  assert.equal(matchOf(c, leafOf('spr'), T0 - 1800), 'typing');
  const short = recordOf({ t: T0, values: [{ value: 'ab', match: 'exact' }] });
  assert.equal(matchOf(short, leafOf('ab'), T0 + 100), 'exact', 'a short value committed links all the same, near its commit');
});

check('a prefix is at least 3 characters, of a value being typed when the request started, within 10 s of it', () => {
  const c = recordOf({ t: T0, editAt: T0 - 30_000, values: [{ value: 'spring', match: 'exact' }], typed: [{ value: 'sprin', at: T0 - 25_000 }] });
  assert.equal(matchOf(c, leafOf('sp'), T0 - 500), null, 'too short');
  assert.equal(matchOf(c, leafOf('spr'), T0 - 500), 'prefix');
  assert.equal(matchOf(c, leafOf('SPR'), T0 - 500), 'prefix', 'case-folded, as a typeahead may send it');
  assert.equal(matchOf(c, leafOf('spr'), T0 - 19_000), 'prefix', 'near what was typed then');
  assert.equal(matchOf(c, leafOf('spr'), T0 - 12_000), null, 'more than 10 s from anything typed');
  assert.equal(matchOf(c, leafOf('spr'), T0 + 1000), null, 'not after the commit: the edit is over');
});

check('a value shorter than 4 characters, and a checked state, link only within 10 s of their commit', () => {
  const c = recordOf({ t: T0, values: [{ value: 'on', match: 'exact' }], bool: true });
  assert.equal(matchOf(c, leafOf('on'), T0 + 9_000), 'exact');
  assert.equal(matchOf(c, leafOf('on'), T0 + 11_000), null);
  assert.equal(matchOf(c, { at: 'body:$.f', bool: true }, T0 + 9_000), 'exact');
  assert.equal(matchOf(c, { at: 'body:$.f', bool: false }, T0 + 9_000), null);
  assert.equal(matchOf(c, { at: 'body:$.f', bool: true }, T0 + 11_000), null);
  const long = recordOf({ t: T0, values: [{ value: 'spring', match: 'exact' }] });
  assert.equal(matchOf(long, leafOf('spring'), T0 + 29 * 60_000), 'exact', 'a value of 4 characters or more, for as long as its commit is kept');
});

check('started-after: a request links only to a field whose edit began before it started, less 20 ms', () => {
  const c = recordOf({ t: T0, editAt: T0 - 3000, values: [{ value: 'spring', match: 'exact' }] });
  assert.equal(matchOf(c, leafOf('spring'), T0 - 3000 - 15), 'exact');
  assert.equal(matchOf(c, leafOf('spring'), T0 - 3000 - 25), null);
  const picked = recordOf({ t: T0, values: [{ value: 'cover.jpg', match: 'exact' }] });
  assert.equal(matchOf(picked, leafOf('cover.jpg'), T0 - 25), null, 'with no typing, the commit is when it began');
});

// --- links, from either side ---------------------------------------------------------

check('a request after the commit links when it is emitted: e, req, at, match, t, tab, and no value', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.27', t: T0, editAt: T0 - 2000, values: [{ value: 'Spring update', match: 'exact' }] }));
  env.clock = T0 + 600;
  linker.entry(entry({ t: T0 + 500, req: '6120.311', body: 'post%5Btitle%5D=Spring+update&post%5Bstatus%5D=draft', type: 'application/x-www-form-urlencoded' }));
  assert.deepEqual(links(), [{ id: 'k3f9qa.1', kind: 'link', t: T0 + 500, tab: TAB, e: 'k3f9qa.27', req: '6120.311', at: 'form:post[title]', match: 'exact' }]);
});

check('a request sent while the field was typed into links when the value is committed: autosave and typeahead before the commit', () => {
  const { linker, env, links } = makeLinker();
  // The title typed into from T0 + 100, saved as it changes, committed at T0 + 1000 when the search box takes the focus.
  linker.edited(TAB, 'title', T0 + 100);
  env.clock = T0 + 350;
  linker.entry(entry({ t: T0 + 300, req: 'A1', body: JSON.stringify({ title: 'Spring upd' }) }));
  env.clock = T0 + 950;
  linker.entry(entry({ t: T0 + 900, req: 'A2', body: JSON.stringify({ title: 'Spring update' }) }));
  assert.deepEqual(links(), [], 'nothing before the commit');
  env.clock = T0 + 1000;
  linker.commit(commit({ e: 'k3f9qa.2', t: T0 + 1000, editAt: T0 + 100, field: 'title', values: [{ value: 'Spring update', match: 'exact' }], typed: [{ value: 'Spring upd', at: T0 + 250 }] }));
  // The search box typed into, which asks as it goes, committed at T0 + 1450.
  linker.edited(TAB, 'q', T0 + 1050);
  env.clock = T0 + 1150;
  linker.entry(entry({ method: 'GET', t: T0 + 1100, req: 'L1', url: 'https://blog.example.com/api/lookup?q=sp' }));
  env.clock = T0 + 1250;
  linker.entry(entry({ method: 'GET', t: T0 + 1200, req: 'L2', url: 'https://blog.example.com/api/lookup?q=spr' }));
  env.clock = T0 + 1500;
  linker.commit(commit({ e: 'k3f9qa.3', t: T0 + 1450, editAt: T0 + 1050, values: [{ value: 'spring', match: 'exact' }], field: 'q' }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.2 A1 body:$.title typing', 'k3f9qa.2 A2 body:$.title exact', 'k3f9qa.3 L2 query:q prefix']);
});

check('requests of a tab where nothing was edited are held unread for 2 s only, and what was sent over a minute before a commit is not kept', () => {
  const { linker, env, links } = makeLinker();
  linker.entry(entry({ req: 'X1', body: JSON.stringify({ title: 'Spring update' }) }));
  assert.equal(linker.tabs.get(TAB).items.length, 0, 'not read');
  assert.equal(linker.tabs.get(TAB).held.length, 1, 'held');
  env.clock = T0 + LINKS.heldMs + 1;
  linker.edited(TAB, 'title', T0);
  assert.equal(linker.tabs.get(TAB).items.length, 0, 'held too long ago to be read');
  linker.entry(entry({ t: T0 + 100, req: 'X2', body: JSON.stringify({ title: 'Spring update' }) }));
  env.clock = T0 + LINKS.heldMs + 1 + 60_001;
  linker.commit(commit({ t: env.clock, editAt: T0, field: 'title', values: [{ value: 'Spring update', match: 'exact' }] }));
  assert.deepEqual(links(), []);
});

check("a request sent before the worker hears of a tab's first edit, but after it began, is read when it does, as it was sent", () => {
  // A paste into a search box whose page asks /api/lookup at once: the
  // request is filed 45 ms after the paste, the agent's report of the edit
  // comes 250 ms after it, and capture.js masks the entry in place meanwhile.
  const { linker, env, links } = makeLinker();
  env.clock = T0 + 45;
  const asked = entry({ method: 'GET', t: T0 + 5, req: 'E1', url: 'https://blog.example.com/api/lookup?q=ada%40example.com' });
  linker.entry(asked);
  asked.request.url = 'https://blog.example.com/api/lookup?q=%5Bmasked%3Aemail%5D';
  linker.entry(entry({ method: 'GET', t: T0 - 300, req: 'E0', url: 'https://blog.example.com/api/lookup?q=ada%40example.com' }));
  linker.frame({ tabId: TAB, req: 'WS1', index: 0, text: JSON.stringify({ q: 'ada@example.com' }), t: T0 + 10 });
  env.clock = T0 + 250;
  linker.edited(TAB, 'email', T0);
  env.clock = T0 + 1250;
  linker.commit(commit({ e: 'k3f9qa.7', t: T0 + 1250, editAt: T0, field: 'email', values: [{ value: 'ada@example.com', match: 'exact' }] }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.7 E1 query:q exact', 'k3f9qa.7 WS1 ws:0:$.q exact']);
});

check('and a value committed with no edit before it, as a prompt answered, reads what was held since', () => {
  const { linker, env, links } = makeLinker();
  env.clock = T0 + 40;
  linker.entry(entry({ t: T0 + 2, req: 'G1', body: JSON.stringify({ name: 'gardening' }) }));
  env.clock = T0 + 60;
  linker.commit(commit({ e: 'k3f9qa.8', t: T0 + 60, editAt: T0, values: [{ value: 'gardening', match: 'exact' }] }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.8 G1 body:$.name exact']);
});

check('at most 100 requests a tab are held, the latest', () => {
  const { linker } = makeLinker();
  for (let i = 0; i < LINKS.held + 5; i++) linker.entry(entry({ t: T0 + i, req: `H${i}` }));
  const { held } = linker.tabs.get(TAB);
  assert.equal(held.length, LINKS.held);
  assert.equal(held[0].req, 'H5');
});

check('of several commits of one field, a request links to the latest it started after; of different fields, to each', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.1', t: T0, field: 'say', values: [{ value: 'hello there', match: 'exact' }] }));
  env.clock = T0 + 100;
  linker.entry(entry({ t: T0 + 50, req: 'S1', body: 'hello there', type: 'text/plain' }));
  linker.commit(commit({ e: 'k3f9qa.2', t: T0 + 200, editAt: T0 + 150, field: 'say', values: [{ value: 'hello there', match: 'exact' }] }));
  linker.commit(commit({ e: 'k3f9qa.3', t: T0 + 210, field: 'other', values: [{ value: 'hello there', match: 'exact' }] }));
  env.clock = T0 + 400;
  linker.entry(entry({ t: T0 + 300, req: 'S2', body: 'hello there', type: 'text/plain' }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.1 S1 body exact', 'k3f9qa.2 S2 body exact', 'k3f9qa.3 S2 body exact']);
});

check('a request sent while a field is edited again waits for that edit\'s commit, not the commit before', () => {
  // The search box commits "acme" (C1); typed into again from T0 + 3000, it
  // asks for what it holds, "acme ", before the worker hears of its next
  // commit, "acme shop" (C2).
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'C1', t: T0, editAt: T0 - 800, field: 'q', values: [{ value: 'acme', match: 'exact' }] }));
  env.clock = T0 + 100;
  linker.entry(entry({ method: 'GET', t: T0 + 50, req: 'L1', url: 'https://shop.example.com/api/lookup?q=acme' }));
  env.clock = T0 + 3250;
  linker.editBegan(TAB, 'q', T0 + 3000);
  linker.entry(entry({ method: 'GET', t: T0 + 3010, req: 'L2', url: 'https://shop.example.com/api/lookup?q=acme%20' }));
  env.clock = T0 + 4000;
  linker.commit(commit({ e: 'C2', t: T0 + 4000, editAt: T0 + 3000, field: 'q', values: [{ value: 'acme shop', match: 'exact' }], typed: [{ value: 'acme ', at: T0 + 3005 }] }));
  assert.deepEqual(links().map(linkOf), ['C1 L1 query:q exact', 'C2 L2 query:q typing']);
});

check('one that came before the worker heard of the edit again stays linked to the commit it was, and to no later one of its field', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'C1', t: T0, editAt: T0 - 800, field: 'q', values: [{ value: 'acme', match: 'exact' }] }));
  env.clock = T0 + 3020;
  linker.entry(entry({ method: 'GET', t: T0 + 3010, req: 'L2', url: 'https://shop.example.com/api/lookup?q=acme%20' }));
  env.clock = T0 + 3250;
  linker.editBegan(TAB, 'q', T0 + 3000);
  env.clock = T0 + 4000;
  linker.commit(commit({ e: 'C2', t: T0 + 4000, editAt: T0 + 3000, field: 'q', values: [{ value: 'acme shop', match: 'exact' }], typed: [{ value: 'acme ', at: T0 + 3005 }] }));
  linker.commit(commit({ e: 'O1', t: T0 + 4010, field: 'other', editAt: T0 + 2900, values: [{ value: 'acme', match: 'exact' }] }));
  assert.deepEqual(links().map(linkOf), ['C1 L2 query:q exact', 'O1 L2 query:q exact']);
});

check('an edit whose commit does not come within 5 s of it last being heard of holds no request back, and a live value begins none', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'C1', t: T0, field: 'q', values: [{ value: 'acme', match: 'exact' }] }));
  env.clock = T0 + 1000;
  linker.editBegan(TAB, 'q', T0 + 1000);
  env.clock = T0 + 4000;
  linker.edited(TAB, 'q', T0 + 1000);
  env.clock = T0 + 8500;
  linker.entry(entry({ method: 'GET', t: T0 + 8400, req: 'L3', url: 'https://shop.example.com/api/lookup?q=acme' }));
  env.clock = T0 + 9100;
  linker.entry(entry({ method: 'GET', t: T0 + 9000, req: 'L4', url: 'https://shop.example.com/api/lookup?q=acme' }));
  // A live value of the field after its commit, as when a click reads it again, is no edit.
  linker.commit(commit({ e: 'C2', t: T0 + 9200, field: 'q', values: [{ value: 'acme', match: 'exact' }] }));
  linker.edited(TAB, 'q', T0 + 9300);
  env.clock = T0 + 9500;
  linker.entry(entry({ method: 'GET', t: T0 + 9400, req: 'L5', url: 'https://shop.example.com/api/lookup?q=acme' }));
  assert.deepEqual(links().map(linkOf), ['C1 L4 query:q exact', 'C2 L5 query:q exact']);
});

check('each (e, req, at) is linked once: a redirect\'s hops and a second look at the same request add nothing', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ values: [{ value: 'spring', match: 'exact' }] }));
  env.clock = T0 + 100;
  const sent = entry({ method: 'GET', t: T0 + 50, req: 'R9', url: 'https://blog.example.com/search?q=spring' });
  linker.entry(sent);
  linker.entry({ ...sent, request: { ...sent.request, url: 'https://blog.example.com/search/?q=spring' } });
  assert.deepEqual(links().map(linkOf), ['k3f9qa.1 R9 query:q exact']);
});

check('WebSocket frames link as each arrives, at ws:<i>:<path>, by the socket\'s request id', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.5', values: [{ value: 'hello there', match: 'exact' }] }));
  env.clock = T0 + 300;
  linker.frame({ tabId: TAB, req: 'WS1', index: 0, text: JSON.stringify({ type: 'hello' }), t: T0 + 100 });
  linker.frame({ tabId: TAB, req: 'WS1', index: 2, text: JSON.stringify({ type: 'say', text: 'hello there' }), t: T0 + 250 });
  assert.deepEqual(links().map(linkOf), ['k3f9qa.5 WS1 ws:2:$.text exact']);
  assert.equal(links()[0].t, T0 + 250);
  // A frame sent while typing links at the commit, as a request does.
  linker.edited(TAB, 'say', T0 + 400);
  linker.frame({ tabId: TAB, req: 'WS1', index: 4, text: 'draft message', t: T0 + 500 });
  env.clock = T0 + 900;
  linker.commit(commit({ e: 'k3f9qa.6', t: T0 + 800, editAt: T0 + 400, field: 'say', values: [{ value: 'draft message', match: 'exact' }] }));
  assert.deepEqual(links().map(linkOf).slice(1), ['k3f9qa.6 WS1 ws:4 exact']);
});

check('a masked value is linked where the request was masked, with masked: <reason>, and no link holds a value', () => {
  const { linker, env, links } = makeLinker();
  const secret = 'Tr0ub4dor&3-extra';
  linker.commit(commit({ e: 'k3f9qa.9', masked: 'password', editAt: T0 - 1000, values: [{ value: secret, match: 'exact' }], typed: [{ value: 'Tr0ub4dor', at: T0 - 500 }] }));
  env.clock = T0 + 100;
  // As capture.js hands it over once maskEntry() has run: with the entry's _masked places.
  linker.entry(entry({ t: T0 + 50, req: 'L9', url: `https://blog.example.com/session?p=${encodeURIComponent(secret)}`, body: JSON.stringify({ user: 'ada', p: secret }) }), ['url:p', 'body:$.p', 'header:content-length']);
  assert.deepEqual(links().map(linkOf), ['k3f9qa.9 L9 query:p exact masked:password', 'k3f9qa.9 L9 body:$.p exact masked:password']);
  const text = JSON.stringify(env.events);
  assert.ok(!text.includes(secret) && !text.includes('Tr0ub4dor'), text);
});

check('a masked value is never linked where the request holds it in clear, nor as it was typed, in another case, or from the commit side', () => {
  // The password 2024Summer!, typed while the page asked for the stats of
  // 2024; then sent as the masker left it: in a URL's path, upper-cased
  // under a name that says nothing, and where the masker did mask it.
  const { linker, env, links } = makeLinker();
  linker.editBegan(TAB, 'pw', T0);
  env.clock = T0 + 300;
  linker.entry(entry({ method: 'GET', t: T0 + 250, req: 'Y1', url: 'https://shop.example.com/api/stats?year=2024' }), []);
  env.clock = T0 + 1000;
  linker.commit(commit({ e: 'k3f9qa.10', t: T0 + 1000, editAt: T0, field: 'pw', masked: 'password', values: [{ value: '2024Summer!', match: 'exact' }], typed: [{ value: '2024', at: T0 + 200 }, { value: '2024Sum', at: T0 + 600 }] }));
  env.clock = T0 + 1200;
  linker.entry(entry({ method: 'GET', t: T0 + 1100, req: 'Y2', url: 'https://shop.example.com/u/2024Summer!/stats?year=2024&k=2024SUMMER!' }), []);
  linker.entry(entry({ t: T0 + 1150, req: 'Y3', body: JSON.stringify({ a: '2024Sum', b: '2024summer!', c: '2024Summer!' }) }), ['body:$.a', 'body:$.b', 'body:$.c']);
  // Nor where the request was not masked at all.
  linker.entry(entry({ t: T0 + 1160, req: 'Y4', body: JSON.stringify({ c: '2024Summer!' }) }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.10 Y3 body:$.c exact masked:password']);
});

check('a place masking replaced links a masked value only: a value in clear linked there would say what the masked one is', () => {
  // The password summer2024 committed, then a note in clear, SUMMER2024,
  // then a search typed as "summer2024 vacation photos", whose typeahead
  // asks for summer2024 over HTTP and over a WebSocket, where the live-value
  // rule masks it. From the request side (the note) and from the commit's
  // (the search, as it was typed), only the password links there.
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.1', t: T0, editAt: T0 - 1000, field: 'pw', masked: 'password', values: [{ value: 'summer2024', match: 'exact' }] }));
  linker.commit(commit({ e: 'k3f9qa.2', t: T0 + 500, editAt: T0 + 200, field: 'note', values: [{ value: 'SUMMER2024', match: 'exact' }] }));
  linker.edited(TAB, 'q', T0 + 1000);
  env.clock = T0 + 1500;
  linker.entry(entry({ method: 'GET', t: T0 + 1450, req: 'Q1', url: 'https://blog.example.com/api/lookup?q=summer2024' }), ['url:q']);
  linker.frame({ tabId: TAB, req: 'WS1', index: 0, text: JSON.stringify({ q: 'summer2024' }), t: T0 + 1460, places: ['frame:0:$.q'] });
  env.clock = T0 + 3000;
  linker.commit(commit({ e: 'k3f9qa.4', t: T0 + 3000, editAt: T0 + 1000, field: 'q', values: [{ value: 'summer2024 vacation photos', match: 'exact' }], typed: [{ value: 'summer2024', at: T0 + 1400 }, { value: 'summer2024 vac', at: T0 + 2000 }] }));
  // The note in clear still links where the request has it in clear.
  env.clock = T0 + 3200;
  linker.entry(entry({ method: 'GET', t: T0 + 3100, req: 'Q2', url: 'https://blog.example.com/api/lookup?q=summer2024&n=SUMMER2024' }), ['url:q']);
  assert.deepEqual(links().map(linkOf), [
    'k3f9qa.1 Q1 query:q exact masked:password',
    'k3f9qa.1 WS1 ws:0:$.q exact masked:password',
    'k3f9qa.2 Q2 query:n exact',
    'k3f9qa.1 Q2 query:q exact masked:password',
  ]);
});

check('a masked value sent before its commit links when the value is committed, where the request was masked only', () => {
  // A one-time code whose page sends it the moment its last digit is typed,
  // masked there by the live-value rule, and committed a second later; the
  // page also put the code in a URL's path and under a name masking leaves
  // in clear, and in a request sent before the edit began.
  const { linker, env, links } = makeLinker();
  linker.editBegan(TAB, 'otp', T0);
  env.clock = T0 + 520;
  linker.entry(entry({ t: T0 + 500, req: 'V1', url: 'https://shop.example.com/verify/834291', body: JSON.stringify({ code: '834291', ref: '834291' }) }), ['body:$.code']);
  linker.entry(entry({ t: T0 - 100, req: 'V0', body: JSON.stringify({ code: '834291' }) }), ['body:$.code']);
  assert.deepEqual(links(), []);
  env.clock = T0 + 1500;
  linker.commit(commit({ e: 'k3f9qa.12', t: T0 + 1500, editAt: T0, field: 'otp', masked: 'one-time-code', values: [{ value: '834291', match: 'exact' }], typed: [{ value: '8342', at: T0 + 300 }] }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.12 V1 body:$.code exact masked:one-time-code']);
});

check("a masked prompt answer sent before the worker heard of the close links once it does, where the request was masked", () => {
  const { linker, env, links } = makeLinker();
  env.clock = T0 + 40;
  linker.entry(entry({ t: T0 + 2, req: 'P9', body: JSON.stringify({ pin: '4321', note: '4321' }) }), ['body:$.pin']);
  assert.equal(linker.tabs.get(TAB).held.length, 1, 'held unread, with where it was masked');
  env.clock = T0 + 60;
  linker.commit(commit({ e: 'k3f9qa.13', t: T0 + 60, editAt: T0, masked: 'pin', values: [{ value: '4321', match: 'exact' }] }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.13 P9 body:$.pin exact masked:pin']);
});

check("a frame's masked places link a masked value, and its whole body masked is every place in it", () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.11', masked: 'one-time-code', values: [{ value: '834291', match: 'exact' }] }));
  env.clock = T0 + 300;
  // Places of another frame than its own are not its.
  linker.frame({ tabId: TAB, req: 'WS2', index: 3, text: JSON.stringify({ code: '834291' }), t: T0 + 200, places: ['frame:2:$.code'] });
  linker.frame({ tabId: TAB, req: 'WS2', index: 4, text: JSON.stringify({ code: '834291' }), t: T0 + 250, places: ['frame:4:$.code'] });
  const BOUNDARY_B = '----nc8';
  const bytes = Buffer.from(`--${BOUNDARY_B}\r\nContent-Disposition: form-data; name="code"\r\n\r\n834291\r\n--${BOUNDARY_B}--\r\n`);
  linker.entry(entry({ t: T0 + 260, req: 'U2', body: bytes.toString('base64'), base64: true, type: `multipart/form-data; boundary=${BOUNDARY_B}` }), ['body']);
  assert.deepEqual(links().map(linkOf), ['k3f9qa.11 WS2 ws:4:$.code exact masked:one-time-code', 'k3f9qa.11 U2 part:code exact masked:one-time-code']);
});

check('booleans: a checkbox checked links to true within 10 s; the same true later does not', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.4', values: [{ value: 'on', match: 'exact' }], bool: true }));
  env.clock = T0 + 2000;
  linker.entry(entry({ t: T0 + 1000, req: 'B1', body: JSON.stringify({ post: { featured: true, pinned: false } }) }));
  env.clock = T0 + 20_000;
  linker.entry(entry({ t: T0 + 19_000, req: 'B2', body: JSON.stringify({ post: { featured: true } }) }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.4 B1 body:$.post.featured exact']);
});

check('commits are kept 30 minutes, at most 200 a tab; a tab forgotten compares none with what it sends after', () => {
  const { linker, env, links } = makeLinker();
  for (let i = 0; i < 201; i++) linker.commit(commit({ e: `k3f9qa.${i + 1}`, t: T0 + i, field: `f${i}`, values: [{ value: `value-${i}`, match: 'exact' }] }));
  assert.equal(linker.tabs.get(TAB).commits.length, 200);
  env.clock = T0 + 1000;
  linker.entry(entry({ t: T0 + 900, req: 'C1', body: JSON.stringify({ a: 'value-0', b: 'value-200' }) }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.201 C1 body:$.b exact'], 'the oldest went');
  env.clock = T0 + 31 * 60_000;
  linker.entry(entry({ t: env.clock - 10, req: 'C2', body: JSON.stringify({ b: 'value-200' }) }));
  assert.equal(links().length, 1, 'too old');
  linker.commit(commit({ e: 'k3f9qa.300', t: env.clock, values: [{ value: 'value-x', match: 'exact' }] }));
  linker.forget(TAB);
  linker.entry(entry({ t: env.clock + LINKS.skewMs, req: 'C3', body: JSON.stringify({ b: 'value-x' }) }));
  assert.equal(links().length, 1, 'forgotten');
});

check('a tab forgotten links what its page sent before, handed over late, for a minute, and keeps none of it', () => {
  // A message committed, sent over a WebSocket and in a request as the
  // page moves on to a view not recorded: capture.js hands both over once
  // the page agents have synced, after the worker heard of the move.
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.1', t: T0, editAt: T0 - 2000, field: 'msg', values: [{ value: 'Refund order 4417', match: 'exact' }] }));
  env.clock = T0 + 30;
  linker.forget(TAB, T0 + 30);
  env.clock = T0 + 900;
  linker.frame({ tabId: TAB, req: 'WS1', index: 0, text: JSON.stringify({ text: 'Refund order 4417' }), t: T0 + 5 });
  linker.entry(entry({ t: T0 + 8, req: 'M1', body: JSON.stringify({ text: 'Refund order 4417' }) }));
  // What the view not recorded sends after, whatever it holds.
  linker.entry(entry({ t: T0 + 200, req: 'M2', body: JSON.stringify({ text: 'Refund order 4417' }) }));
  assert.deepEqual(links().map(linkOf), ['k3f9qa.1 WS1 ws:0:$.text exact', 'k3f9qa.1 M1 body:$.text exact']);
  const tab = linker.tabs.get(TAB);
  assert.deepEqual([tab.commits.length, tab.items.length, tab.held.map((h) => h.req)], [0, 0, ['M2']], 'nothing of the page left is kept');
  // A minute after, the commits set aside are gone.
  env.clock = T0 + 30 + LINKS.leafMs + 1;
  linker.entry(entry({ t: T0 + 9, req: 'M3', body: JSON.stringify({ text: 'Refund order 4417' }) }));
  assert.equal(links().length, 2);
  assert.equal(linker.tabs.get(TAB).left.length, 0);
});

check('a tab gone links what it sent before, and keeps nothing of what is handed over after, until something is committed in it again', () => {
  const { linker, env, links } = makeLinker();
  linker.commit(commit({ e: 'k3f9qa.1', t: T0, editAt: T0 - 2000, field: 'pw', masked: 'password', values: [{ value: 'Tr0ub4dor&3x', match: 'exact' }] }));
  env.clock = T0 + 50;
  linker.forget(TAB, T0 + 50, { gone: true });
  env.clock = T0 + 1500;
  linker.entry(entry({ t: T0 + 20, req: 'S1', body: JSON.stringify({ password: 'Tr0ub4dor&3x' }) }), ['body:$.password']);
  // Stamped when it is handed over, as a frame without a clock is.
  linker.entry(entry({ t: env.clock, req: 'S2', body: JSON.stringify({ password: 'Tr0ub4dor&3x' }) }), ['body:$.password']);
  assert.deepEqual(links().map(linkOf), ['k3f9qa.1 S1 body:$.password exact masked:password']);
  const tab = linker.tabs.get(TAB);
  assert.deepEqual([tab.commits.length, tab.items.length, tab.held.length], [0, 0, 0]);
  // Recorded again: what it sends is held for an edit as before.
  linker.edited(TAB, 'q', env.clock);
  linker.entry(entry({ t: env.clock + 10, req: 'S3', body: JSON.stringify({ q: 'spring' }) }));
  assert.equal(linker.tabs.get(TAB).items.length, 1);
});

await (async () => {
  // Tab 7: a password typed, an edit the worker hears of, and the sign-in
  // it sends read into the leaf ring. Tab 8: nothing edited, a large body
  // held unread. Tab 9: a value committed. Then nothing more happens in any
  // of them: each still goes when its window is up, and so does the tab.
  const limits = { ...LINKS, heldMs: 20, leafMs: 40, editMs: 30, commitMs: 60 };
  const { linker, env } = makeLinker(limits);
  linker.edited(7, 'pw', T0);
  linker.entry(entry({ tab: 7, req: 'S1', body: JSON.stringify({ password: 'Tr0ub4dor&3x' }) }), ['body:$.password']);
  linker.entry(entry({ tab: 8, req: 'B1', body: JSON.stringify({ blob: 'x'.repeat(5000) }) }));
  linker.commit(commit({ tab: 9, values: [{ value: 'Spring update', match: 'exact' }] }));
  const kept = () => [7, 8, 9].map((tab) => [linker.tabs.get(tab)?.items.length ?? 0, linker.tabs.get(tab)?.held.length ?? 0, linker.tabs.get(tab)?.commits.length ?? 0]);
  const before = kept();
  // Within its windows, nothing goes however long the worker waits.
  await sleep(80);
  const within = kept();
  env.clock = T0 + 60 * 60_000;
  await sleep(80);
  check('every tab ages, whether it sends anything more or not: what it read, held and committed goes when its window is up', () => {
    assert.deepEqual(before, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
    assert.deepEqual(within, before);
    assert.deepEqual(kept(), [[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
    assert.equal(linker.tabs.size, 0, 'and a tab that keeps nothing is forgotten');
  });
  linker.drain();
})();

check('the leaf ring holds at most 2,000 leaves a tab, the latest', () => {
  const { linker } = makeLinker();
  linker.edited(TAB, 'title', T0);
  for (let i = 0; i < 30; i++) linker.entry(entry({ t: T0 + i, req: `F${i}`, body: JSON.stringify(Array.from({ length: 100 }, (_, k) => `v${i}-${k}`)) }));
  const tab = linker.tabs.get(TAB);
  assert.ok(tab.leafCount <= LINKS.leaves, String(tab.leafCount));
  assert.equal(tab.items.at(-1).req, 'F29');
});

await (async () => {
  const limits = { ...LINKS, perEntry: 2, perCapture: 3, gapMs: 20 };
  const { linker, env, links } = makeLinker(limits);
  linker.commit(commit({ values: [{ value: 'spring', match: 'exact' }] }));
  env.clock = T0 + 100;
  linker.entry(entry({ t: T0 + 50, req: 'P1', body: JSON.stringify({ a: 'spring', b: 'spring', c: 'spring' }) }));
  linker.entry(entry({ t: T0 + 60, req: 'P2', body: JSON.stringify({ a: 'spring', b: 'spring' }) }));
  await sleep(60);
  const gaps = env.events.filter((e) => e.kind === 'gap');
  check('at most 20 links a request and 50,000 a capture; what is over is a cap gap of kind link, at most once a second', () => {
    assert.deepEqual(links().map((l) => `${l.req} ${l.at}`), ['P1 body:$.a', 'P1 body:$.b', 'P2 body:$.a']);
    assert.deepEqual(gaps.map(({ id, t, ...g }) => g), [{ kind: 'gap', tab: TAB, reason: 'cap', kinds: ['link'], since: T0 + 100, dropped: 2 }]);
    assert.equal(linker.stats.links, 3);
    assert.equal(linker.stats.dropped, 2);
  });
  linker.entry(entry({ t: T0 + 70, req: 'P3', body: JSON.stringify({ a: 'spring' }) }));
  linker.drain();
  check('drain reports what was dropped since, and nothing is linked after it', () => {
    assert.equal(env.events.filter((e) => e.kind === 'gap').length, 2);
    linker.commit(commit({ e: 'late', values: [{ value: 'spring', match: 'exact' }] }));
    linker.entry(entry({ t: T0 + 80, req: 'P4', body: JSON.stringify({ a: 'spring' }) }));
    assert.equal(links().length, 3);
  });
})();

{
  // A request of 5,000 leaves against a full ring of commits, made one after
  // another, as a person edits one field at a time, the request sent while the
  // last was being typed into: each leaf is looked up, not compared with
  // each commit.
  const { linker, env, links } = makeLinker();
  for (let i = 0; i < LINKS.commits; i++) {
    const t = T0 + i * 1000;
    linker.commit(commit({ e: `k3f9qa.${i + 1}`, t, editAt: t - 500, field: `f${i}`, values: [{ value: `committed value ${i}`, match: 'exact' }], typed: [{ value: `committed val ${i}`, at: t - 200 }] }));
  }
  const last = T0 + (LINKS.commits - 1) * 1000;
  env.clock = last + 100;
  // With the URL's two path segments, 5,000 leaves.
  const leaves = Array.from({ length: LINKS.entryLeaves - 4 }, (_, i) => `leaf number ${i}`).concat(['committed value 7', 'committed val 199']);
  linker.entry(entry({ t: last - 300, req: 'BIG', body: JSON.stringify(leaves) }));
  check('a request of 5,000 leaves against 200 commits is compared by lookup: a leaf with the commits it could match only', () => {
    assert.deepEqual(links().map((l) => `${l.e} ${l.at} ${l.match}`), ['k3f9qa.8 body:$[4996] exact', 'k3f9qa.200 body:$[4997] typing']);
    assert.ok(linker.stats.compared <= 2 * LINKS.entryLeaves, String(linker.stats.compared));
  });
  check('and the commits being edited when it started are looked for once for the request, not once for each of its leaves', () =>
    assert.ok(linker.stats.scanned <= LINKS.commits, String(linker.stats.scanned)));
}

check('a commit with nothing to compare is not kept', () => {
  const { linker } = makeLinker();
  linker.commit(commit({ values: [{ value: '   ', match: 'exact' }] }));
  linker.commit(commit({ values: [] }));
  assert.equal(linker.tabs.size, 0);
});

console.log('links');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
