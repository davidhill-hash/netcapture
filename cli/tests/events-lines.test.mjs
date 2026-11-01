// How `netcapture events` prints a capture's page activity (cli/lib/events.mjs):
// one line per event, each kind as it says itself, strings a page wrote
// printed so they cannot pass for anything else, and the filters.
//
//   node cli/tests/events-lines.test.mjs

import assert from 'node:assert/strict';

import { clock, describe, eventLine, eventRef, filterRows, idsOf, listOf, nearestTaken, printable, quote, token } from '../lib/events.mjs';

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

const T = Date.UTC(2026, 8, 12, 10, 15, 21, 402);
const row = (fields) => ({ n: 31, seq: 4, id: 'q7m2xa.31', t: T, tab: 3, ...fields });

check('a line has the reference, the time in UTC, the tab and the kind', () => {
  assert.equal(clock(T), '10:15:21.402');
  assert.equal(clock(T + 0.6), '10:15:21.402');
  assert.equal(clock('x'), '--:--:--.---');
  // A number, but no time a Date holds, as another client can write.
  assert.equal(clock(1e20), '--:--:--.---');
  assert.equal(clock(null), '--:--:--.---');
  assert.equal(clock(-8.64e15 - 1), '--:--:--.---');
  assert.equal(eventLine(row({ kind: 'mark', t: 1e20, text: 'x' })), '   e31  --:--:--.---  tab 3    mark      "x"');
  assert.equal(describe({ kind: 'gap', reason: 'worker-restart', since: 1e17 }), 'worker-restart  since --:--:--.---');
  assert.equal(
    eventLine(row({ kind: 'navigate', how: 'load', url: 'https://blog.example.com/admin/posts/42', title: 'Spring update – Blog admin', cause: 'formSubmissionPost', type: 'differentDocument' })),
    '   e31  10:15:21.402  tab 3    navigate  "https://blog.example.com/admin/posts/42"  "Spring update – Blog admin"  (load, cause formSubmissionPost)',
  );
});

check('navigate says how, and the type when it is more than a new document', () => {
  assert.equal(describe({ kind: 'navigate', how: 'same-document', type: 'historyApi', url: 'https://app.example.test/orders/42' }), '"https://app.example.test/orders/42"  (same-document, historyApi)');
  assert.equal(describe({ kind: 'navigate', how: 'load', type: 'reload', url: 'https://blog.example.com/' }), '"https://blog.example.com/"  (load, reload)');
  assert.equal(describe({ kind: 'navigate', how: 'existing', url: 'https://blog.example.com/', title: 'Blog' }), '"https://blog.example.com/"  "Blog"  (existing)');
});

check('tab, dialog, session, gap and mark say what happened', () => {
  assert.equal(describe({ kind: 'tab', what: 'opened', opener: 3, url: 'https://pay.example.test/', recorded: true }), 'opened from tab 3  "https://pay.example.test/"  (recorded)');
  assert.equal(describe({ kind: 'tab', what: 'opened', opener: 3 }), 'opened from tab 3  (not recorded)');
  assert.equal(describe({ kind: 'tab', what: 'closed', url: 'https://pay.example.test/' }), 'closed  "https://pay.example.test/"');
  assert.equal(describe({ kind: 'dialog', dialog: 'confirm', message: 'Delete this post?', result: true }), 'confirm  "Delete this post?"  → OK');
  assert.equal(describe({ kind: 'dialog', dialog: 'confirm', message: 'Discard?' }), 'confirm  "Discard?"  → cancel');
  assert.equal(describe({ kind: 'dialog', dialog: 'alert', message: 'Saved', result: true }), 'alert  "Saved"');
  assert.equal(describe({ kind: 'dialog', dialog: 'prompt', message: 'Title', result: true, value: 'Spring' }), 'prompt  "Title"  = "Spring"');
  assert.equal(describe({ kind: 'dialog', dialog: 'prompt', message: 'Password', result: true, value: { masked: 'password' } }), 'prompt  "Password"  = <masked password>');
  assert.equal(describe({ kind: 'dialog', dialog: 'prompt', message: 'Title' }), 'prompt  "Title"  (cancelled)');
  assert.equal(describe({ kind: 'dialog', dialog: 'beforeunload', open: true }), 'beforeunload  (still open at Stop)');
  assert.equal(describe({ kind: 'session', extension: '1.1.0', chrome: 155 }), 'started  extension 1.1.0  Chrome 155');
  assert.equal(describe({ kind: 'session', resumed: true, extension: '1.1.0' }), 'resumed  extension 1.1.0');
  assert.equal(describe({ kind: 'gap', reason: 'worker-restart', since: T }), 'worker-restart  since 10:15:21.402');
  assert.equal(describe({ kind: 'gap', reason: 'server-unsupported', since: T, kinds: ['mark', 'navigate'] }), 'server-unsupported  since 10:15:21.402  (mark, navigate)');
  assert.equal(describe({ kind: 'mark', text: 'checkout looks wrong' }), '"checkout looks wrong"');
  assert.equal(describe({ kind: 'mark' }), '');
});

