// A project's screens (cli/inventory/screens.mjs) and their coverage
// (cli/inventory/coverage.mjs), how they are printed (text.mjs), and how
// `screen` names one (commands/reports.mjs): from the shop walks the
// browser tests record (cli/tests/fixtures/), read from their pages' HTML
// without events and with them alike; and from captures written to make a
// point: a top-level document told from a frame's, a worker's and a
// redirect's, in a HAR without frames too, across seqs; a prerendered
// document; a single-page app's routes, hash routes among them, from
// navigate events, an anchor in the page that is no visit, and a link to a
// route never visited; buttons and clickable anchors from HTML and from
// outlines, one never clicked, matched to clicks by their names whatever
// their numbers; forms from HTML and outlines as one, never submitted,
// partly sent, and a _method override, a body read from the params a HAR
// lists without its text too; links never followed by their
// template and query names, counted by the most one page held, downloads,
// external links, mailto:, logouts and destructive targets; a query
// parameter that routes a screen, one that does not, and a route rule; the
// state carried from seq to seq, and events read after entries, as a HAR
// has them; what a page wrote masked, and printed escaped; the same
// report whatever order captures come in; and a single-page app's route
// read from its DOM snapshot, with what the snapshot named and stored no
// body for.
//
//   node cli/tests/inventory/screens.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { findScreens } from '../../commands/reports.mjs';
import { buildCoverage, buildResourceCoverage } from '../../inventory/coverage.mjs';
import { createDigester } from '../../inventory/digest.mjs';
import { buildInventory, canonicalJson } from '../../inventory/merge.mjs';
import { parseRules } from '../../inventory/rules.mjs';
import { buildScreens, nameKey, titleTemplate } from '../../inventory/screens.mjs';
import { coverageLines, resourcesLines, screenLines, screensLines } from '../../inventory/text.mjs';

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
const SHOP = 'http://blog.example.test:8790';
const BLOG = 'https://blog.example.com';
const fixture = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), 'utf8'));

/**
 * A HAR's log as one capture's digests, its entries cut into `cut` seqs,
 * each with its own events; `cached` is the JSON of what the reader caches
 * of each seq (cli/inventory/reader.mjs): its digest and its state.
 */
function captureOf(log, { id = log._capture?.id ?? 'capture', rules = NONE, cut = 1, policy = log._capture?.policy ?? null, eventsLast = false } = {}) {
  const digests = [];
  const cached = [];
  let state = null;
  let offset = 0;
  const entries = log.entries;
  const events = log._events ?? [];
  const size = Math.max(1, Math.ceil(entries.length / cut));
  const perSeq = Math.max(1, Math.ceil(events.length / cut));
  for (let k = 0; k < cut; k++) {
    const d = createDigester({ rules, state, offset });
    for (const page of log.pages ?? []) d.addPage(page);
    // A chunk view gives a seq's events before its entries; a HAR, all its entries before log._events.
    if (!eventsLast) for (const event of events.slice(k * perSeq, (k + 1) * perSeq)) d.addEvent(event);
    for (const entry of entries.slice(k * size, (k + 1) * size)) d.addEntry(entry);
    if (eventsLast) for (const event of events.slice(k * perSeq, (k + 1) * perSeq)) d.addEvent(event);
    const done = d.finish();
    digests.push(JSON.parse(JSON.stringify(done.digest)));
    state = JSON.parse(JSON.stringify(done.state));
    cached.push(JSON.stringify({ seq: k + 1, digest: done.digest, state: done.state }));
    offset += done.digest.entries;
  }
  return { id, startedAt: log._capture?.startedAt ?? '2026-10-27T10:00:00.000Z', endedAt: null, status: 'finished', policy, digests, cached };
}

/** The screens and coverage of `captures`, as the commands build them. */
function report(captures, rules = NONE) {
  const { inventory, templates } = buildInventory({ project: 'blog', captures, rules, types: 'all', version: '1.2.0' });
  const built = buildScreens({ captures, rules, inventory, templates });
  return { inventory, ...built, coverage: buildCoverage({ screens: built.screens, inventory, captures: built.captures }) };
}

// --- captures written to make a point -------------------------------------------

const T0 = Date.parse('2026-10-27T10:00:00.000Z');
/** A capture's log, built entry by entry and event by event. */
function logOf(id) {
  let clock = T0;
  let pages = 0;
  let requests = 0;
  const log = { _capture: { id, startedAt: new Date(T0).toISOString() }, pages: [], entries: [], _events: [] };
  const tick = (ms = 10) => (clock += ms);
  const at = () => new Date(clock).toISOString();
  const b = {
    log,
    /** A new page of the tab, begun now. */
    page(url) {
      pages += 1;
      const page = { id: `page_${pages}`, startedDateTime: at(), title: url };
      log.pages.push(page);
      return page.id;
    },
    /** A document of `page`: the tab's top frame by default. */
    doc(page, url, html, { method = 'GET', status = 200, frame = 'TOP', tab = 7, target = null, requestId = null, begin = false } = {}) {
      if (!begin) tick();
      requests += 1;
      const entry = {
        pageref: page, startedDateTime: at(), time: 5, _resourceType: 'document', _tabId: tab, _frameId: frame, _requestId: requestId ?? `R${requests}`,
        request: { method, url, headers: [], queryString: [], cookies: [], httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: 0 },
        response: { status, statusText: '', headers: status >= 300 && status < 400 ? [{ name: 'Location', value: '/next' }] : [], cookies: [], content: html === null ? { size: 0, mimeType: 'text/html' } : { size: html.length, mimeType: 'text/html; charset=utf-8', text: html }, redirectURL: '', httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: -1 },
        cache: {}, timings: { send: 0, wait: 5, receive: 0 },
      };
      if (target) entry._target = target;
      log.entries.push(entry);
      return entry;
    },
    /** An API call or a form's request of `page`. */
    call(page, method, url, { body = null, mime = 'application/x-www-form-urlencoded', type = 'fetch', status = 200, tab = 7, override = null } = {}) {
      tick();
      requests += 1;
      const entry = {
        pageref: page, startedDateTime: at(), time: 5, _resourceType: type, _tabId: tab, _frameId: 'TOP', _requestId: `R${requests}`,
        request: { method, url, headers: [], queryString: [], cookies: [], httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: body ? body.length : 0, ...(body !== null ? { postData: { mimeType: mime, text: body } } : {}) },
        response: { status, statusText: '', headers: [], cookies: [], content: { size: 2, mimeType: 'application/json', text: '{}' }, redirectURL: '', httpVersion: 'HTTP/1.1', headersSize: -1, bodySize: 2 },
        cache: {}, timings: { send: 0, wait: 5, receive: 0 },
      };
      if (override) entry._methodOverride = override;
      log.entries.push(entry);
      return entry;
    },
    /** An event of the tab's top frame, now. */
    event(kind, fields) {
      tick(1);
      log._events.push({ id: `b.${log._events.length + 1}`, kind, t: clock, tab: 7, frame: 'TOP', top: true, ...fields });
    },
  };
  return b;
}

const ADMIN = `<!doctype html><html><head><title>Dashboard – Blog admin</title></head><body>
<nav><a href="/admin/posts">Posts</a> <a href="/admin/settings">Settings</a> <a href="/admin/users/1">Ada</a> <a href="/admin/users/2">Grace</a>
<a href="https://help.example.org/docs">Help</a> <a href="mailto:help@example.com">Mail</a> <a href="/logout">Log out</a>
<a href="/exports/posts.csv" download>Export</a> <a href="#/stats">Stats</a> <a href="#/activity">Activity</a></nav>
<main><h1>Dashboard</h1><button data-bs-toggle="modal" data-bs-target="#help">Help</button> <button hx-post="/admin/cache/clear">Clear cache</button>
<div data-endpoint="/admin/api/stats"></div></main></body></html>`;
const POSTS = (n) => `<!doctype html><html><head><title>Posts – Blog admin</title></head><body><main><h1>Posts</h1>
<form role="search" method="get" action="/admin/posts" aria-label="Search"><input type="search" name="q"><select name="status"><option>draft<option>published</select><button>Search</button></form>
<p><a href="#">Bulk edit</a> <a href="/admin/posts?page=2" rel="next">Next</a></p>
<table>${Array.from({ length: n }, (_, i) => `<tr><td><a href="/admin/posts/${i + 1}/edit">Post ${i + 1}</a></td><td><button>Edit</button> <input type="checkbox" aria-label="Select post ${i + 1}"> <button type="button">Select post ${i + 1}</button></td></tr>`).join('')}</table></main></body></html>`;
const EDIT = (id) => `<!doctype html><html><head><title>Edit post ${id} – Blog admin</title></head><body><main><h1>Edit post</h1>
<form method="post" action="/admin/posts/${id}" enctype="multipart/form-data" aria-label="Edit post"><input type="hidden" name="_method" value="patch"><input type="hidden" name="_csrf" value="csrf-secret-77">
<input name="post[title]" required><textarea name="post[body]"></textarea><input type="checkbox" name="post[featured]"><input type="file" name="post[cover]">
<button>Save</button></form>
<form method="post" action="/admin/posts/${id}/archive" aria-label="Archive"><input name="reason"><button>Archive</button></form>
<a href="/admin/posts/${id}" data-method="delete">Delete</a> <a href="#" id="preview">Preview</a></main></body></html>`;

