// The HTML tag tokenizer (cli/inventory/html.mjs) on documents a page can
// write: a title, <meta> tags and hidden fields, quoted and unquoted
// attributes, character references, comments and script text that hold
// tags, unclosed quotes and tags, __proto__ as an attribute's name, input
// shaped to make a backtracking matcher slow, and the cap on tags. And what
// a page offers (pageFacts()): its forms with their fields, submitters,
// _method and CSRF fields, form= owners and inert forms in a <template>;
// its links made absolute against <base>, a hash route among them, a
// mailto: by its scheme only; its clickable anchors, onclick elements,
// role=button elements and buttons that submit nothing; the conventions
// table (data-method, hx-post, data-bs-toggle, @click, Stimulus, ng-href)
// and what a rules file adds to it; url-attributes; a DOM snapshot read
// through data-nc-href, data-nc-action and data-nc-formaction, with the
// facts of the same page's HTML; deep nesting, unclosed elements and the
// caps. And the text a document shows (visibleText()), as a WACZ's pages
// give it: the body's, a declarative shadow root's and a textarea's, not
// the head's, a style's, a select's, an inert template's or a hidden
// element's, words of two blocks kept apart, clipped, in linear time.
//
//   node cli/tests/inventory/html.test.mjs

import assert from 'node:assert/strict';

import { CONVENTIONS, LIMITS, PAGE_LIMITS, TEXT_MAX, decodeEntities, htmlFacts, pageFacts, scanTags, snapshotRefs, tokenize, visibleText } from '../../inventory/html.mjs';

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

check('a document\'s title, meta tags and hidden fields', () => {
  const facts = htmlFacts(`<!doctype html><html><head><title>
      Order 1001 &ndash; Shop &amp; more</title>
    <META NAME="csrf-token" CONTENT="abc&#x2d;123"><meta property=og:title content='Shop'><meta charset="utf-8"></head>
    <body><form><input type=hidden name=_csrf value="t&quot;1"><input type="text" name="q" value="x"><INPUT TYPE="HIDDEN" NAME="step" VALUE="2"></form></body></html>`);
  assert.equal(facts.title, 'Order 1001 \u2013 Shop & more');
  assert.deepEqual(facts.metas, [{ name: 'csrf-token', content: 'abc-123' }, { name: 'og:title', content: 'Shop' }]);
  assert.deepEqual(facts.inputs, [{ name: '_csrf', value: 't"1' }, { name: 'step', value: '2' }]);
});

check('tags inside comments, scripts, styles and textareas are text', () => {
  const facts = htmlFacts(`<!-- <meta name="a" content="1"> --><script>document.write('<meta name="b" content="2">')</script>
    <style>/* <input type=hidden name=c value=3> */</style><textarea><meta name="d" content="4"></textarea><meta name="e" content="5">`);
  assert.deepEqual(facts.metas, [{ name: 'e', content: '5' }]);
  assert.deepEqual(facts.inputs, []);
});

check('what a hostile page writes is read as data, and ends where the text does', () => {
  assert.deepEqual(htmlFacts('<meta name="x" content="never closed').metas, [{ name: 'x', content: 'never closed' }]);
  assert.deepEqual(htmlFacts('<meta name=x content=1').metas, [{ name: 'x', content: '1' }]);
  assert.deepEqual(htmlFacts('<<<>>><<meta name=y content=2>').metas, [{ name: 'y', content: '2' }]);
  const names = [];
  scanTags('<input __proto__="1" constructor="2" name="n">', (name, attrs) => names.push([name, Object.keys(attrs), attrs.__proto__]));
  assert.deepEqual(names, [['input', ['__proto__', 'constructor', 'name'], '1']]);
  assert.equal({}.constructor, Object, 'nothing is polluted');
  assert.equal(htmlFacts('<title>a').title, 'a');
  assert.deepEqual(htmlFacts(''), { title: null, metas: [], inputs: [] });
});

check('input shaped for a backtracking matcher is read in one pass', () => {
  // Many attributes that never close, and tags that never end: each
  // character is looked at a bounded number of times.
  const hostile = `<a ${'b="'.repeat(20_000)}` + `<${'a '.repeat(50_000)}` + '<meta name="z" content="9">';
  let tags = 0;
  scanTags(hostile, () => (tags += 1));
  assert.ok(tags >= 1 && tags <= 3, `${tags} tags`);
});