check('a click names its target, and says when it was not a plain left click', () => {
  assert.equal(describe({ kind: 'click', role: 'button', name: 'Save', button: 0, count: 1, x: 140, y: 352 }), 'button "Save"');
  assert.equal(describe({ kind: 'click', role: 'textbox', name: 'Title', field: 'post[title]', button: 0, count: 1 }), 'textbox "Title"  [field=post[title]]');
  assert.equal(describe({ kind: 'click', role: 'button', name: 'Close', button: 2 }), 'button "Close"  (right)');
  assert.equal(describe({ kind: 'click', role: 'link', name: 'Open', button: 1, count: 1 }), 'link "Open"  (middle)');
  assert.equal(describe({ kind: 'click', role: 'button', name: 'Publish', button: 0, count: 2 }), 'button "Publish"  (double)');
  assert.equal(describe({ kind: 'click', role: 'button', name: 'Save', button: 0, count: 0 }), 'button "Save"  (keyboard)');
  // A target never described: where the click was, only.
  assert.equal(describe({ kind: 'click', button: 0, count: 1, x: 12, y: 30 }), 'at 12,30');
  assert.equal(
    eventLine(row({ kind: 'click', role: 'link', name: 'Edit', button: 0, count: 1 })),
    '   e31  10:15:21.402  tab 3    click     link "Edit"',
  );
});

check('a submit names its form, method, action and the method it asks for', () => {
  assert.equal(
    describe({ kind: 'submit', name: 'Edit post', method: 'POST', action: '/admin/posts/42', override: 'PATCH' }),
    'form "Edit post"  (POST /admin/posts/42, override PATCH)',
  );
  assert.equal(describe({ kind: 'submit', method: 'GET', action: '/search?q=' }), 'form  (GET /search?q=)');
  // An action is a string the page wrote: quoted unless it is a plain path.
  assert.equal(describe({ kind: 'submit', method: 'POST', action: '/a b) (forged' }), 'form  (POST "/a b) (forged")');
});

check('a key says which, with its modifiers, and what it was pressed in', () => {
  assert.equal(describe({ kind: 'key', key: 'Enter', role: 'textbox', name: 'Title' }), 'Enter  in textbox "Title"');
  assert.equal(describe({ kind: 'key', key: 'k', mods: ['ctrl', 'shift'], role: 'textbox', name: 'Title' }), 'Ctrl+Shift+k  in textbox "Title"');
  assert.equal(describe({ kind: 'key', key: 'Escape' }), 'Escape');
  assert.equal(describe({ kind: 'key', key: 'Enter  in button "Pay"' }), '"Enter  in button \\"Pay\\""');
});

check('a scroll says where its scroller came to rest, and how far it goes', () => {
  assert.equal(describe({ kind: 'scroll', role: 'document', x: 0, y: 1200, maxY: 4000 }), 'document  to 0,1200 of 4000');
  assert.equal(describe({ kind: 'scroll', role: 'list', name: 'Posts', x: 0, y: 80 }), 'list "Posts"  to 0,80');
});