/** The walk through the blog admin: the dashboard, a route, the posts, an edit saved; clicks and outlines as Standard records them. */
function adminWalk({ id = '20261027-100000-admin', events = true } = {}) {
  const b = logOf(id);
  const p1 = b.page(`${BLOG}/admin`);
  b.doc(p1, `${BLOG}/admin?token=walk`, ADMIN, { begin: true });
  // A frame of the dashboard, and a worker's document: no screens of their own.
  b.doc(p1, `${BLOG}/admin/widget`, '<title>Widget</title><a href="/admin/widget/more">More</a>', { frame: 'CHILD' });
  b.doc(p1, `${BLOG}/admin/oopif`, '<title>Frame</title>', { frame: 'OTHER', target: { type: 'iframe', url: `${BLOG}/admin/oopif` } });
  if (events) {
    b.event('navigate', { url: `${BLOG}/admin?token=walk`, page: p1, how: 'load', title: 'Dashboard – Blog admin' });
    b.event('outline', { url: `${BLOG}/admin?token=walk`, page: p1, reason: 'load', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'button', name: 'Help', type: 'submit' }, { d: 1, role: 'button', name: 'Clear cache', type: 'submit' }] } });
    b.event('click', { url: `${BLOG}/admin?token=walk`, page: p1, role: 'link', name: 'Stats' });
    b.event('navigate', { url: `${BLOG}/admin?token=walk#/stats`, page: p1, how: 'same-document', title: 'Dashboard – Blog admin' });
    b.event('click', { url: `${BLOG}/admin?token=walk#/stats`, page: p1, role: 'button', name: 'Help' });
    b.event('click', { url: `${BLOG}/admin?token=walk#/stats`, page: p1, role: 'link', name: 'Posts' });
  }
  const p2 = b.page(`${BLOG}/admin/posts`);
  b.doc(p2, `${BLOG}/admin/posts?token=walk`, POSTS(3), { begin: true });
  if (events) {
    b.event('navigate', { url: `${BLOG}/admin/posts?token=walk`, page: p2, how: 'load', title: 'Posts – Blog admin' });
    // A button the page's script added: in its outline only. The search form, whose role is search, is a landmark there, its button no form's.
    b.event('outline', { url: `${BLOG}/admin/posts?token=walk`, page: p2, reason: 'load', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'main' }, { d: 1, role: 'search' }, { d: 2, role: 'searchbox', name: 'Search', field: 'q' }, { d: 2, role: 'button', name: 'Search', type: 'submit' }, { d: 1, role: 'button', name: 'Export CSV', type: 'button' }, { d: 1, role: 'button', name: 'Bulk edit', implicit: true }, { d: 1, role: 'link', name: 'Post 1', href: '/admin/posts/1/edit' }] } });
    b.event('outline', { url: `${BLOG}/admin/posts?token=walk`, page: p2, reason: 'action', detail: { same: 'b.9' } });
    b.event('click', { url: `${BLOG}/admin/posts?token=walk`, page: p2, role: 'button', name: 'Select post 2' });
    b.event('submit', { url: `${BLOG}/admin/posts?token=walk`, page: p2, method: 'GET', action: '/admin/posts', name: 'Search' });
    b.event('click', { url: `${BLOG}/admin/posts?token=walk`, page: p2, role: 'link', name: 'Post 2' });
  }
  const p3 = b.page(`${BLOG}/admin/posts/2/edit`);
  b.doc(p3, `${BLOG}/admin/posts/2/edit?token=walk`, EDIT(2), { begin: true });
  if (events) {
    b.event('navigate', { url: `${BLOG}/admin/posts/2/edit?token=walk`, page: p3, how: 'load', title: 'Edit post 2 – Blog admin' });
    // The edit form's outline: the form by its method, without its hidden _method, merged with the HTML's.
    b.event('outline', { url: `${BLOG}/admin/posts/2/edit?token=walk`, page: p3, reason: 'load', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'form', name: 'Edit post', method: 'POST', action: '/admin/posts/2' }, { d: 1, role: 'textbox', name: 'Title', field: 'post[title]' }, { d: 1, role: 'checkbox', name: 'Featured', field: 'post[featured]' }, { d: 1, role: 'button', name: 'Save', type: 'submit' }, { d: 0, role: 'button', name: 'Preview', implicit: true }] } });
    b.event('click', { url: `${BLOG}/admin/posts/2/edit?token=walk`, page: p3, role: 'link', name: 'Preview' });
    b.event('click', { url: `${BLOG}/admin/posts/2/edit?token=walk`, page: p3, role: 'button', name: 'Save' });
    b.event('submit', { url: `${BLOG}/admin/posts/2/edit?token=walk`, page: p3, method: 'POST', override: 'PATCH', action: '/admin/posts/2', name: 'Edit post' });
  }
  const boundary = '----x';
  const body = [`--${boundary}`, 'Content-Disposition: form-data; name="_method"', '', 'patch', `--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', 'csrf-secret-77', `--${boundary}`, 'Content-Disposition: form-data; name="post[title]"', '', 'Spring', `--${boundary}`, 'Content-Disposition: form-data; name="post[body]"', '', 'Text', `--${boundary}`, 'Content-Disposition: form-data; name="post[cover]"; filename=""', 'Content-Type: application/octet-stream', '', '', `--${boundary}--`, ''].join('\r\n');
  b.call(p3, 'POST', `${BLOG}/admin/posts/2`, { body, mime: `multipart/form-data; boundary=${boundary}`, type: 'document', status: 302, override: 'PATCH' });
  const p4 = b.page(`${BLOG}/admin/posts`);
  b.doc(p4, `${BLOG}/admin/posts?token=walk&saved=1`, POSTS(3), { begin: true });
  if (events) b.event('navigate', { url: `${BLOG}/admin/posts?token=walk&saved=1`, page: p4, how: 'load', title: 'Posts – Blog admin' });
  return b.log;
}

const walk = adminWalk();
const { screens, coverage, captures: seen } = report([captureOf(walk)]);
const byPath = (list, path) => list.find((s) => s.path === path);

check('screens: top-level documents and routes, not a frame\'s document nor a worker\'s; a route from a same-document navigation', () => {
  assert.deepEqual(screens.map((s) => [s.method, s.origin, s.path, s.visits]), [
    ['GET', BLOG, '/admin', 1],
    ['GET', BLOG, '/admin#/stats', 1],
    ['GET', BLOG, '/admin/posts', 2],
    ['GET', BLOG, '/admin/posts/{postId}/edit', 1],
  ]);
  assert.deepEqual(seen, [{ id: '20261027-100000-admin', actions: true, navigations: true }]);
  const posts = byPath(screens, '/admin/posts');
  assert.equal(posts.title, 'Posts – Blog admin');
  assert.deepEqual(posts.headings, [{ text: 'Posts', count: 2 }]);
  assert.deepEqual(posts.from, { html: 2, outlines: 2, snapshots: 0 });
  assert.deepEqual(posts.queries, [['saved', 'token'], ['token']]);
});

check('a screen\'s forms, from its HTML and its outline as one: its fields, a _method override, CSRF fields by name, its submits', () => {
  const edit = byPath(screens, '/admin/posts/{postId}/edit');
  assert.deepEqual(edit.forms.map((f) => [f.name, f.method, f.override, f.action.path, f.fields.map((x) => `${x.name}:${x.type}`), f.tokens, f.from]), [
    ['Edit post', 'POST', 'PATCH', '/admin/posts/{postId}', ['post[title]:text', 'post[body]:textarea', 'post[featured]:checkbox', 'post[cover]:file'], ['_csrf'], { html: 1, outline: 1 }],
    ['Archive', 'POST', null, '/admin/posts/{postId}/archive', ['reason:text'], [], { html: 1 }],
  ]);
  assert.deepEqual(edit.submits, [{ method: 'PATCH', origin: BLOG, path: '/admin/posts/{postId}', count: 1 }]);
  assert.ok(!JSON.stringify(screens).includes('csrf-secret-77'), 'a CSRF field\'s value is never kept');
});

check('a screen\'s links by template and query names, and its buttons and clickable anchors, with their clicks, by name whatever their numbers', () => {
  const posts = byPath(screens, '/admin/posts');
  // Counted on every visit, the most one page held: the table's three rows.
  assert.deepEqual(posts.links.map((l) => [l.method, l.path, l.query, l.count, l.most, l.texts.map((t) => t.text)]), [
    ['GET', '/admin/posts', ['page'], 2, 1, ['Next']],
    ['GET', '/admin/posts/{postId}/edit', [], 7, 3, ['Post 1', 'Post 2', 'Post 3']],
  ]);
  assert.deepEqual(posts.controls.map((c) => [c.role, c.name, c.via, c.clicks, c.from]), [
    ['link', 'Bulk edit', 'anchor', 0, { html: 2, outline: 1 }],
    ['button', 'Edit', 'button', 0, { html: 6 }],
    ['button', 'Export CSV', 'outline', 0, { outline: 1 }],
    ['button', 'Select post {n}', 'button', 1, { html: 6 }],
  ]);
  assert.equal(nameKey('Select  post 12'), nameKey('select post 3'));
  const admin = byPath(screens, '/admin');
  assert.deepEqual(admin.attrs.map((a) => [a.element, a.attr, a.path]), [['div', 'data-endpoint', '/admin/api/stats']]);
  assert.deepEqual(admin.controls.map((c) => [c.name, c.via, c.opens, c.clicks]), [['Clear cache', 'button', null, 0], ['Help', 'button', '#help', 1]]);
});

check('coverage: links never followed by template and query names, a hash route among them; downloads; what is skipped', () => {
  assert.deepEqual(coverage.neverVisited.map((v) => [v.path, v.query, v.links, v.texts.map((t) => t.text), v.on.map((o) => o.path)]), [
    ['/admin#/activity', [], 1, ['Activity'], ['/admin']],
    ['/admin/posts', ['page'], 1, ['Next'], ['/admin/posts']],
    ['/admin/settings', [], 1, ['Settings'], ['/admin']],
    ['/admin/users/{userId}', [], 2, ['Ada', 'Grace'], ['/admin']],
  ]);
  assert.deepEqual(coverage.downloads.map((d) => [d.path, d.texts[0].text]), [['/exports/posts.csv', 'Export']]);
  assert.deepEqual(coverage.skipped, { external: 1, schemes: { mailto: 1 }, logout: 1 });
});

check('coverage: forms and requests never sent, a destructive one flagged; fields of a form never sent; a GET form submitted by its submit event', () => {
  assert.deepEqual(coverage.neverSubmitted.map((x) => [x.kind, x.method, x.path, x.via, x.text, x.fields, x.destructive]), [
    ['link', 'POST', '/admin/cache/clear', 'hx-post', 'Clear cache', [], false],
    ['link', 'DELETE', '/admin/posts/{postId}', 'data-method', 'Delete', [], true],
    ['form', 'POST', '/admin/posts/{postId}/archive', null, 'Archive', ['reason'], false],
  ]);
  assert.deepEqual(coverage.partly.map((p) => [p.name, p.method, p.path, p.fields]), [['Edit post', 'PATCH', '/admin/posts/{postId}', ['post[featured]']]]);
});

check('coverage: buttons and clickable anchors never clicked, from the page\'s HTML and from outlines', () => {
  assert.deepEqual(coverage.neverClicked.map((c) => [c.on.map((o) => o.path).join(' '), c.role, c.name, c.via]), [
    ['/admin', 'button', 'Clear cache', 'button'],
    ['/admin/posts', 'link', 'Bulk edit', 'anchor'],
    ['/admin/posts', 'button', 'Edit', 'button'],
    ['/admin/posts', 'button', 'Export CSV', 'outline'],
  ]);
  assert.equal(coverage.clicksRecorded, 1);
  assert.equal(coverage.controlsNotKnown, 0);
});

check('coverage prints each section as docs/cli.md shows it', () => {
  const lines = coverageLines('blog', coverage);
  assert.deepEqual(lines, [
    'blog · coverage of 4 screens in 1 capture · clicks recorded in 1 capture',
    'never visited    GET /admin#/activity               link "Activity" on /admin (1 capture)',
    '                 GET /admin/posts ?page             link "Next" on /admin/posts (1 capture)',
    '                 GET /admin/settings                link "Settings" on /admin (1 capture)',
    '                 GET /admin/users/{userId}          2 links on /admin, none followed',
    'never submitted  POST /admin/cache/clear            hx-post "Clear cache" on /admin',
    '                 DELETE /admin/posts/{postId}       link data-method=delete "Delete" on /admin/posts/{postId}/edit  ⚠ destructive',
    '                 POST /admin/posts/{postId}/archive form "Archive" on /admin/posts/{postId}/edit (field: reason)',
    'partly           form "Edit post" on /admin/posts/{postId}/edit: field "post[featured]" never sent',
    'never clicked    button "Clear cache" on /admin (page HTML and outline; no click recorded)',
    '                 link "#" "Bulk edit" on /admin/posts (clickable anchor; no click recorded)',
    '                 button "Edit" on /admin/posts (page HTML; no click recorded)',
    '                 button "Export CSV" on /admin/posts (outline; no click recorded)',
    'downloads        GET /exports/posts.csv             link "Export" on /admin, never fetched',
    'skipped 1 external, 1 mailto:, 1 logout',
  ]);
});

check('screens prints the summary and a line per screen; screen prints one whole', () => {
  const { inventory } = report([captureOf(walk)]);
  const lines = screensLines('blog', inventory.captures, screens, coverage);
  assert.equal(lines[0], 'blog · 1 capture (Oct 27) · 4 screens (3 from page HTML, 1 from page activity) · 4 more linked but never visited');
  assert.equal(lines[1], BLOG);
  assert.match(lines[4], /^ {2}GET {2}\/admin\/posts +"Posts – Blog admin" +2 visits {2}form "Search" \(q, status\) {2}4 links {2}4 buttons$/);
  assert.match(lines[5], /^ {2}GET {2}\/admin\/posts\/\{postId\}\/edit +"Edit post 2 – Blog admin" +1 visit {2}form "Edit post" → PATCH \/admin\/posts\/\{postId\} via _method \(post\[title\], post\[body\], post\[featured\], post\[cover\]:file\) \+1 {2}1 link {2}1 button$/);
  const one = screenLines(byPath(screens, '/admin/posts/{postId}/edit'));
  assert.equal(one[0], `GET ${BLOG}/admin/posts/{postId}/edit · "Edit post 2 – Blog admin" · 1 visit in 1 capture`);
  assert.ok(one.includes('    fields  post[title] required · post[body]:textarea · post[featured]:checkbox · post[cover]:file'), one.join('\n'));
  assert.ok(one.includes('    tokens  _csrf  (names only)'), one.join('\n'));
  assert.ok(one.some((l) => /^ {2}link "#" "Preview" {2}\(clickable anchor\) {2}clicked 1×$/.test(l)), one.join('\n'));
  assert.ok(one.some((l) => /^outlines {2}20261027-100000-admin e\d+ {2}\(the latest of each capture\)$/.test(l)), one.join('\n'));
});

check('without page activity, screens are read from documents alone, and what was clicked is not known', () => {
  const plain = report([captureOf(adminWalk({ id: '20261027-090000-network', events: false }))]);
  assert.deepEqual(plain.screens.map((s) => [s.path, s.visits]), [['/admin', 1], ['/admin/posts', 2], ['/admin/posts/{postId}/edit', 1]]);
  assert.equal(plain.coverage.clicksRecorded, 0);
  assert.deepEqual(plain.coverage.neverClicked, []);
  assert.ok(plain.coverage.controlsNotKnown > 0);
  assert.ok(coverageLines('blog', plain.coverage).includes('never clicked    not known: no capture recorded page activity (Light and Standard record clicks)'));
  // A capture with page activity says what a capture without it could not.
  const both = report([captureOf(adminWalk({ id: '20261027-090000-network', events: false })), captureOf(walk)]);
  assert.deepEqual(both.coverage.neverClicked.map((c) => c.name), coverage.neverClicked.map((c) => c.name));
  assert.equal(both.screens.find((s) => s.path === '/admin/posts').visits, 4);
});

check('page activity counts on the capture\'s page sites only: a control of another site is not known, never "never clicked"', () => {
  const log = adminWalk({ id: 'sites' });
  log._capture.policy = { actions: true, outlines: true, pages: ['blog.example.com'] };
  const b = logOf('other-site');
  const p = b.page('https://shop.example.org/cart');
  const cart = b.doc(p, 'https://shop.example.org/cart', '<title>Cart</title><button type="button">Apply coupon</button> <a href="#">Remove</a>', { begin: true });
  log.pages.push(...b.log.pages.map((page) => ({ ...page, id: `x${page.id}` })));
  log.entries.push({ ...cart, pageref: `x${cart.pageref}`, _tabId: 9, _frameId: 'SHOP' });
  const r = report([captureOf(log)]);
  const shop = r.screens.find((s) => s.origin === 'https://shop.example.org');
  assert.deepEqual([shop.path, shop.visits, shop.visitsWithActions, shop.controls.map((c) => [c.name, c.seenWithActions])], ['/cart', 1, 0, [['Apply coupon', false], ['Remove', false]]]);
  assert.deepEqual(r.coverage.neverClicked.map((c) => c.name), coverage.neverClicked.map((c) => c.name));
  assert.equal(r.coverage.controlsNotKnown, 2);
  assert.ok(coverageLines('blog', r.coverage).includes('                 2 more buttons on screens visited only without page activity, not known'));
  // Pages "all", or a capture with no policy that recorded actions, records them on every site.
  log._capture.policy = { actions: true, outlines: true, pages: 'all' };
  assert.ok(report([captureOf(log)]).coverage.neverClicked.some((c) => c.name === 'Apply coupon'));
});

check('a link to a hash route is not known to be never visited when no capture that recorded navigations visited its page', () => {
  // Network only: a document's request never carries its fragment, so no route is ever seen.
  const b = logOf('network-routes');
  const p1 = b.page(`${BLOG}/home`);
  b.doc(p1, `${BLOG}/home`, '<title>Home</title><a href="/app#/orders">Orders</a> <a href="/gone#/x">Gone</a>', { begin: true });
  const p2 = b.page(`${BLOG}/app`);
  b.doc(p2, `${BLOG}/app`, '<title>App</title><a href="#/orders">Orders</a> <a href="#/settings">Settings</a>', { begin: true });
  const r = report([captureOf(b.log)]);
  // A route of a page no capture loaded was never visited, whatever was recorded.
  assert.deepEqual(r.coverage.neverVisited.map((v) => v.path), ['/gone#/x']);
  assert.equal(r.coverage.routesNotKnown, 2);
  assert.deepEqual(coverageLines('blog', r.coverage).slice(1, 3), [
    'never visited    GET /gone#/x link "Gone" on /home (1 capture)',
    '                 2 more links to the routes of pages visited only without page activity, not known',
  ]);
  // With navigations recorded on the page, its routes are known: one visited, one never.
  b.event('navigate', { url: `${BLOG}/app`, page: p2, how: 'load' });
  b.event('navigate', { url: `${BLOG}/app#/orders`, page: p2, how: 'same-document' });
  const known = report([captureOf(b.log)]);
  assert.deepEqual(known.coverage.neverVisited.map((v) => v.path), ['/app#/settings', '/gone#/x']);
  assert.equal(known.coverage.routesNotKnown, 0);
});