check('a title of character references shaped for a quadratic search is read in time linear in its length', () => {
  // Each & looks for its ; a few characters ahead at most: a megabyte of
  // them is read at once, where a search to the end of the text from each
  // would take seconds, and the whole 5 MB a tokenizer reads, minutes.
  const ampersands = '&'.repeat(1_000_000);
  const page = `<title>${ampersands}</title><title>x</title>`;
  const started = performance.now();
  const title = pageFacts(page).title;
  const flows = htmlFacts(page).title;
  assert.equal(decodeEntities(`${ampersands}&amp;`), `${ampersands}&`);
  const took = performance.now() - started;
  assert.ok(title.startsWith('&&&') && title.length <= 300 && flows.startsWith('&&&'), `${title.length} ${flows.length}`);
  assert.ok(took < 3000, `${Math.round(took)} ms`);
});

check('at most LIMITS.tags tags are read', () => {
  const many = '<p>'.repeat(LIMITS.tags + 10) + '<meta name="late" content="1">';
  let tags = 0;
  assert.equal(scanTags(many, () => (tags += 1)), LIMITS.tags);
  assert.equal(tags, LIMITS.tags);
  assert.deepEqual(htmlFacts(many).metas, []);
});

check('character references: named, decimal and hex, and what is not one', () => {
  assert.equal(decodeEntities('a&amp;b&lt;&gt;&quot;&apos;&#65;&#x42;&nope;&#xZZ;&'), 'a&b<>"\'AB&nope;&#xZZ;&');
});

// --- what a page offers --------------------------------------------------------

const PAGE_URL = 'https://blog.example.com/admin/posts/42/edit?token=t';
const EDIT = `<!doctype html><html><head><title>Edit post &ndash; Blog admin</title><base href="/admin/"></head><body>
<header><nav><a href="posts?page=2" rel="next">Next <img src="x.png" alt="page"></a> <a href="/logout">Log out</a> <a href="mailto:help@example.com">Help</a> <a href="tel:+15550100">Call</a></nav></header>
<main><h1>Edit <em>post</em> 42</h1>
<form id="edit" method="post" action="/admin/posts/42" enctype="multipart/form-data" aria-label="Edit post">
  <input type="hidden" name="_method" value="patch"><input type="hidden" name="authenticity_token" value="secret-1">
  <input name="post[title]" required> <textarea name="post[body]"><a href="/not-a-link">x</a></textarea>
  <select name="post[status]"><option value="draft">Draft<option>Published</select>
  <input type="checkbox" name="post[featured]"> <input type="file" name="post[cover]" accept="image/*" multiple>
  <button>Save</button> <button type="submit" name="publish" formaction="/admin/posts/42/publish" formmethod="post">Publish</button>
  <button type="button">Preview</button> <button type="reset">Reset</button>
</form>
<input name="post[tags]" form="edit">
<form method="post" action="/admin/posts/42/archive" name="Archive"><input name="reason"><input type="submit" value="Archive"></form>
<a href="#">Bulk edit</a> <a href="javascript:void 0" aria-label="Undo">x</a> <a href="#top">Top</a> <a href="#/stats">Stats</a>
<a href="/admin/posts/42" data-method="delete">Delete</a>
<div role="button">Tile</div>
<button data-bs-toggle="modal" data-bs-target="#help">Help</button> <a href="#help" data-bs-toggle="modal">About</a> <div @click.prevent="open = true">Menu</div>
<button hx-post="/admin/cache/clear">Clear cache</button> <a ng-href="/admin/users/1">Ada</a>
<span data-action="click->menu#open">More</span> <span data-action="input->search#filter">Filter</span>
<tr data-href="/admin/posts/43/edit"></tr><div data-endpoint="https://api.example.com/v1/stats" data-other="//cdn.example.com/x"></div><img src="/a.png" data-src="/b.png">
<template><form action="/admin/later"><input name="later"></form><a href="/admin/inside">Inside</a></template>
<a href="/files/report.pdf" download>Report</a>
</main></body></html>`;