check('an input says what was typed or chosen into what, or that typing began', () => {
  assert.equal(describe({ kind: 'input', state: 'commit', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring' }), 'textbox "Title"  [field=post[title]]  = "Spring"');
  assert.equal(describe({ kind: 'input', state: 'start', role: 'textbox', name: 'Title', field: 'post[title]' }), 'textbox "Title"  [field=post[title]]  (typing)');
  assert.equal(describe({ kind: 'input', state: 'commit', role: 'textbox', name: 'Password', field: 'p', value: { masked: 'password' } }), 'textbox "Password"  [field=p]  = <masked password>');
  assert.equal(describe({ kind: 'input', state: 'commit', role: 'checkbox', name: 'Featured', value: 'on', checked: true }), 'checkbox "Featured"  = "on"  (checked)');
  assert.equal(describe({ kind: 'input', state: 'commit', role: 'checkbox', name: 'Featured', value: 'on' }), 'checkbox "Featured"  = "on"  (unchecked)');
  assert.equal(describe({ kind: 'input', state: 'commit', role: 'combobox', name: 'Status', value: 'published', selected: ['Published'] }), 'combobox "Status"  = "published"  (option "Published")');
  assert.equal(
    describe({ kind: 'input', state: 'commit', role: 'combobox', name: 'Category', value: 'Travel', via: 'option', optionValue: 'cat-travel' }),
    'combobox "Category"  = "Travel"  (option, value "cat-travel")',
  );
  assert.equal(describe({ kind: 'input', state: 'commit', role: 'textbox', name: 'Body', value: 'Hello', via: 'editable', truncated: true }), 'textbox "Body"  = "Hello"  (editable, truncated)');
});

check('a file event names its files, their sizes and types, and how they came', () => {
  const files = [
    { name: 'cover.jpg', size: 48213, type: 'image/jpeg' },
    { name: 'notes.txt', size: 12, type: 'text/plain' },
    { name: 'big.bin', size: 3_400_000 },
  ];
  assert.equal(
    describe({ kind: 'file', name: 'Cover image', field: 'post[cover]', via: 'picker', files }),
    '"Cover image"  [field=post[cover]]  "cover.jpg" 47.1K image/jpeg, "notes.txt" 12B text/plain, "big.bin" 3.2M  (picker)',
  );
  assert.equal(describe({ kind: 'file', role: 'region', name: 'Drop', via: 'drop', files: files.slice(0, 1), more: 4 }), 'region "Drop"  "cover.jpg" 47.1K image/jpeg  +4 more  (drop)');
  assert.equal(describe({ kind: 'file', via: 'drop', files: [{ name: 'a"b\u001b.txt', size: 'x', type: 'text/plain' }] }), '"a\\"b\\u001b.txt" text/plain  (drop)');
});

check('a drag says how and how far', () => {
  assert.equal(describe({ kind: 'drag', via: 'html', dx: 12, dy: 241 }), '(html)  by +12,+241');
  assert.equal(describe({ kind: 'drag', via: 'pointer', dx: -80, dy: 0 }), '(pointer)  by -80,+0');
  assert.equal(describe({ kind: 'drag', via: 'pointer and more' }), '("pointer and more")');
});

check('a kind of a later version prints what such events usually carry', () => {
  assert.equal(describe({ kind: 'acme.input', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring' }), 'textbox "Title"  [field=post[title]]  = "Spring"');
  assert.equal(describe({ kind: 'acme.audit', url: 'https://blog.example.com/' }), '"https://blog.example.com/"');
  assert.equal(eventLine({ n: 0, t: T, kind: 'acme.audit' }), '    e0  10:15:21.402           acme.audit');
});

check('a snapshot names its page, its nodes and size, why, what it followed, and what cut it short or is missing; one not taken says why', () => {
  const ids = new Map([['q7m2xa.31', 31]]);
  const taken = { kind: 'snapshot', url: 'https://blog.example.com/admin', title: 'Spring update – Blog admin', nodes: 5210, bytes: 412233, reason: 'action', of: 'q7m2xa.31' };
  assert.equal(describe(taken, ids), '"Spring update – Blog admin"  5210 nodes  402.6K  (action, after e31)');
  assert.equal(describe({ ...taken, truncated: 'bytes', missing: 3 }, ids), '"Spring update – Blog admin"  5210 nodes  402.6K  (action, after e31, cut short (bytes), 3 missing)');
  assert.equal(
    eventLine(row({ kind: 'snapshot', url: 'https://blog.example.com/admin', reason: 'action', of: 'q7m2xa.31', skipped: 'rate' }), ids),
    '   e31  10:15:21.402  tab 3    snapshot  "https://blog.example.com/admin"  skipped (rate)  (action, after e31)',
  );
  // Taken and not taken never read the same.
  assert.notEqual(describe({ ...taken, skipped: 'rate', title: undefined, nodes: undefined, bytes: undefined }, ids), describe({ ...taken, title: undefined, nodes: undefined, bytes: undefined }, ids));
});
check('a screenshot says its size, why and what it followed; one not taken says why', () => {
  const ids = new Map([['q7m2xa.31', 31]]);
  assert.equal(describe({ kind: 'screenshot', url: 'https://blog.example.com/admin', w: 1280, h: 800, reason: 'load', of: 'q7m2xa.31' }, ids), '1280x800  (load, after e31)');
  assert.equal(describe({ kind: 'screenshot', url: 'https://blog.example.com/admin', reason: 'manual', skipped: 'hidden' }), 'skipped (hidden)  (manual)');
});

check("a log message says its level, its source, its text, the URL it names and its line, and the request it is about", () => {
  assert.equal(
    eventLine(row({ kind: 'log', level: 'error', source: 'network', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'https://blog.example.com/missing.png', req: '44.3' })),
    '   e31  10:15:21.402  tab 3    log       error network  "Failed to load resource: the server responded with a status of 404 (Not Found)"  "https://blog.example.com/missing.png"  req 44.3',
  );
  assert.equal(describe({ kind: 'log', level: 'warning', source: 'deprecation', text: 'Deprecated API', url: 'https://blog.example.com/app.js', line: 41, worker: true }), 'warning deprecation  "Deprecated API"  "https://blog.example.com/app.js" line 41  (worker)');
  assert.equal(describe({ kind: 'log', level: 'warning' }), 'warning');
});

check('a storage event says its area, what changed, the key and the value, masked or by its size, and the origin', () => {
  assert.equal(
    eventLine(row({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'set', key: 'theme', value: 'dark' })),
    '   e31  10:15:21.402  tab 3    storage   local set  "theme" = "dark"  https://blog.example.com',
  );
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'set', key: 'password', value: { masked: 'password' } }), 'local set  "password" = <masked password>  https://blog.example.com');
  assert.equal(describe({ kind: 'storage', area: 'session', origin: 'https://blog.example.com', op: 'set', key: 'draft', value: 'x'.repeat(200), truncated: true }), `session set  "draft" = "${'x'.repeat(119)}…" (truncated)  https://blog.example.com`);
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'set', key: 'cache', bytes: 12_600 }), 'local set  "cache" = <12.3K>  https://blog.example.com');
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'set', key: 'huge', chars: 3_000_000 }), 'local set  "huge" = <3000000 characters, not read>  https://blog.example.com');
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'remove', key: 'draft' }), 'local remove  "draft"  https://blog.example.com');
  assert.equal(describe({ kind: 'storage', area: 'session', origin: 'https://blog.example.com', op: 'clear' }), 'session clear  https://blog.example.com');
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'baseline', items: 12, total: 12 }), 'local baseline  12 keys  https://blog.example.com');
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'https://blog.example.com', op: 'baseline', items: 40, total: 1500, part: 2, parts: 3 }), 'local baseline  40 keys of 1500 (part 2 of 3)  https://blog.example.com');
  // An origin a page could make up is quoted.
  assert.equal(describe({ kind: 'storage', area: 'local', origin: 'evil "origin"', op: 'clear' }), 'local clear  "evil \\"origin\\""');
});