check('a redirect is no visit: the document it leads to is, without frames as an imported HAR has none', () => {
  const b = logOf('redirects');
  const p = b.page(`${BLOG}/old`);
  b.doc(p, `${BLOG}/old`, null, { status: 301, frame: null, tab: null, requestId: 'X', begin: true });
  b.doc(p, `${BLOG}/new`, '<title>New</title>', { frame: null, tab: null, requestId: 'X' });
  b.doc(p, `${BLOG}/frame`, '<title>Frame</title>', { frame: null, tab: null });
  for (const e of b.log.entries) {
    delete e._frameId;
    delete e._tabId;
  }
  assert.deepEqual(report([captureOf(b.log)]).screens.map((s) => [s.path, s.visits, s.title]), [['/new', 1, 'New']]);
});

check('a document is one by its HTML when its entry has no _resourceType, as Firefox\'s and a proxy\'s HARs write it', () => {
  const b = logOf('firefox');
  const p = b.page(`${BLOG}/home`);
  b.doc(p, `${BLOG}/home`, '<title>Home</title><a href="/never">Never</a>', { begin: true });
  b.call(p, 'GET', `${BLOG}/api/feed`);
  for (const e of b.log.entries) for (const key of ['_resourceType', '_tabId', '_frameId', '_requestId']) delete e[key];
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.inventory.endpoints.filter((e) => e.kind === 'document').map((e) => e.path), ['/home']);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits, s.title]), [['/home', 1, 'Home']]);
  assert.deepEqual(r.coverage.neverVisited.map((v) => v.path), ['/never']);
});

check('without request ids, as a DevTools HAR has none, the next hop of a redirect is the document its Location names, hop after hop', () => {
  const b = logOf('devtools');
  const p = b.page(`${BLOG}/admin`);
  const hop = (url, location) => {
    const e = b.doc(p, url, null, { status: 302, frame: null, tab: null, begin: url === `${BLOG}/admin` });
    e.response.headers = [{ name: 'Location', value: location }];
    return e;
  };
  hop(`${BLOG}/admin`, '/admin/');
  hop(`${BLOG}/admin/`, `${BLOG}/admin/dashboard`).response.redirectURL = `${BLOG}/admin/dashboard`;
  b.doc(p, `${BLOG}/admin/dashboard`, '<title>Dashboard</title><a href="/admin/posts">Posts</a><form method="post" action="/admin/cache"><input name="all"></form>', { frame: null, tab: null });
  b.doc(p, `${BLOG}/admin/frame`, '<title>Frame</title>', { frame: null, tab: null });
  for (const e of b.log.entries) for (const key of ['_tabId', '_frameId', '_requestId']) delete e[key];
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits, s.title]), [['/admin/dashboard', 1, 'Dashboard']]);
  assert.deepEqual(r.coverage.neverVisited.map((v) => v.path), ['/admin/posts']);
  assert.deepEqual(r.coverage.neverSubmitted.map((x) => [x.method, x.path]), [['POST', '/admin/cache']]);
  // Cut between the hops, the state carries the hop to come.
  assert.equal(canonicalJson(report([captureOf(b.log, { cut: 4 })]).screens), canonicalJson(r.screens));
});

check('a capture of release 1.0.0, which filed a document under the page before it and the first under none, has its screens', () => {
  // 1.0.0 began a page when Chrome committed its document, titled it with
  // the frame's URL, and filed the document under the page open when it was
  // requested: none for the first navigation after Start. Its entries have
  // tabs and frames, no request ids, and Chrome's resource type as written.
  const b = logOf('release-1.0.0');
  const doc = (url, html, pageref, frame = 'MAIN') => {
    const e = b.doc(null, url, html, { frame, requestId: 'none' });
    delete e._requestId;
    e._resourceType = 'Document';
    if (pageref) e.pageref = pageref;
    else delete e.pageref;
    return e;
  };
  // A frame of a tab open at Start, which 1.0.0 began no page for: no screen.
  doc(`${BLOG}/ads/frame`, '<title>Ad</title>', null, 'AD');
  doc(`${BLOG}/admin`, '<title>Admin</title><a href="/admin/posts">Posts</a> <a href="/admin/users">Users</a>', null);
  const p1 = b.page(`${BLOG}/admin`);
  doc(`${BLOG}/admin/frame`, '<title>Frame</title>', p1, 'CHILD');
  doc(`${BLOG}/admin/posts`, '<title>Posts</title><form method="post" action="/admin/posts"><input name="title"></form>', p1);
  const p2 = b.page(`${BLOG}/admin/posts`);
  doc(`${BLOG}/admin/posts/2`, '<title>Post</title>', p2);
  b.page(`${BLOG}/admin/posts/2`);
  for (const e of b.log.entries) e.startedDateTime = new Date(Date.parse(e.startedDateTime) - 5).toISOString();
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits, s.title]), [['/admin', 1, 'Admin'], ['/admin/posts', 1, 'Posts'], ['/admin/posts/{postId}', 1, 'Post']]);
  assert.deepEqual(r.coverage.neverVisited.map((v) => v.path), ['/admin/users']);
  assert.deepEqual(r.coverage.neverSubmitted.map((x) => [x.method, x.path]), [['POST', '/admin/posts']]);
  assert.equal(canonicalJson(report([captureOf(b.log, { cut: 3 })]).screens), canonicalJson(r.screens));
});