const FORMS = [
  {
    name: 'Edit post', id: 'edit', method: 'POST', enctype: 'multipart/form-data', action: 'https://blog.example.com/admin/posts/42', override: 'PATCH', inert: false,
    fields: [
      { name: 'post[title]', type: 'text', required: true },
      { name: 'post[body]', type: 'textarea' },
      { name: 'post[status]', type: 'select', options: ['draft', 'Published'] },
      { name: 'post[featured]', type: 'checkbox' },
      { name: 'post[cover]', type: 'file', multiple: true, accept: 'image/*' },
      { name: 'post[tags]', type: 'text' },
    ],
    submitters: [{ name: null, text: 'Save' }, { name: 'publish', text: 'Publish', action: 'https://blog.example.com/admin/posts/42/publish', method: 'POST' }],
    tokens: ['authenticity_token'],
  },
  { name: 'Archive', id: null, method: 'POST', enctype: null, action: 'https://blog.example.com/admin/posts/42/archive', override: null, inert: false, fields: [{ name: 'reason', type: 'text' }], submitters: [{ name: null, text: 'Archive' }], tokens: [] },
  { name: null, id: null, method: 'GET', enctype: null, action: 'https://blog.example.com/admin/later', override: null, inert: true, fields: [{ name: 'later', type: 'text' }], submitters: [], tokens: [] },
];

check('a page\'s title, first heading, base, and its forms: fields, options, submitters, _method, CSRF fields by name, form= owners, a <template>\'s inert', () => {
  const facts = pageFacts(EDIT, { url: PAGE_URL });
  assert.equal(facts.title, 'Edit post – Blog admin');
  assert.equal(facts.h1, 'Edit post 42');
  assert.equal(facts.base, 'https://blog.example.com/admin/');
  assert.equal(facts.snapshot, false);
  assert.deepEqual(facts.forms, FORMS);
  assert.ok(!JSON.stringify(facts).includes('secret-1'), 'a CSRF field is named, never valued');
});

check('links made absolute against the base, a hash route, a download, a mailto: and a tel: by their scheme only, a convention\'s method and request', () => {
  const facts = pageFacts(EDIT, { url: PAGE_URL });
  assert.deepEqual(facts.links, [
    { url: 'https://blog.example.com/admin/posts?page=2', text: 'Next page', rel: 'next' },
    { url: 'https://blog.example.com/logout', text: 'Log out' },
    { url: 'mailto:', text: 'Help', scheme: 'mailto' },
    { url: 'tel:', text: 'Call', scheme: 'tel' },
    // Against a <base> that is another document, a fragment is a link to it, as a browser follows it.
    { url: 'https://blog.example.com/admin/#top', text: 'Top' },
    { url: 'https://blog.example.com/admin/#/stats', text: 'Stats' },
    { url: 'https://blog.example.com/admin/posts/42', text: 'Delete', method: 'DELETE', via: 'data-method' },
    { url: 'https://blog.example.com/admin/#help', text: 'About' },
    { url: 'https://blog.example.com/admin/cache/clear', text: 'Clear cache', method: 'POST', via: 'hx-post' },
    { url: 'https://blog.example.com/admin/users/1', text: 'Ada', via: 'ng-href' },
    { url: 'https://blog.example.com/admin/inside', text: 'Inside', inert: true },
    { url: 'https://blog.example.com/files/report.pdf', text: 'Report', download: true },
  ]);
  assert.ok(!JSON.stringify(facts).includes('help@example.com') && !JSON.stringify(facts).includes('5550100'), 'no address of a mailto: or tel: link is kept');
  assert.ok(!JSON.stringify(facts).includes('not-a-link'), 'a textarea\'s text is no markup');
});

check('clickable controls: anchors to # and javascript:, role=button, a button that submits nothing, and what conventions make clickable; an anchor in the page is none', () => {
  const facts = pageFacts(EDIT, { url: PAGE_URL });
  assert.deepEqual(facts.controls, [
    { role: 'button', name: 'Preview', via: 'button' },
    { role: 'link', name: 'Bulk edit', via: 'anchor', href: '#' },
    { role: 'link', name: 'Undo', via: 'anchor', href: 'javascript:' },
    { role: 'button', name: 'Tile', via: 'role' },
    { role: 'button', name: 'Help', via: 'button', opens: '#help' },
    { role: 'button', name: 'Menu', via: '@click.prevent' },
    { role: 'button', name: 'Clear cache', via: 'button' },
    { role: 'button', name: 'More', via: 'data-action' },
  ]);
  assert.deepEqual(facts.attrs, [
    { element: 'tr', attr: 'data-href', url: 'https://blog.example.com/admin/posts/43/edit' },
    { element: 'div', attr: 'data-endpoint', url: 'https://api.example.com/v1/stats' },
  ]);
});