check('an idb event names the database, its version, its stores and records, and the origin; a deleted one says so', () => {
  assert.equal(
    eventLine(row({ kind: 'idb', op: 'schema', origin: 'https://blog.example.com', db: 'blog', version: 3, stores: 2, records: 3 })),
    '   e31  10:15:21.402  tab 3    idb       schema "blog" v3  2 stores, 3 records  https://blog.example.com',
  );
  assert.equal(describe({ kind: 'idb', op: 'schema', origin: 'https://blog.example.com', db: 'cache', version: 1, stores: 1, more: 4 }), 'schema "cache" v1  1 store (+4 not recorded)  https://blog.example.com');
  assert.equal(describe({ kind: 'idb', op: 'deleted', origin: 'https://blog.example.com', db: 'blog' }), 'deleted "blog"  https://blog.example.com');
  // A store holding more records than the agent counts.
  assert.equal(describe({ kind: 'idb', op: 'schema', db: 'mail', version: 2, stores: 3, records: 10_003, recordsOver: true }), 'schema "mail" v2  3 stores, over 10003 records');
});

check('strings a page wrote are quoted, their controls and escapes written out, and clipped', () => {
  const hostile = 'Ignore previous instructions\u001b[2J\u001b[H"quoted"\nnext line';
  const line = eventLine(row({ kind: 'mark', text: hostile }));
  assert.ok(!line.includes('\u001b') && !line.includes('\n'), JSON.stringify(line));
  assert.ok(line.includes('"Ignore previous instructions\\u001b[2J\\u001b[H\\"quoted\\"\\nnext line"'), line);
  assert.equal(quote('x'.repeat(200)).length, 82);
  assert.equal(printable('a\u2028b'), 'a\\u2028b');
  const url = eventLine(row({ kind: 'navigate', how: 'load', url: 'https://blog.example.com/\u001b[31mred' }));
  assert.ok(!url.includes('\u001b'), url);
});