check('in a capture of release 1.0.0, a frame\'s document of the template and query names of the URL a page is titled with is no main frame: that URL is compared whole, from seq to seq too', () => {
  const b = logOf('release-1.0.0-frames');
  const doc = (url, html, frame) => {
    const e = b.doc(null, url, html, { frame, requestId: 'none' });
    for (const key of ['_requestId', 'pageref']) delete e[key];
    e._resourceType = 'Document';
    return e;
  };
  b.page(`${BLOG}/posts/2?ref=home`);
  // A tab open at Start, which 1.0.0 began no page for: its frames' documents first, of another post and of another ref.
  doc(`${BLOG}/posts/9?ref=home`, '<title>Embed</title>', 'AD');
  doc(`${BLOG}/posts/2?ref=feed`, '<title>Embed</title>', 'AD2');
  doc(`${BLOG}/posts/2?ref=home`, '<title>Post 2 – Blog</title><a href="/posts">All posts</a>', 'MAIN');
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits, s.title]), [['/posts/{postId}', 1, 'Post 2 – Blog']]);
  assert.deepEqual(r.coverage.neverVisited.map((v) => v.path), ['/posts']);
  // The page in one seq and its documents in the next, the state handed from one to the other as the reader does while it reads a capture.
  const first = createDigester({ rules: NONE });
  first.addPage(b.log.pages[0]);
  const one = first.finish();
  const second = createDigester({ rules: NONE, state: one.state });
  for (const entry of b.log.entries) second.addEntry(entry);
  const split = { ...captureOf(b.log), digests: [one.digest, second.finish().digest].map((d) => JSON.parse(JSON.stringify(d))) };
  assert.equal(canonicalJson(report([split]).screens), canonicalJson(r.screens));
  // And what the cache keeps of that state has none of the URL's values.
  assert.ok(!/posts\/2|ref=home/.test(JSON.stringify(one.state)), JSON.stringify(one.state));
});

check('a form sent with _method is sent as its override though the entry has no _methodOverride, as release 1.0.0 and other tools write it', () => {
  // The admin walk without page activity, its save's entry as 1.0.0 wrote it: the override only in its multipart body.
  const plain = adminWalk({ id: 'plain', events: false });
  const old = adminWalk({ id: 'old', events: false });
  for (const e of old.entries) delete e._methodOverride;
  const sent = (log) => report([captureOf(log)]).coverage.neverSubmitted.map((x) => [x.kind, x.method, x.path]);
  assert.deepEqual(sent(old), sent(plain));
  assert.ok(!sent(old).some(([kind, method]) => kind === 'form' && method === 'PATCH'), JSON.stringify(sent(old)));
  // And a urlencoded body's _method, or an X-HTTP-Method-Override header.
  const b = logOf('urlencoded');
  const p = b.page(`${BLOG}/admin/posts/2/edit`);
  b.doc(p, `${BLOG}/admin/posts/2/edit`, '<title>Edit</title><form method="post" action="/admin/posts/2"><input type="hidden" name="_method" value="patch"><input name="post[title]"></form><form method="post" action="/admin/posts/2/tags"><input type="hidden" name="_method" value="put"><input name="tags"></form>', { begin: true });
  b.call(p, 'POST', `${BLOG}/admin/posts/2`, { body: '_method=patch&post%5Btitle%5D=x', type: 'document', status: 302 });
  b.call(p, 'POST', `${BLOG}/admin/posts/2/tags`, { body: 'tags=a' }).request.headers.push({ name: 'X-HTTP-Method-Override', value: 'PUT' });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.neverSubmitted, []);
  assert.deepEqual(r.coverage.partly, []);
  assert.deepEqual(r.inventory.endpoints.filter((e) => e.via).map((e) => [e.method, e.path, e.via]), [['PATCH', '/admin/posts/{postId}', 'POST'], ['PUT', '/admin/posts/{postId}/tags', 'POST']]);
});

check('a form body a HAR lists by its params alone, without its text, as HAR 1.2 allows, is read from them: its _method and its fields', () => {
  const b = logOf('params');
  const p = b.page(`${BLOG}/admin/posts/2/edit`);
  b.doc(p, `${BLOG}/admin/posts/2/edit`, '<title>Edit</title><form method="post" action="/admin/posts/2" aria-label="Edit post"><input type="hidden" name="_method" value="patch"><input name="post[title]"><input type="checkbox" name="post[featured]"></form><form method="post" action="/admin/posts/2/cover" enctype="multipart/form-data" aria-label="Remove cover"><input type="hidden" name="_method" value="delete"><input name="reason"></form>', { begin: true });
  const sent = (url, mimeType, fields, post = {}) => {
    b.call(p, 'POST', url, { type: 'document', status: 302 }).request.postData = { mimeType, params: fields.map(([name, value]) => ({ name, value })), ...post };
  };
  sent(`${BLOG}/admin/posts/2`, 'application/x-www-form-urlencoded', [['_method', 'patch'], ['post[title]', 'Spring']]);
  sent(`${BLOG}/admin/posts/2/cover`, 'multipart/form-data; boundary=x', [['_method', 'delete'], ['reason', 'blurry']], { text: '' });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.neverSubmitted, []);
  assert.deepEqual(r.coverage.partly.map((x) => [x.method, x.path, x.fields]), [['PATCH', '/admin/posts/{postId}', ['post[featured]']]]);
  const sentAs = r.inventory.endpoints.filter((e) => e.via).map((e) => [e.method, e.path, e.via, e.requestBody.kinds, e.requestBody.fields.map((f) => f.name)]);
  assert.deepEqual(sentAs, [
    ['PATCH', '/admin/posts/{postId}', 'POST', { form: 1 }, ['_method', 'post[title]']],
    ['DELETE', '/admin/posts/{postId}/cover', 'POST', { multipart: 1 }, ['_method', 'reason']],
  ]);
});

check('a query parameter routes a screen when it is on most visits and its values show different titles; one that does not, and a route rule', () => {
  const b = logOf('routes');
  // page= shows a title of its own; lang= is one value; q= a search, whatever the page.
  const visits = [['list', 'Posts', 'tea'], ['edit', 'Edit post', 'tea'], ['list', 'Posts', 'mug'], ['new', 'New post', 'mug'], ['edit', 'Edit post', 'mug']];
  for (const [page, title, q] of visits) {
    const p = b.page(`${BLOG}/index.php`);
    b.doc(p, `${BLOG}/index.php?page=${page}&lang=en&q=${q}`, `<title>${title}</title>`, { begin: true });
  }
  const routed = report([captureOf(b.log)]);
  assert.deepEqual(routed.screens.map((s) => [s.path, s.routing, s.visits, s.title]), [
    ['/index.php', 'page=edit', 2, 'Edit post'],
    ['/index.php', 'page=list', 2, 'Posts'],
    ['/index.php', 'page=new', 1, 'New post'],
  ]);
  // One value only: no route, whatever the rule of 80%; a rule names one all the same.
  const one = logOf('one');
  for (let i = 0; i < 3; i++) one.doc(one.page(`${BLOG}/search`), `${BLOG}/search?tab=all`, '<title>Search</title>', { begin: true });
  assert.deepEqual(report([captureOf(one.log)]).screens.map((s) => [s.path, s.routing]), [['/search', null]]);
  const rules = parseRules('route /search by query:tab');
  assert.deepEqual(report([captureOf(one.log, { rules })], rules).screens.map((s) => [s.path, s.routing]), [['/search', 'tab=all']]);
});

check('a field a person types into a GET form never routes its screen, whatever titles its values show, unless a route rule names it', () => {
  const b = logOf('search');
  const search = (q) => `<title>Results for ${q} – CRM</title><form role="search" method="get" action="/customers"><input type="hidden" name="tab" value="all"><input type="search" name="q"></form>`;
  for (const q of ['smith', 'jones', 'smith']) b.doc(b.page(`${BLOG}/customers`), `${BLOG}/customers?q=${q}`, search(q), { begin: true });
  // A header's search box on another screen sends its query to the results too.
  b.doc(b.page(`${BLOG}/results`), `${BLOG}/results?term=smith`, '<title>Smith</title>', { begin: true });
  b.doc(b.page(`${BLOG}/results`), `${BLOG}/results?term=jones`, '<title>Jones</title>', { begin: true });
  b.doc(b.page(`${BLOG}/home`), `${BLOG}/home`, '<title>Home</title><form action="/results"><input name="term"></form>', { begin: true });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.routing, s.visits]), [['/customers', null, 3], ['/home', null, 1], ['/results', null, 2]]);
  assert.ok(!canonicalJson(r.screens.map((s) => [s.path, s.routing])).includes('smith'));
  const rules = parseRules('route /customers by query:q');
  assert.deepEqual(report([captureOf(b.log, { rules })], rules).screens.filter((s) => s.path === '/customers').map((s) => [s.routing, s.visits]), [['q=jones', 1], ['q=smith', 2]]);
});

check('a parameter that routes a screen still does beside a free-text one with many values: values are counted per parameter', () => {
  const b = logOf('many-words');
  const words = ['apple', 'banana', 'cherry', 'damson', 'elder', 'fig', 'grape', 'hazel', 'kiwi', 'lemon', 'mango', 'nectar', 'olive', 'peach'];
  const pages = [['list', 'Posts'], ['edit', 'Edit post'], ['new', 'New post']];
  for (let i = 0; i < 30; i++) {
    const [page, title] = pages[i % 3];
    b.doc(b.page(`${BLOG}/index.php`), `${BLOG}/index.php?page=${page}&q=${words[i % words.length]}`, `<title>${title}</title>`, { begin: true });
  }
  const expected = [['/index.php', 'page=edit', 10], ['/index.php', 'page=list', 10], ['/index.php', 'page=new', 10]];
  const routed = report([captureOf(b.log)]);
  assert.deepEqual(routed.screens.map((s) => [s.path, s.routing, s.visits]), expected);
  const rules = parseRules('route /index.php by query:page');
  assert.deepEqual(report([captureOf(b.log, { rules })], rules).screens.map((s) => [s.path, s.routing, s.visits]), expected);
  // However many parameters of words a page is visited with, a digest keeps a bounded number of records of it.
  const many = logOf('combinations');
  for (let i = 0; i < 200; i++) many.doc(many.page(`${BLOG}/list`), `${BLOG}/list?a=${words[i % 14]}&b=${words[(i * 3) % 14]}&c=${words[(i * 5) % 13]}`, '<title>List</title>', { begin: true });
  const digest = captureOf(many.log).digests[0];
  assert.ok(Object.keys(digest.screens).length <= 60, `${Object.keys(digest.screens).length} records`);
  assert.deepEqual(report([captureOf(many.log)]).screens.map((s) => [s.path, s.routing, s.visits]), [['/list', null, 200]]);
});

check('a link to a routed screen is followed when a screen of its routing value was visited: one no visit showed is never visited', () => {
  const b = logOf('routed-links');
  const nav = '<a href="?page=list">Posts</a> <a href="/index.php?page=new">New</a> <a href="/index.php?page=settings&amp;tab=mail">Settings</a> <a href="/index.php?page=users">Users</a> <a href="/index.php?sort=asc">Sorted</a>';
  for (const [page, title] of [['list', 'Posts'], ['new', 'New post'], ['list', 'Posts'], ['new', 'New post']]) b.doc(b.page(`${BLOG}/index.php`), `${BLOG}/index.php?page=${page}`, `<title>${title}</title>${nav}`, { begin: true });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.routing]), [['/index.php', 'page=list'], ['/index.php', 'page=new']]);
  assert.deepEqual(r.screens[0].links.map((l) => [l.path, l.routing, l.query, l.texts.map((t) => t.text)]), [
    ['/index.php', 'page=list', ['page'], ['Posts']],
    ['/index.php', 'page=new', ['page'], ['New']],
    ['/index.php', 'page=users', ['page'], ['Users']],
    ['/index.php', 'page=settings', ['page', 'tab'], ['Settings']],
    ['/index.php', null, ['sort'], ['Sorted']],
  ]);
  assert.deepEqual(r.coverage.neverVisited.map((v) => [v.path, v.routing, v.query, v.on.map((o) => o.routing)]), [
    ['/index.php', 'page=users', ['page'], ['page=list', 'page=new']],
    ['/index.php', 'page=settings', ['page', 'tab'], ['page=list', 'page=new']],
    ['/index.php', null, ['sort'], ['page=list', 'page=new']],
  ]);
  assert.deepEqual(coverageLines('blog', r.coverage).slice(1, 4), [
    'never visited    GET /index.php?page=users         link "Users" on /index.php?page=list and 1 more screen (1 capture)',
    '                 GET /index.php?page=settings ?tab link "Settings" on /index.php?page=list and 1 more screen (1 capture)',
    '                 GET /index.php ?sort              link "Sorted" on /index.php?page=list and 1 more screen (1 capture)',
  ]);
});