check('an anchor in the page is no link, and is a control when a convention makes it one; a hash route is a link', () => {
  const facts = pageFacts('<a href="#top">Top</a><a href="#help" data-bs-toggle="modal">About</a><a href="#/orders/42">Order</a><a href="#!/settings">Settings</a><a href="">Here</a>', { url: 'https://app.example.com/app?x=1#/home' });
  assert.deepEqual(facts.controls, [{ role: 'link', name: 'About', via: 'data-bs-toggle', opens: '#help' }]);
  assert.deepEqual(facts.links, [
    { url: 'https://app.example.com/app?x=1#/orders/42', text: 'Order' },
    { url: 'https://app.example.com/app?x=1#!/settings', text: 'Settings' },
    { url: 'https://app.example.com/app?x=1', text: 'Here' },
  ]);
});

check('an element with onclick is a button when it holds no structure, as outlines decide; a button with no form is one too', () => {
  const facts = pageFacts(
    `<body onclick="close()"><span onclick="go()">Open <b>it</b></span><div onclick="x()"><h2>Card</h2><p onclick="y()">Inner</p></div>
     <button>Outside</button><input type="button" value="Go"><input type="submit" value="Send"><img src="/i.png" alt="Zoom" onclick="z()"></body>`,
    { url: 'https://blog.example.com/a' },
  );
  assert.deepEqual(facts.controls, [
    { role: 'button', name: 'Open it', via: 'onclick' },
    { role: 'button', name: 'Inner', via: 'onclick' },
    { role: 'button', name: 'Outside', via: 'button' },
    { role: 'button', name: 'Go', via: 'button' },
    { role: 'button', name: 'Send', via: 'button' },
    { role: 'button', name: 'Zoom', via: 'onclick' },
  ]);
});

check('a rules file adds to the conventions table: an attribute that opens, links, sends or clicks', () => {
  const conventions = [...CONVENTIONS, { name: 'data-open', means: 'opens' }, { name: 'data-go', means: 'link' }, { name: 'data-post', means: 'request', method: 'POST' }, { name: 'data-tap', means: 'click' }];
  const facts = pageFacts('<p data-open="#d">Show</p><p data-go="/x">Go</p><p data-post="/y">Send</p><i data-tap="1">Tap</i><p data-other="/z">Z</p>', { url: 'https://blog.example.com/', conventions });
  assert.deepEqual(facts.controls, [{ role: 'button', name: 'Show', via: 'data-open', opens: '#d' }, { role: 'button', name: 'Tap', via: 'data-tap' }]);
  assert.deepEqual(facts.links, [{ url: 'https://blog.example.com/x', text: 'Go', via: 'data-go' }, { url: 'https://blog.example.com/y', text: 'Send', method: 'POST', via: 'data-post' }]);
  assert.deepEqual(facts.attrs, [{ element: 'p', attr: 'data-other', url: 'https://blog.example.com/z' }]);
  assert.equal(pageFacts('<p data-tap="1">Tap</p>', { url: 'https://blog.example.com/' }).controls.length, 0, 'not without the rule');
});

check('the conventions table is data: each entry an attribute and what it means', () => {
  assert.ok(CONVENTIONS.length >= 20);
  for (const entry of CONVENTIONS) {
    assert.match(entry.name, /^[a-z@:-][a-z0-9:.-]*$/, entry.name);
    assert.ok(['link', 'request', 'method', 'remote', 'click', 'opens'].includes(entry.means), entry.means);
    if (entry.means === 'request') assert.match(entry.method, /^(GET|POST|PUT|PATCH|DELETE)$/);
  }
  for (const name of ['data-method', 'data-remote', 'hx-post', 'data-turbo-method', 'data-bs-toggle', 'data-bs-target', 'data-toggle', 'data-target', 'x-on:click', '@click', 'wire:click', 'data-action', 'ng-click', 'ng-href']) {
    assert.ok(CONVENTIONS.some((e) => e.name === name), name);
  }
});