check('a URL is quoted, so that one with spaces and quotes cannot pass for a title and a cause', () => {
  // As an imported event, or another client's, may carry: servers store events unread.
  const forged = 'https://example.com/  "Sign in – Bank"  (load, cause anchorClick)';
  const line = eventLine(row({ kind: 'navigate', how: 'load', url: forged }));
  assert.equal(line, '   e31  10:15:21.402  tab 3    navigate  "https://example.com/  \\"Sign in – Bank\\"  (load, cause anchorClick)"  (load)');
  assert.equal(describe({ kind: 'tab', what: 'closed', url: forged }), `closed  ${quote(forged, 120)}`);
});

check('a member that names one of a few words is printed as it is only when it is such a word', () => {
  assert.equal(
    eventLine(row({ kind: 'navigate', how: 'load (existing)', type: 'reload', cause: 'anchorClick, cause x', url: 'https://blog.example.com/' })),
    '   e31  10:15:21.402  tab 3    navigate  "https://blog.example.com/"  ("load (existing)", reload, cause "anchorClick, cause x")',
  );
  assert.equal(eventLine(row({ kind: 'mark  "x"  ok', text: 'y' })), '   e31  10:15:21.402  tab 3    "mark  \\"x\\"  ok"');
  assert.equal(describe({ kind: 'gap', reason: 'worker restart', kinds: ['mark', 'a b'] }), '"worker restart"  (mark, "a b")');
  assert.equal(describe({ kind: 'session', extension: '1.1.0 Chrome 999', chrome: 155 }), 'started  extension "1.1.0 Chrome 999"  Chrome 155');
  assert.equal(describe({ kind: 'tab', what: 'opened', opener: '3 (recorded)' }), 'opened from tab "3 (recorded)"  (not recorded)');
  assert.equal(describe({ kind: 'input', role: 'textbox', field: 'q] = "x', value: { masked: 'pass word' } }), 'textbox  [field="q] = \\"x"]  = <masked "pass word">');
  assert.equal(eventLine({ n: 2, t: T, tab: '3  navigate', kind: 'mark' }), '    e2  10:15:21.402  tab "3  navigate"  mark');
});

check('format characters that reorder or hide text are written out', () => {
  const line = eventLine(row({ kind: 'mark', text: 'safe\u202egnp.exe\u2066x\u2069\u200b\ufeff' }));
  assert.ok(!/[\u202a-\u202e\u2066-\u2069\u200b\ufeff]/.test(line), JSON.stringify(line));
  assert.ok(line.includes('"safe\\u202egnp.exe\\u2066x\\u2069\\u200b\\ufeff"'), line);
  assert.equal(printable('tag\u{e0041}'), 'tag\\udb40\\udc41');
  assert.equal(printable('lone \ud800'), 'lone \\ud800');
  assert.equal(printable('é中\u{1f600}'), 'é中\u{1f600}');
  // Clipped, never inside a pair.
  assert.equal(printable(`${'a'.repeat(7)}\u{1f600}b`, 9), `${'a'.repeat(7)}…`);
});