check('a blog of thousands of posts with a hundred links each has digests smaller than its HTML, which grow far slower: siblings past a hundred keep their visits, not their links', () => {
  /** A capture of `N` posts, in four seqs as a capture is uploaded: its digests, their size and the HTML's. */
  const blog = (N) => {
    const b = logOf(`posts-${N}`);
    const slug = (n) => `notes-on-${n}-things`;
    let html = 0;
    for (let n = 0; n < N; n++) {
      const links = Array.from({ length: 100 }, (_, k) => `<a href="/posts/${slug((n + k + 1) % N)}">Notes on ${(n + k + 1) % N} things</a>`).join(' ');
      const text = `<title>Notes on ${n} things – Blog</title><h1>Notes</h1><form action="/search"><input name="q"></form>${links} <button type="button">Share</button>`;
      html += text.length;
      b.doc(b.page(`${BLOG}/posts/${slug(n)}`), `${BLOG}/posts/${slug(n)}`, text, { begin: true });
    }
    const capture = captureOf(b.log, { cut: 4 });
    return { capture, html, bytes: capture.digests.reduce((sum, d) => sum + JSON.stringify(d).length, 0) };
  };
  const one = blog(1000);
  const two = blog(2000);
  assert.ok(one.bytes <= one.html * 0.75, `digests ${one.bytes} bytes for ${one.html} bytes of HTML`);
  // A thousand posts more add their visits: a fifth of their HTML at most.
  assert.ok(two.bytes - one.bytes <= (two.html - one.html) / 5, `${two.bytes - one.bytes} bytes more for ${two.html - one.html} bytes more of HTML`);
  const N = 1000;
  const r = report([one.capture]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits, s.from.html, s.more]), [['/posts/{slug}', N, N, { pages: N - 100 }]]);
  assert.equal(r.screens[0].links.length, 1);
  assert.equal(r.screens[0].controls.map((c) => c.name).join(), 'Share');
  assert.ok(screenLines(r.screens[0]).includes('not all kept  900 more pages'), screenLines(r.screens[0]).join('\n'));
});

check('cut into seqs, with the state carried, the screens are the same, events named by their n across the capture', () => {
  const whole = report([captureOf(walk)]);
  const cut = report([captureOf(walk, { cut: 4 })]);
  assert.equal(canonicalJson(cut.screens), canonicalJson(whole.screens));
  assert.equal(canonicalJson(cut.coverage), canonicalJson(whole.coverage));
  assert.ok(whole.screens.every((s) => s.evidence.length && s.evidence.every((x) => /^[re]\d+$/.test(x.ref))));
});

check('read as a HAR is, its events after its entries, the screens and coverage are those of the chunk views', () => {
  const chunked = report([captureOf(walk)]);
  const har = report([captureOf(walk, { eventsLast: true })]);
  assert.equal(canonicalJson(har.screens), canonicalJson(chunked.screens));
  assert.equal(canonicalJson(har.coverage), canonicalJson(chunked.coverage));
});

check('an anchor in the page is no visit, nor a route to the screen the tab shows; a prerendered document is none until it is shown', () => {
  const b = logOf('anchors');
  const p = b.page(`${BLOG}/guide`);
  b.doc(p, `${BLOG}/guide`, '<title>Guide</title><a href="#install">Install</a> <a href="/guide?page=2">Next</a>', { begin: true });
  b.event('navigate', { url: `${BLOG}/guide`, page: p, how: 'load' });
  b.event('navigate', { url: `${BLOG}/guide#install`, page: p, how: 'same-document' });
  // A route of the same screen, by pushState: its query names count, as a visit's do, for the link to page 2.
  b.event('navigate', { url: `${BLOG}/guide?page=2`, page: p, how: 'same-document' });
  b.event('navigate', { url: `${BLOG}/guide#/faq`, page: p, how: 'same-document' });
  const ahead = b.page(`${BLOG}/later`);
  b.doc(ahead, `${BLOG}/later`, '<title>Later</title>', { begin: true })._prerender = true;
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits]), [['/guide', 1], ['/guide#/faq', 1]]);
  assert.deepEqual(r.coverage.neverVisited, []);
});

check('a frame\'s document in a later seq of a HAR without frames is no visit: the page\'s first document was read before', () => {
  const b = logOf('frameless');
  const p = b.page(`${BLOG}/home`);
  b.doc(p, `${BLOG}/home`, '<title>Home</title>', { frame: null, tab: null, begin: true });
  b.call(p, 'GET', `${BLOG}/api/a`);
  b.doc(p, `${BLOG}/embed`, '<title>Embed</title>', { frame: null, tab: null });
  for (const e of b.log.entries) {
    delete e._frameId;
    delete e._tabId;
  }
  // The page is in the first seq only, as a chunk carries the pages first seen in it.
  const capture = captureOf({ ...b.log, pages: [] }, { cut: 2 });
  const first = createDigester({ rules: NONE });
  for (const page of b.log.pages) first.addPage(page);
  for (const entry of b.log.entries.slice(0, 2)) first.addEntry(entry);
  const one = first.finish();
  const second = createDigester({ rules: NONE, state: JSON.parse(JSON.stringify(one.state)), offset: 2 });
  second.addEntry(b.log.entries[2]);
  capture.digests = [JSON.parse(JSON.stringify(one.digest)), JSON.parse(JSON.stringify(second.finish().digest))];
  assert.deepEqual(report([capture]).screens.map((s) => [s.path, s.visits]), [['/home', 1]]);
});

check('a link on a page and on its route, as their outlines show it, is one link; a button the HTML names is named by it, however many outlines saw it', () => {
  const b = logOf('route-links');
  const p = b.page(`${BLOG}/home`);
  b.doc(p, `${BLOG}/home`, '<title>Home</title><a href="/about">About</a> <a href="#/news">News</a> <button>Go</button>', { begin: true });
  const nodes = [{ d: 0, role: 'link', name: 'About', href: '/about' }, { d: 0, role: 'button', name: 'Go', type: 'submit' }];
  b.event('navigate', { url: `${BLOG}/home`, page: p, how: 'load' });
  b.event('outline', { url: `${BLOG}/home`, page: p, reason: 'load', detail: { format: 'outline/1', nodes } });
  b.event('outline', { url: `${BLOG}/home`, page: p, reason: 'action', detail: { format: 'outline/1', nodes } });
  b.event('navigate', { url: `${BLOG}/home#/news`, page: p, how: 'same-document' });
  b.event('outline', { url: `${BLOG}/home#/news`, page: p, reason: 'route', detail: { format: 'outline/1', nodes } });
  b.event('outline', { url: `${BLOG}/home#/news`, page: p, reason: 'action', detail: { format: 'outline/1', nodes } });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.neverVisited.map((v) => [v.path, v.links, v.on.map((o) => o.path)]), [['/about', 1, ['/home', '/home#/news']]]);
  const home = r.screens.find((s) => s.path === '/home');
  assert.deepEqual(home.controls.map((c) => [c.name, c.via, c.from]), [['Go', 'button', { html: 1, outline: 2 }]]);
  assert.deepEqual(r.screens.find((s) => s.path === '/home#/news').controls.map((c) => [c.name, c.via, c.from]), [['Go', 'outline', { outline: 2 }]]);
});

check('a button never clicked on a document and on its routes is listed once, with its screens; a click on a route counts on that route alone', () => {
  const b = logOf('route-buttons');
  const p = b.page(`${BLOG}/app`);
  b.doc(p, `${BLOG}/app`, '<title>App</title><button>Export CSV</button>', { begin: true });
  const nodes = (...more) => [{ d: 0, role: 'button', name: 'Export CSV', type: 'submit' }, ...more];
  const save = { d: 0, role: 'button', name: 'Save', type: 'button' };
  b.event('navigate', { url: `${BLOG}/app`, page: p, how: 'load' });
  b.event('outline', { url: `${BLOG}/app`, page: p, reason: 'load', detail: { format: 'outline/1', nodes: nodes() } });
  b.event('navigate', { url: `${BLOG}/app#/orders/7`, page: p, how: 'same-document' });
  b.event('outline', { url: `${BLOG}/app#/orders/7`, page: p, reason: 'route', detail: { format: 'outline/1', nodes: nodes(save) } });
  b.event('click', { url: `${BLOG}/app#/orders/7`, page: p, role: 'button', name: 'Save' });
  // Another route's Save, which an app's view may hold for something else: never clicked there.
  b.event('navigate', { url: `${BLOG}/app#/settings`, page: p, how: 'same-document' });
  b.event('outline', { url: `${BLOG}/app#/settings`, page: p, reason: 'route', detail: { format: 'outline/1', nodes: nodes(save) } });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.neverClicked.map((c) => [c.name, c.via, c.from, c.on.map((o) => o.path)]), [
    ['Export CSV', 'button', { html: 1, outline: 3 }, ['/app', '/app#/orders/{orderId}', '/app#/settings']],
    ['Save', 'outline', { outline: 1 }, ['/app#/settings']],
  ]);
  assert.deepEqual(coverageLines('blog', r.coverage).slice(1), [
    'never clicked    button "Export CSV" on /app and 2 more screens (page HTML and outline; no click recorded)',
    '                 button "Save" on /app#/settings (outline; no click recorded)',
  ]);
});

check('a form partly sent, on a document and on its route, as their outlines show it, is listed once with its screens', () => {
  const b = logOf('route-forms');
  const p = b.page(`${BLOG}/admin`);
  b.doc(p, `${BLOG}/admin`, '<title>Admin</title><form method="post" action="/admin/pin" aria-label="Pin"><input name="title"><input type="checkbox" name="pinned"><button>Pin</button></form>', { begin: true });
  const nodes = [{ d: 0, role: 'form', name: 'Pin', method: 'POST', action: '/admin/pin' }, { d: 1, role: 'textbox', name: 'Title', field: 'title' }, { d: 1, role: 'checkbox', name: 'Pinned', field: 'pinned' }, { d: 1, role: 'button', name: 'Pin', type: 'submit' }];
  b.event('navigate', { url: `${BLOG}/admin`, page: p, how: 'load' });
  b.event('outline', { url: `${BLOG}/admin`, page: p, reason: 'load', detail: { format: 'outline/1', nodes } });
  b.event('navigate', { url: `${BLOG}/admin#/stats`, page: p, how: 'same-document' });
  b.event('outline', { url: `${BLOG}/admin#/stats`, page: p, reason: 'route', detail: { format: 'outline/1', nodes } });
  b.call(p, 'POST', `${BLOG}/admin/pin`, { body: 'title=x' });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.partly.map((x) => [x.name, x.path, x.fields, x.on.map((o) => o.path)]), [['Pin', '/admin/pin', ['pinned'], ['/admin', '/admin#/stats']]]);
  assert.deepEqual(coverageLines('blog', r.coverage).filter((l) => l.startsWith('partly') || l.startsWith(' '.repeat(17))), ['partly           form "Pin" on /admin and 1 more screen: field "pinned" never sent']);
});