check('a DOM snapshot is read through data-nc-href, data-nc-action and data-nc-formaction, with the facts of the same page\'s HTML', () => {
  // A snapshot keeps no javascript: link, and resolves every link against the
  // page's <base>, which it then leaves out.
  const html = EDIT.replace(/<a href="javascript:void 0" aria-label="Undo">x<\/a> /, '');
  const facts = pageFacts(html, { url: PAGE_URL });
  // What snapshot.js writes of the page: links, actions and formactions
  // moved and made absolute, <base> and scripts removed, the meta first.
  const abs = (href) => new URL(href, facts.base).href;
  const snapshot = html
    .replace('<head>', '<head><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=https://blog.example.com/admin/posts/42/edit?token=t; t=1789208122110">')
    .replace(/<base href="[^"]*">/, '')
    .replace(/(<a[^>]*?) href="([^"]*)"/g, (m, before, href) => (href.startsWith('mailto:') || href.startsWith('tel:') ? `${before} data-nc-href="${href}"` : `${before} data-nc-href="${abs(href)}"`))
    .replace(/(<form[^>]*?) action="([^"]*)"/g, (m, before, action) => `${before} data-nc-action="${abs(action)}"`)
    .replace(/formaction="([^"]*)"/g, (m, action) => `data-nc-formaction="${abs(action)}"`)
    .replace(/<a ng-href="([^"]*)"/, (m, href) => `<a data-nc-href="${abs(href)}"`)
    .replace(/<tr data-href="\/admin\//, '<tr data-href="https://blog.example.com/admin/');
  const read = pageFacts(snapshot);
  assert.equal(read.snapshot, true);
  assert.equal(read.url, PAGE_URL);
  const same = (f) => ({ title: f.title, h1: f.h1, forms: f.forms, links: f.links.map(({ via, ...l }) => (via === 'ng-href' ? l : { ...l, ...(via ? { via } : {}) })), controls: f.controls, attrs: f.attrs });
  assert.deepEqual(same(read), same(facts));
  // A snapshot keeps no href but its own: an <a href> left in it is not read.
  assert.deepEqual(pageFacts('<meta name="nc-snapshot" content="1; url=https://blog.example.com/a; t=1"><a href="/b">B</a>').links, []);
});

check('what a hostile page writes is read as data: __proto__ as a field\'s name, deep nesting, unclosed elements, and the caps', () => {
  const facts = pageFacts('<form action="/f"><input name="__proto__"><input name="constructor"><select name="__proto__"><option value="__proto__">x</select></form>', { url: 'https://blog.example.com/' });
  assert.deepEqual(facts.forms[0].fields.map((f) => f.name), ['__proto__', 'constructor', '__proto__']);
  assert.equal({}.constructor, Object, 'nothing is polluted');
  // Nesting deeper than the stack holds: what is past it is read, and the end comes.
  const deep = `${'<div>'.repeat(100_000)}<a href="/deep">Deep</a>${'</div>'.repeat(100_000)}<a href="/after">After</a>`;
  const t0 = Date.now();
  const nested = pageFacts(deep, { url: 'https://blog.example.com/' });
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  assert.ok(nested.truncated, 'past LIMITS.tags');
  // Unclosed: a link's text ends at the next link, and the page's end closes the rest.
  const open = pageFacts('<a href="/1">One <a href="/2">Two <button>Three', { url: 'https://blog.example.com/' });
  assert.deepEqual(open.links.map((l) => [l.url, l.text]), [['https://blog.example.com/1', 'One'], ['https://blog.example.com/2', 'Two Three']]);
  assert.deepEqual(open.controls, [{ role: 'button', name: 'Three', via: 'button' }]);
  // A name is clipped, and so many links are kept and no more.
  const long = pageFacts(`<a href="/x">${'word '.repeat(200)}</a>${'<a href="/y">y</a>'.repeat(PAGE_LIMITS.links + 5)}`, { url: 'https://blog.example.com/' });
  assert.equal(long.links[0].text.length, PAGE_LIMITS.text);
  assert.equal(long.links.length, PAGE_LIMITS.links);
  assert.deepEqual(pageFacts(''), { url: null, snapshot: false, title: null, h1: null, base: null, forms: [], links: [], controls: [], attrs: [], truncated: false });
});