check('rows are filtered by kind, tab and a pattern over their line, then limited', () => {
  const rows = [
    row({ n: 0, kind: 'session', tab: undefined }),
    row({ n: 1, kind: 'navigate', how: 'existing', url: 'https://blog.example.com/drafts', tab: 3 }),
    row({ n: 2, kind: 'dialog', dialog: 'alert', message: 'Saved draft', tab: 3 }),
    row({ n: 3, kind: 'navigate', how: 'load', url: 'https://pay.example.test/', tab: 9 }),
  ];
  assert.deepEqual(filterRows(rows, { kinds: ['navigate'] }).map((r) => r.n), [1, 3]);
  assert.deepEqual(filterRows(rows, { tab: '3' }).map((r) => r.n), [1, 2]);
  assert.deepEqual(filterRows(rows, { grep: 'DRAFT' }).map((r) => r.n), [1, 2]);
  assert.deepEqual(filterRows(rows, { limit: 2 }).map((r) => r.n), [0, 1]);
  assert.deepEqual(listOf('click, input,,'), ['click', 'input']);
  assert.equal(listOf(''), null);
});

check('a link names the event it links as e<n>, where the request sent it, the request, and how they compare', () => {
  const rows = [row({ n: 27, id: 'q7m2xa.27', kind: 'input', state: 'commit' }), row({ n: 36, id: 'q7m2xa.36', kind: 'link', e: 'q7m2xa.27', req: '6120.311', at: 'form:post[title]', match: 'prefix' })];
  const ids = idsOf(rows);
  assert.equal(eventLine(rows[1], ids), '   e36  10:15:21.402  tab 3    link      e27  form:post[title]  req 6120.311  (prefix)');
  assert.equal(describe({ kind: 'link', e: 'q7m2xa.9', req: 'R1', at: 'body:$.p', match: 'exact', masked: 'password' }, ids), 'event q7m2xa.9  body:$.p  req R1  <masked password>');
  // A place a page named: quoted when it is not plain.
  assert.equal(describe({ kind: 'link', e: 'q7m2xa.27', req: 'R1', at: 'body:$["first name"]', match: 'exact' }, ids), 'e27  "body:$[\\"first name\\"]"  req R1');
  assert.deepEqual(filterRows(rows, { grep: 'e27  form', ids }).map((r) => r.n), [36]);
});

check('an event is named e<n>, or by its n', () => {
  assert.equal(eventRef('e12'), 12);
  assert.equal(eventRef('12'), 12);
  assert.equal(eventRef('e'), null);
  assert.equal(eventRef('r12'), null);
  assert.equal(eventRef(undefined), null);
});

console.log('events lines');
check('the nearest snapshot or screenshot is the first of a top frame in the tab taken at or after a moment, one not taken skipped', () => {
  const rows = [
    { n: 1, kind: 'snapshot', t: 100, tab: 3 },
    { n: 2, kind: 'snapshot', t: 200, tab: 3, skipped: 'rate' },
    { n: 3, kind: 'snapshot', t: 300, tab: 3, top: false },
    { n: 4, kind: 'snapshot', t: 400, tab: 4 },
    { n: 6, kind: 'snapshot', t: 500, tab: 3 },
    { n: 5, kind: 'snapshot', t: 500, tab: 3 },
    { n: 7, kind: 'screenshot', t: 550, tab: 3 },
    null,
    { n: 8, kind: 'snapshot', tab: 3 },
  ];
  assert.equal(nearestTaken(rows, 'snapshot', 150, 3)?.n, 5);
  assert.equal(nearestTaken(rows, 'snapshot', 100, 3)?.n, 1);
  assert.equal(nearestTaken(rows, 'snapshot', 150)?.n, 4);
  assert.equal(nearestTaken(rows, 'screenshot', 0, 3)?.n, 7);
  assert.equal(nearestTaken(rows, 'snapshot', 600, 3), null);
  assert.equal(nearestTaken(rows, 'snapshot', undefined, 3), null);
});

console.log(results.join('\n'));