check('a button or a clickable anchor that deletes is flagged destructive, and one that logs out is skipped, never suggested', () => {
  const b = logOf('destructive-controls');
  const p = b.page(`${BLOG}/admin/posts`);
  b.doc(p, `${BLOG}/admin/posts`, `<title>Posts</title><button type="button">Delete</button> <button type="button">Remove post 3</button> <a href="#" onclick="logout()">Log out</a>
    <button type="button" data-bs-toggle="modal" data-bs-target="#destroy-all">Clear</button> <a href="javascript:signOut()" aria-label="Sign off"></a> <button type="button">Edit</button>`, { begin: true });
  b.event('navigate', { url: `${BLOG}/admin/posts`, page: p, how: 'load' });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: 'button', name: 'Edit' });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.neverClicked.map((c) => [c.name, c.destructive]), [['Clear', true], ['Delete', true], ['Remove post 3', true]]);
  assert.equal(r.coverage.skipped.logout, 2);
  assert.ok(coverageLines('blog', r.coverage).includes('                 button "Delete" on /admin/posts (page HTML; no click recorded)  ⚠ destructive'), coverageLines('blog', r.coverage).join('\n'));
});

check('a control clicked on a document\'s own screen is clicked on its routes too, whose outlines show the same document', () => {
  const b = logOf('document-click');
  const p = b.page(`${BLOG}/app`);
  b.doc(p, `${BLOG}/app`, '<title>App</title><header><button type="button">Export CSV</button></header>', { begin: true });
  const nodes = [{ d: 0, role: 'button', name: 'Export CSV', type: 'button' }];
  b.event('navigate', { url: `${BLOG}/app`, page: p, how: 'load' });
  b.event('outline', { url: `${BLOG}/app`, page: p, reason: 'load', detail: { format: 'outline/1', nodes } });
  b.event('click', { url: `${BLOG}/app`, page: p, role: 'button', name: 'Export CSV' });
  b.event('navigate', { url: `${BLOG}/app#/orders`, page: p, how: 'same-document' });
  b.event('outline', { url: `${BLOG}/app#/orders`, page: p, reason: 'route', detail: { format: 'outline/1', nodes } });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.neverClicked, []);
  assert.deepEqual(r.screens.map((s) => [s.path, s.controls.map((c) => [c.name, c.clicks, c.clicksHere])]), [['/app', [['Export CSV', 1, 1]]], ['/app#/orders', [['Export CSV', 0, 0]]]]);
});

check('a click is matched by role and name: a clickable anchor and a button of one name are two controls, an anchor whose role is button is pressed', () => {
  const b = logOf('roles');
  const p = b.page(`${BLOG}/admin/posts`);
  b.doc(p, `${BLOG}/admin/posts`, `<title>Posts</title><a href="#">Delete</a> <button type="button">Delete</button> <a href="#" role="button">Archive</a>
    <a href="#">Bulk edit</a> <span onclick="more()">More</span> <a onclick="menu()">Menu</a>`, { begin: true });
  b.event('navigate', { url: `${BLOG}/admin/posts`, page: p, how: 'load' });
  // The outline names a clickable anchor and an element a script answers alike: an implicit button.
  b.event('outline', { url: `${BLOG}/admin/posts`, page: p, reason: 'load', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'button', name: 'Bulk edit', implicit: true }, { d: 0, role: 'button', name: 'More', implicit: true }, { d: 0, role: 'button', name: 'Export', implicit: true }] } });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: 'link', name: 'Delete' });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: 'button', name: 'Archive' });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: 'link', name: 'Bulk edit' });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: 'generic', name: 'More' });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: '', name: 'Menu' });
  b.event('click', { url: `${BLOG}/admin/posts`, page: p, role: 'generic', name: 'Export' });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens[0].controls.map((c) => [c.role, c.name, c.from, c.clicks]), [
    ['button', 'Archive', { html: 1 }, 1],
    ['link', 'Bulk edit', { html: 1, outline: 1 }, 1],
    ['link', 'Delete', { html: 1 }, 1],
    ['button', 'Delete', { html: 1 }, 0],
    ['button', 'Export', { outline: 1 }, 1],
    ['button', 'Menu', { html: 1 }, 1],
    ['button', 'More', { html: 1, outline: 1 }, 1],
  ]);
  assert.deepEqual(r.coverage.neverClicked.map((c) => [c.role, c.name]), [['button', 'Delete']]);
  // A route's outline shows a clickable anchor as an implicit button: one control with the page's, as its HTML names it.
  b.log.entries[0].response.content.text += '<a href="#">Select all</a>';
  b.event('navigate', { url: `${BLOG}/admin/posts#/drafts`, page: p, how: 'same-document' });
  b.event('outline', { url: `${BLOG}/admin/posts#/drafts`, page: p, reason: 'route', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'button', name: 'Bulk edit', implicit: true }, { d: 0, role: 'button', name: 'Select all', implicit: true }] } });
  const routed = report([captureOf(b.log)]);
  assert.deepEqual(routed.coverage.neverClicked.map((c) => [c.role, c.name, c.via, c.on.map((o) => o.path)]), [['button', 'Delete', 'button', ['/admin/posts']], ['link', 'Select all', 'anchor', ['/admin/posts', '/admin/posts#/drafts']]]);
});

check('a single-page app\'s routes are templated as paths are, by siblings whose titles or forms agree, not by their values\' shapes alone', () => {
  const b = logOf('route-slugs');
  const p = b.page(`${BLOG}/app`);
  const slugs = ['spring-news-2026', 'autumn-update-x1', 'summer-plans-v2', 'winter-recap-9'];
  b.doc(p, `${BLOG}/app`, `<title>App</title>${slugs.map((slug) => `<a href="#/posts/${slug}">${slug}</a>`).join(' ')} <a href="#/posts/later-notes-7">Later</a> <a href="#/posts/new">New</a>`, { begin: true });
  b.event('navigate', { url: `${BLOG}/app`, page: p, how: 'load', title: 'App' });
  const comment = [{ d: 0, role: 'form', name: 'Comment', method: 'POST', action: '/api/comments' }, { d: 1, role: 'textbox', name: 'Comment', field: 'body' }];
  for (const slug of slugs) {
    b.event('navigate', { url: `${BLOG}/app#/posts/${slug}`, page: p, how: 'same-document', title: `${slug} – Blog` });
    b.event('outline', { url: `${BLOG}/app#/posts/${slug}`, page: p, reason: 'route', detail: { format: 'outline/1', nodes: comment } });
    b.call(p, 'GET', `${BLOG}/api/comments?post=${slug}`);
  }
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits]), [['/app', 1], ['/app#/posts/{slug}', 4]]);
  // The endpoints a route called name it as the screens do.
  assert.deepEqual(r.inventory.endpoints.find((e) => e.path === '/api/comments').screens, [{ screen: `${BLOG}/app#/posts/{slug}`, calls: 4 }]);
  assert.deepEqual(r.screens[1].endpoints.map((e) => [e.path, e.calls]), [['/api/comments', 4]]);
  // A link to another post is to the template; one to a reserved word is not.
  assert.deepEqual(r.coverage.neverVisited.map((v) => v.path), ['/app#/posts/new']);
  // Two siblings are no evidence: their routes stay as they are.
  const two = logOf('two-slugs');
  const q = two.page(`${BLOG}/app`);
  two.doc(q, `${BLOG}/app`, '<title>App</title>', { begin: true });
  for (const slug of slugs.slice(0, 2)) two.event('navigate', { url: `${BLOG}/app#/posts/${slug}`, page: q, how: 'same-document', title: `${slug} – Blog` });
  assert.deepEqual(report([captureOf(two.log)]).screens.map((s) => s.path), ['/app', '/app#/posts/autumn-update-x1', '/app#/posts/spring-news-2026']);
});

check('a token a page wrote as a link\'s text is masked whatever its length, a word of a name among others', () => {
  const b = logOf('tokens');
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${'eyJzdWIiOiIxMjM0NTY3ODkwIn0'.repeat(8)}.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U`;
  b.doc(b.page(`${BLOG}/invite`), `${BLOG}/invite`, `<title>Invite</title><a href="/join">${jwt}</a><button>Copy ${jwt}</button>`, { begin: true });
  const json = canonicalJson(report([captureOf(b.log)]).screens);
  assert.ok(!json.includes('eyJzdWIi'), json);
  assert.ok(json.includes('"Copy [masked:token]"'), json);
});

check('a link\'s scheme is counted as skipped whatever its name, constructor: and __proto__-like ones too', () => {
  const b = logOf('schemes');
  b.doc(b.page(`${BLOG}/odd`), `${BLOG}/odd`, '<title>Odd</title><a href="constructor:x">A</a> <a href="tostring:y">B</a> <a href="mailto:a@example.com">C</a>', { begin: true });
  const r = report([captureOf(b.log)]);
  assert.deepEqual(r.coverage.skipped.schemes, { constructor: 1, mailto: 1, tostring: 1 });
  assert.equal(coverageLines('blog', r.coverage).at(-1), 'skipped 1 constructor:, 1 mailto:, 1 tostring:');
});

check('a mailto: or a tel: link is kept by its scheme only: neither its address nor its text is in the screens or the digest', () => {
  const b = logOf('addresses');
  b.doc(b.page(`${BLOG}/contact`), `${BLOG}/contact`, '<title>Contact</title><a href="mailto:jane.doe@example.com">jane.doe@example.com</a> <a href="tel:+15551234567">+1 555 123 4567</a> <a href="mailto:x@example.com" aria-label="Write to Jane Doe"></a>', { begin: true });
  const capture = captureOf(b.log);
  const r = report([capture]);
  const json = [canonicalJson(r.screens), canonicalJson(capture.digests), screenLines(r.screens[0]).join('\n')].join('\n');
  for (const secret of ['jane.doe', '555', 'Jane Doe']) assert.ok(!json.includes(secret), `${secret} in ${json}`);
  assert.deepEqual(r.screens[0].links.map((l) => [l.scheme, l.count, l.texts]), [['mailto', 2, []], ['tel', 1, []]]);
});

check('a URL a page wrote in a name keeps its path and its query names, its values masked when they are tokens; a card number among words is masked', () => {
  const b = logOf('url-texts');
  const invite = 'Zx8kQ2mP9vL4rT7wY1bN3cF6';
  const code = 'Qw3rTy8uIo9pAs2dFg4hJk';
  b.doc(b.page(`${BLOG}/team`), `${BLOG}/team`, `<title>Team</title><a href="/join?token=${invite}">blog.example.com/join?token=${invite}</a>
    <a href="/reset">/r/${code}#access_token=${code}&amp;p=2</a> <a href="/x">ref=${code}</a>
    <button aria-label="Copy ?invite=${code}"></button> <button>Card 4111111111111111 on file</button>`, { begin: true });
  const capture = captureOf(b.log);
  const team = report([capture]).screens[0];
  const json = [canonicalJson(team), canonicalJson(capture.digests)].join('\n');
  for (const secret of [invite, code, '4111111111111111']) assert.ok(!json.includes(secret), `${secret} in ${json}`);
  assert.deepEqual(team.links.map((l) => l.texts.map((t) => t.text)).flat().sort(), [
    '/r/[masked:token]#access_token=[masked:token]&p=2',
    'blog.example.com/join?token=[masked:token]',
    'ref=[masked:token]',
  ]);
  assert.deepEqual(team.controls.map((c) => c.name), ['Card [masked:card] on file', 'Copy ?invite=[masked:token]']);
});

check('a one-time code or a token in a page\'s URL, a redirect\'s, a link\'s or a form\'s never reaches the digest, the cache or the output, the state that carries them from seq to seq included', () => {
  const CODE = '482913';
  const TOKEN = 'Kq7RzT2mWx9PbN4vLc8Y';
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const b = logOf('magic');
  // A DevTools HAR, without frames or request ids, its page titled with its URL: a magic link's redirect, followed by the URL its Location names.
  const p1 = b.page(`${BLOG}/sign-in?otp=${CODE}&token=${TOKEN}`);
  b.doc(p1, `${BLOG}/sign-in?otp=${CODE}&token=${TOKEN}`, null, { status: 302, frame: null, tab: null, begin: true }).response.headers = [{ name: 'Location', value: `/magic/${TOKEN}?code=${CODE}&id_token=${JWT}` }];
  b.doc(p1, `${BLOG}/magic/${TOKEN}?code=${CODE}&id_token=${JWT}`, `<title>Welcome</title><a href="/verify/${CODE}?otp=${CODE}">Verify</a> <form method="post" action="/magic/${TOKEN}/confirm?otp=${CODE}"><input name="name"></form> <div data-next="/reset/${TOKEN}?token=${TOKEN}"></div>`, { frame: null, tab: null });
  b.doc(p1, `${BLOG}/magic/frame`, '<title>Frame</title>', { frame: null, tab: null });
  for (const e of b.log.entries) for (const key of ['_tabId', '_frameId', '_requestId']) delete e[key];
  // Release 1.0.0's: the document of the URL a page is titled with, filed under no page.
  const p2 = b.page(`${BLOG}/verify/${CODE}?otp=${CODE}&token=${TOKEN}`);
  const old = b.doc(null, `${BLOG}/verify/${CODE}?otp=${CODE}&token=${TOKEN}`, '<title>Verify</title>', { tab: 9, frame: 'MAIN' });
  delete old.pageref;
  delete old._requestId;
  // And with page activity: a navigation, a submit, an outline's link and form.
  const p3 = b.page(`${BLOG}/account`);
  b.doc(p3, `${BLOG}/account?token=${TOKEN}`, '<title>Account</title>', { begin: true });
  b.event('navigate', { url: `${BLOG}/account?token=${TOKEN}#/codes/${TOKEN}?otp=${CODE}`, page: p3, how: 'load' });
  b.event('outline', { url: `${BLOG}/account?token=${TOKEN}`, page: p3, reason: 'load', detail: { format: 'outline/1', nodes: [{ d: 0, role: 'link', name: 'Again', href: `/magic/${TOKEN}?code=${CODE}` }, { d: 0, role: 'form', method: 'POST', action: `/codes/${TOKEN}?otp=${CODE}` }] } });
  b.event('submit', { url: `${BLOG}/account?token=${TOKEN}`, page: p3, method: 'POST', action: `/codes/${TOKEN}?otp=${CODE}` });
  const whole = captureOf(b.log);
  const cut = captureOf(b.log, { cut: b.log.entries.length });
  const r = report([cut]);
  assert.deepEqual(r.screens.map((s) => [s.path, s.visits, s.title]), [['/account', 1, 'Account'], ['/account#/codes/{token}', 1, null], ['/magic/{token}', 1, 'Welcome'], ['/verify/{verifyId}', 1, 'Verify']]);
  assert.equal(canonicalJson(r.screens), canonicalJson(report([whole]).screens), 'the hop to come carried from seq to seq');
  const out = [canonicalJson(r.screens), canonicalJson(r.coverage), canonicalJson(r.inventory), ...screensLines('blog', r.inventory.captures, r.screens, r.coverage), ...coverageLines('blog', r.coverage), ...r.screens.flatMap((s) => screenLines(s))].join('\n');
  for (const [where, text] of [['the digests', canonicalJson([...whole.digests, ...cut.digests])], ['the cache', [...whole.cached, ...cut.cached].join('\n')], ['the output', out]]) {
    for (const secret of [CODE, TOKEN, JWT, JWT.split('.')[2]]) assert.ok(!text.includes(secret), `${secret} in ${where}: ${text.slice(Math.max(0, text.indexOf(secret) - 120), text.indexOf(secret) + 40)}`);
  }
});