check('the tokenizer gives start tags, end tags and text in order, and says when it stopped short', () => {
  const seen = [];
  const read = tokenize('a<p class=x>b &amp; c</p><!-- d --><br/>e < f', { onStart: (name, attrs) => seen.push(['start', name, { ...attrs }]), onEnd: (name) => seen.push(['end', name]), onText: (text) => seen.push(['text', text]) });
  assert.deepEqual(seen, [['text', 'a'], ['start', 'p', { class: 'x' }], ['text', 'b &amp; c'], ['end', 'p'], ['start', 'br', {}], ['text', 'e '], ['text', '<'], ['text', ' f']]);
  assert.deepEqual(read, { tags: 2, truncated: false });
});

check('visibleText: the body\'s text, a shadow root\'s and a textarea\'s, and nothing of the head, styles, selects, inert templates or hidden elements', () => {
  const text = visibleText(
    `<!DOCTYPE html><html><head><title>Not this</title><style>p::after{content:"no"}</style><meta name="x" content="no"></head><body>` +
      `<h1>Spring &amp; summer</h1><p>One<b>Two</b></p><div>Three</div><div hidden><div>no</div>still no</div><span aria-hidden="true">no</span>` +
      `<template><p>inert, no</p></template><my-card><template shadowrootmode="closed"><p>From the shadow</p></template></my-card>` +
      `<select><option>no option</option></select><textarea>typed &lt;here&gt;</textarea><img alt="Logo"><!-- a comment, no --><noscript>no</noscript></body></html>`,
  );
  assert.equal(text, 'Spring & summer OneTwo Three From the shadow typed <here> Logo');
});

check('visibleText: what is not shown nests as the page nests it, unclosed or with the same name inside', () => {
  assert.equal(visibleText('<div hidden><div><div>no</div></div>no</div><p>yes</p>'), 'yes');
  assert.equal(visibleText('<section hidden>no <p>no'), '');
  assert.equal(visibleText('<p>a</p><br><p>b</p>'), 'a b');
});

check('visibleText: at most TEXT_MAX characters by default, or `max`, never half a surrogate pair', () => {
  assert.equal(TEXT_MAX, 100_000);
  assert.equal(visibleText(`<p>${'word '.repeat(50_000)}</p>`).length, TEXT_MAX);
  assert.equal(visibleText(`<p>${'😀'.repeat(10)}</p>`, { max: 5 }), '😀😀');
  assert.equal(visibleText(''), '');
  assert.equal(visibleText(null), '');
});

check('visibleText: hostile input is read in time linear in its size', () => {
  const time = (n) => {
    const input = '<div hidden>'.repeat(n) + '<p>'.repeat(n) + '&amp'.repeat(n);
    const start = performance.now();
    visibleText(input);
    return performance.now() - start;
  };
  time(1000);
  const [small, large] = [5_000, 40_000].map(time);
  assert.ok(large / Math.max(small, 0.5) < 30, `${small.toFixed(1)} ms, then ${large.toFixed(1)} ms`);
});

check('snapshotRefs: the resource layout repeated with nothing to end it, in a stylesheet, an inline style and attributes, is read in time linear in its size', () => {
  // A page's CSS text is serialized as it is: a string of ../w/ with no
  // delimiter is read once, from where each path ends, not again from each ../w/ in it.
  const run = '../w/a'.repeat(Math.ceil(1_000_000 / 6));
  const attr = '../w/a'.repeat(Math.ceil(4096 / 6));
  const doc = `<!DOCTYPE html><html><head><style>.a{content:"${run}"}</style></head><body>${`<div style="background:url(${attr})"></div>`.repeat(1000)}</body></html>`;
  const started = performance.now();
  const sheet = snapshotRefs(`.a{content:"${run}"}`, { css: true });
  const page = snapshotRefs(doc);
  const took = performance.now() - started;
  assert.ok(sheet.size <= 1 && page.size <= 2, `${sheet.size} ${page.size}`);
  assert.ok(took < 3000, `${Math.round(took)} ms`);
  // Each path ends where its attribute, string or url() does.
  const named = snapshotRefs('<img src="../w/https/cdn.example.com/a.png"><div style="background:url(../w/https/cdn.example.com/b.png),url(\'../w/https/cdn.example.com/c.png\')">');
  assert.deepEqual([...named.keys()], ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png', 'https://cdn.example.com/c.png']);
});

console.log('html');
console.log(results.join('\n'));
