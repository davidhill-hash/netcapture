// How `netcapture events` prints a capture's page activity (cli/lib/events.mjs):
// one line per event, each kind as it says itself, strings a page wrote
// printed so they cannot pass for anything else, and the filters.
//
//   node cli/tests/events-lines.test.mjs

import assert from 'node:assert/strict';

import { clock, describe, eventLine, eventRef, filterRows, listOf, printable, quote, token } from '../lib/events.mjs';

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

check('a kind of a later version prints what such events usually carry', () => {
  assert.equal(describe({ kind: 'input', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring' }), 'textbox "Title"  [field=post[title]]  = "Spring"');
  assert.equal(describe({ kind: 'acme.audit', url: 'https://blog.example.com/' }), '"https://blog.example.com/"');
  assert.equal(eventLine({ n: 0, t: T, kind: 'acme.audit' }), '    e0  10:15:21.402           acme.audit');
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

check('an event is named e<n>, or by its n', () => {
  assert.equal(eventRef('e12'), 12);
  assert.equal(eventRef('12'), 12);
  assert.equal(eventRef('e'), null);
  assert.equal(eventRef('r12'), null);
  assert.equal(eventRef(undefined), null);
});

console.log('events lines');
console.log(results.join('\n'));