check('the same report, byte for byte, whatever order the captures come in', () => {
  const a = captureOf(walk);
  const b = captureOf(adminWalk({ id: '20261027-090000-network', events: false }));
  const one = report([a, b]);
  const two = report([b, a]);
  assert.equal(canonicalJson(one.screens), canonicalJson(two.screens));
  assert.equal(canonicalJson(one.coverage), canonicalJson(two.coverage));
});

check('what a page wrote is masked and printed escaped: a token as a link\'s text, a title that reverses a line, an option', () => {
  const b = logOf('hostile');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  b.doc(b.page(`${BLOG}/x`), `${BLOG}/x`, `<title>‮evil \u001b[31mred</title><a href="/y">${jwt}</a><button>"quoted" \\ name</button><form action="/f"><select name="card"><option>4111 1111 1111 1111</select></form>`, { begin: true });
  const r = report([captureOf(b.log)]);
  const text = [...screensLines('h', [], r.screens, r.coverage), ...screenLines(r.screens[0]), ...coverageLines('h', r.coverage)].join('\n');
  assert.ok(!text.includes('‮') && !text.includes('\u001b'), text);
  assert.ok(text.includes('"\\u202eevil \\u001b[31mred"'), text);
  assert.ok(text.includes('"\\"quoted\\" \\\\ name"'), text);
  const json = canonicalJson(r.screens);
  assert.ok(!json.includes(jwt) && json.includes('[masked:token]'), 'a token is masked');
  assert.ok(!json.includes('4111 1111 1111 1111') && json.includes('[masked:card]'), 'a card number is masked');
});

check('screen names a screen by its template, a concrete path or a URL, a hash route, and the query that routes it', () => {
  const at = (path, routing = null) => ({ method: 'GET', origin: BLOG, path, routing });
  const list = [at('/index.php', 'page=edit'), at('/index.php', 'page=list'), at('/index.php'), at('/admin#/orders/{orderId}'), at('/admin'), at('/posts/{postId}'), at('/posts/new')];
  const named = (text) => findScreens(list, text).map((s) => `${s.path}${s.routing ? `?${s.routing}` : ''}`);
  assert.deepEqual(named('/index.php?page=edit&id=3'), ['/index.php?page=edit']);
  assert.deepEqual(named('/index.php'), ['/index.php?page=edit', '/index.php?page=list', '/index.php']);
  assert.deepEqual(named('/index.php?id=3'), ['/index.php']);
  assert.deepEqual(named(`GET ${BLOG}/admin#/orders/42`), ['/admin#/orders/{orderId}']);
  assert.deepEqual(named('/admin#top'), ['/admin']);
  assert.deepEqual(named('/posts/new'), ['/posts/new'], 'a concrete path wins over a template');
  assert.deepEqual(named('/posts/7'), ['/posts/{postId}']);
  assert.deepEqual(named('POST /admin'), []);
  assert.deepEqual(named('GET https://other.example.com/admin'), []);
});

check('titles of a screen as a template: what they share, at a word\'s edge', () => {
  assert.equal(titleTemplate(['Spring update – Blog', 'Autumn news – Blog']), '{…} – Blog');
  assert.equal(titleTemplate(['Order 1001 – Shop', 'Order 1002 – Shop']), 'Order {…} – Shop');
  assert.equal(titleTemplate(['Posts']), 'Posts');
  assert.equal(titleTemplate(['a', 'b']), '{…}');
  assert.equal(titleTemplate([]), null);
});

// --- the recorded shop walks ------------------------------------------------------

const network = captureOf(fixture('acme-shop-network.har').log, { cut: 3 });
const light = captureOf(fixture('acme-shop-light.har').log, { cut: 3 });

check('the shop walks: the same screens read from the pages\' HTML alone and with navigate events', () => {
  const summary = (r) => r.screens.filter((s) => s.from.html).map((s) => [s.path, s.visits, s.title, s.forms.length, s.links.length, s.controls.map((c) => c.name)]);
  const fromHtml = report([network]);
  const withEvents = report([light]);
  assert.deepEqual(summary(withEvents), summary(fromHtml));
  assert.deepEqual(summary(fromHtml), [
    ['/shop', 3, 'Shop walk', 0, 2, ['Find customer', 'Missing order', 'Place order', 'Save customer']],
    ['/shop/orders/{orderId}', 1, 'Order 1001 – Shop', 0, 1, []],
    ['/shop/sign-in', 1, 'Sign in – Shop', 1, 0, []],
  ]);
  // Every link, form and button of the shop was used, but the Network-only walk recorded no clicks.
  assert.equal(fromHtml.coverage.clicksRecorded, 0);
  const both = report([network, light]);
  assert.deepEqual([both.coverage.neverVisited, both.coverage.neverSubmitted, both.coverage.partly, both.coverage.neverClicked], [[], [], [], []]);
  const shop = both.screens.find((s) => s.path === '/shop');
  assert.deepEqual(shop.endpoints.slice(0, 2).map((e) => [e.method, e.path, e.calls]), [['GET', '/shop/api/orders/{orderId}', 12], ['POST', '/graphql', 6]]);
  assert.deepEqual(shop.channels.map((c) => [c.kind, c.path, c.opened]), [['eventsource', '/sse', 6], ['websocket', '/ws', 6]]);
  assert.deepEqual(shop.resources.map((r) => [r.type, r.path]), [['script', '/shop/shop.js'], ['stylesheet', '/shop/shop.css']]);
});

// --- screens read from DOM snapshots ------------------------------------------------
const APP = 'https://app.example.com';
const SNAP_HEAD = '<!DOCTYPE html><meta charset="utf-8"><meta name="nc-snapshot" content="1">';
const ROUTE_SNAPSHOT = `${SNAP_HEAD}<html><head><title>Orders</title><link rel="stylesheet" href="../w/https/app.example.com/app.css"></head><body><main><h1>Orders</h1>
<form method="post" data-nc-action="${APP}/api/orders" aria-label="New order"><input name="note"><select name="size"><option>s</option></select><button>Place</button></form>
<a data-nc-href="${APP}/app#/settings">Settings</a> <button type="button">Refresh</button>
<img src="../w/https/cdn.example.com/hero.png%3Fv=2"><img loading="lazy" src="../w/https/app.example.com/lazy.png" data-nc-srcset="../w/https/app.example.com/lazy-2x.png 2x"></main></body></html>`;
function appWalk({ id = '20261027-110000-app', read = true, existing = false } = {}) {
  const b = logOf(id);
  const p1 = b.page(`${APP}/app`);
  // The page's own HTML offers nothing: the app draws its views with script.
  b.doc(p1, `${APP}/app`, '<!doctype html><html><head><title>App</title></head><body><div id="root"></div></body></html>', { begin: true });
  b.event('navigate', { url: `${APP}/app`, page: p1, how: existing ? 'existing' : 'load', title: 'App' });
  b.event('navigate', { url: `${APP}/app#/orders`, page: p1, how: 'same-document', title: 'Orders' });
  b.event('snapshot', {
    url: `${APP}/app#/orders`,
    page: p1,
    reason: 'route',
    detail: {
      format: 'snapshot/1',
      doc: { mimeType: 'text/html', _blob: { digest: `sha256:${'a'.repeat(64)}`, bytes: ROUTE_SNAPSHOT.length }, ...(read ? { text: ROUTE_SNAPSHOT } : {}) },
      parts: [{ mimeType: 'text/css', _blob: { digest: `sha256:${'b'.repeat(64)}`, bytes: 60 }, ...(read ? { text: '.hero{background:url("../w/https/cdn.example.com/bg.webp")}' } : {}) }],
      resources: [{ url: `${APP}/app.css`, mimeType: 'text/css', _blob: { digest: `sha256:${'c'.repeat(64)}`, bytes: 10 } }],
    },
  });
  return b.log;
}

check('screens: a route a script drew is read from its snapshot, through data-nc-*, as page HTML would be: its form, links and buttons', () => {
  const r = report([captureOf(appWalk())]);
  const orders = r.screens.find((s) => s.path.includes('#/orders'));
  assert.ok(orders, JSON.stringify(r.screens.map((s) => s.path)));
  assert.deepEqual(orders.from, { html: 0, outlines: 0, snapshots: 1 });
  assert.deepEqual(orders.forms.map((f) => [f.method, f.action?.path ?? f.action, f.fields.map((x) => x.name)]), [['POST', '/api/orders', ['note', 'size']]]);
  assert.deepEqual(orders.headings.map((h) => h.text), ['Orders']);
  assert.ok(orders.controls.some((c) => c.name === 'Refresh'), JSON.stringify(orders.controls));
  const lines = screensLines('blog', r.inventory.captures, r.screens, r.coverage);
  assert.match(lines[0], /2 screens \(1 from page HTML, 1 from snapshots\)/, lines[0]);
  assert.ok(screenLines(orders).includes('read from 1 snapshot, 1 navigation'), screenLines(orders).join('\n'));
  const app = r.screens.find((s) => s.path === '/app');
  assert.deepEqual(app.forms, [], 'the page\'s own HTML offered no form');
});

check("screens: what a snapshot names that it stored no body for is the screen's references, a lazy image's said, a srcset's candidate and a stored sheet not", () => {
  const r = report([captureOf(appWalk())]);
  const orders = r.screens.find((s) => s.path.includes('#/orders'));
  assert.deepEqual(orders.references, [
    { url: `${APP}/lazy.png`, snapshots: 1, lazy: true },
    { url: 'https://cdn.example.com/bg.webp', snapshots: 1 },
    { url: 'https://cdn.example.com/hero.png?v=2', snapshots: 1 },
  ]);
  // A tab open before recording started: what it loaded then was not recorded.
  const before = report([captureOf(appWalk({ existing: true }))]).screens.find((s) => s.path.includes('#/orders'));
  assert.ok(before.references.every((ref) => ref.before === true), JSON.stringify(before.references));
});

check('screens: a snapshot whose document was not read, as one over --max-body, adds nothing, and the screen is from page activity', () => {
  const r = report([captureOf(appWalk({ read: false }))]);
  const orders = r.screens.find((s) => s.path.includes('#/orders'));
  assert.deepEqual([orders.from.snapshots, orders.forms.length, orders.references.length], [0, 0, 0]);
  assert.match(screensLines('blog', r.inventory.captures, r.screens, r.coverage)[0], /\(1 from page HTML, 1 from page activity\)/);
});

check('screens: the same screens from a snapshot across seqs, and its facts in the cached digest, with no document text kept', () => {
  const one = report([captureOf(appWalk(), { cut: 2 })]);
  const two = report([captureOf(appWalk())]);
  assert.equal(canonicalJson(one.screens), canonicalJson(two.screens));
  const cached = captureOf(appWalk()).cached.join('\n');
  assert.ok(!cached.includes('nc-snapshot') && !cached.includes('<form'), 'no document in the cache');
});

// --- coverage --resources ----------------------------------------------------------
/** A static file fetched by the app's page, with `content` and `extra` as recorded. */
function fetchedFile(log, url, { type = 'Image', status = 200, content = {}, headers = [] } = {}) {
  const last = log.entries.at(-1);
  log.entries.push({
    ...last,
    startedDateTime: new Date(Date.parse(last.startedDateTime) + 5).toISOString(),
    _resourceType: type,
    _requestId: `F${log.entries.length}`,
    request: { ...last.request, url },
    response: { ...last.response, status, headers, content: { size: 0, mimeType: type === 'Stylesheet' ? 'text/css' : 'image/png', ...content } },
  });
}
const resourcesOf = (logs) => {
  const captures = logs.map((log) => captureOf(log));
  const r = report(captures);
  return buildResourceCoverage({ screens: r.screens, captures, inventory: r.inventory });
};

check('coverage --resources: what a snapshot named that no capture stored, by screen, with why: a lazy image, a body unavailable, a redirect that led nowhere recorded', () => {
  const other = appWalk({ id: '20261027-120000-app' });
  fetchedFile(other, 'https://cdn.example.com/hero.png?v=2', { content: { _bodyUnavailable: true } });
  fetchedFile(other, 'https://cdn.example.com/bg.webp', { status: 302, headers: [{ name: 'Location', value: '/bg-2.webp' }] });
  fetchedFile(other, `${APP}/app.css`, { type: 'Stylesheet', content: { text: '.a{}' }, headers: [{ name: 'SourceMap', value: '/app.css.map' }] });
  const report = resourcesOf([appWalk(), other]);
  const orders = report.resources.find((s) => s.path.includes('#/orders'));
  // The stylesheet is loaded on the route, after it: its source map is the route's.
  assert.deepEqual(orders.resources, [
    { url: 'https://cdn.example.com/hero.png?v=2', reason: 'body-unavailable', snapshots: 2 },
    { url: `${APP}/lazy.png`, reason: 'lazy', snapshots: 2 },
    { url: 'https://cdn.example.com/bg.webp', reason: 'redirect-without-target', snapshots: 2 },
    { url: `${APP}/app.css.map`, reason: 'source-map', of: `${APP}/app.css` },
  ]);
  const lines = resourcesLines('blog', report);
  assert.match(lines[0], /^blog · resources never stored, of 2 screens in 2 captures · 1 screen snapshotted$/, lines[0]);
  assert.ok(lines.some((l) => /^ {2}https:\/\/cdn\.example\.com\/bg\.webp\s+a redirect without a target$/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /a source map never fetched of https:\/\/app\.example\.com\/app\.css$/.test(l)), lines.join('\n'));
  assert.equal(lines.at(-1), '4 resources: body unavailable 1 · a lazy image that never loaded 1 · a redirect without a target 1 · a source map never fetched 1');
});

check('coverage --resources: a resource another capture stored is not listed; one of a tab open before Start was loaded before it; URLs are masked', () => {
  const other = appWalk({ id: '20261027-120000-app' });
  fetchedFile(other, 'https://cdn.example.com/hero.png?v=2', { content: { _blob: { digest: `sha256:${'d'.repeat(64)}`, bytes: 10 } } });
  fetchedFile(other, 'https://cdn.example.com/bg.webp', { content: { text: 'iVBO', encoding: 'base64', size: 3 } });
  const before = appWalk({ existing: true });
  before.entries[0].pageref = 'page_1';
  const report = resourcesOf([before, other]);
  const orders = report.resources.find((s) => s.path.includes('#/orders'));
  assert.deepEqual(orders.resources.map((r) => [r.url, r.reason]), [[`${APP}/lazy.png`, 'lazy']], 'the lazy image of the other capture, never loaded');
  // Every snapshot that named it of a tab open before Start: loaded before it.
  const only = resourcesOf([appWalk({ existing: true })]).resources.find((s) => s.path.includes('#/orders'));
  assert.ok(only.resources.every((r) => r.reason === 'before-start'), JSON.stringify(only.resources));
  // A signed URL's signature is masked as it is printed.
  const signed = appWalk();
  signed._events[2].detail.doc.text = signed._events[2].detail.doc.text.replace('hero.png%3Fv=2', 'hero.png%3Fv=2&signature=7f3a9c2e1b4d5f6a7b8c9d0e1f2a3b4c');
  const masked = resourcesOf([signed]).resources.find((s) => s.path.includes('#/orders'));
  assert.ok(masked.resources.some((r) => r.url === 'https://cdn.example.com/hero.png?v=2&signature=[masked:token]'), JSON.stringify(masked.resources));
});

check("screens: a signed URL a snapshot named is masked in the screen's references and in the cached digest, a redirect's target too, and still found stored", () => {
  const SIGNATURE = '7f3a9c2e1b4d5f6a7b8c9d0e1f2a3b4c';
  const signed = (log) => {
    log._events[2].detail.doc.text = log._events[2].detail.doc.text.replace('hero.png%3Fv=2', `hero.png%3Fv=2&signature=${SIGNATURE}`);
    return log;
  };
  const one = captureOf(signed(appWalk()));
  const orders = report([one]).screens.find((s) => s.path.includes('#/orders'));
  assert.ok(orders.references.some((r) => r.url === 'https://cdn.example.com/hero.png?v=2&signature=[masked:token]'), JSON.stringify(orders.references));
  assert.ok(!JSON.stringify(orders).includes(SIGNATURE), 'no signature in the screen');
  assert.ok(!one.cached.join('\n').includes(SIGNATURE), 'no signature in the cached digest');
  // Another capture redirected bg.webp to a signed URL it stored, and stored the signed hero itself.
  const other = signed(appWalk({ id: '20261027-120000-app' }));
  fetchedFile(other, 'https://cdn.example.com/bg.webp', { status: 302, headers: [{ name: 'Location', value: `/bg-2.webp?X-Amz-Signature=${SIGNATURE}` }] });
  fetchedFile(other, `https://cdn.example.com/bg-2.webp?X-Amz-Signature=${SIGNATURE}`, { content: { text: 'iVBO', encoding: 'base64', size: 3 } });
  fetchedFile(other, `https://cdn.example.com/hero.png?v=2&signature=${SIGNATURE}`, { content: { _blob: { digest: `sha256:${'d'.repeat(64)}`, bytes: 10 } } });
  const twice = captureOf(other);
  assert.ok(!twice.cached.join('\n').includes(`/bg-2.webp?X-Amz-Signature=${SIGNATURE}`), "no signed redirect target in the cached digest");
  const both = [captureOf(signed(appWalk())), twice];
  const r = report(both);
  const listed = buildResourceCoverage({ screens: r.screens, captures: both, inventory: r.inventory }).resources.find((s) => s.path.includes('#/orders'));
  assert.deepEqual(listed.resources.map((x) => [x.url, x.reason]), [[`${APP}/lazy.png`, 'lazy']], JSON.stringify(listed.resources));
});

check('coverage --resources: a project of 400 screens of 330 resources each is printed, its URLs padded to the longest up to 72', () => {
  const screens = Array.from({ length: 400 }, (_, i) => ({ method: 'GET', origin: APP, path: `/s${i}`, routing: null, resources: Array.from({ length: 330 }, (_, k) => ({ url: `https://cdn.example.com/${i}/${k}.png`, reason: 'never-requested', snapshots: 1 })) }));
  const lines = resourcesLines('blog', { screens: 400, snapshotted: 400, captures: 1, missing: 132_000, byReason: { 'never-requested': 132_000 }, resources: screens });
  assert.equal(lines.length, 1 + 400 * 331 + 1);
  assert.equal(lines[2], `  ${'https://cdn.example.com/0/0.png'.padEnd('https://cdn.example.com/399/329.png'.length)}  never requested`);
});

check('coverage --resources: without a snapshot, not known; with every one stored, said so', () => {
  const none = resourcesOf([adminWalk()]);
  assert.deepEqual(resourcesLines('blog', none).slice(1), ['not known: no capture recorded a DOM snapshot of a screen (Full site records them)']);
  const all = appWalk();
  all._events[2].detail.doc.text = `${SNAP_HEAD}<html><body><h1>Orders</h1></body></html>`;
  all._events[2].detail.parts = [];
  assert.deepEqual(resourcesLines('blog', resourcesOf([all])).slice(1), ['every resource the snapshots named was stored, and every source map named was fetched']);
});

console.log('screens');
console.log(results.join('\n'));
