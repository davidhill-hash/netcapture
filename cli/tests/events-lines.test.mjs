// How `netcapture events` prints a capture's page activity (cli/lib/events.mjs):
// one line per event, each kind as it says itself, strings a page wrote
// printed so they cannot pass for anything else, and the filters.
//
//   node cli/tests/events-lines.test.mjs

import assert from 'node:assert/strict';

import { clock, describe, eventLine, eventRef, filterRows, listOf, printable, quote } from '../lib/events.mjs';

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
    '   e31  10:15:21.402  tab 3    navigate  https://blog.example.com/admin/posts/42  "Spring update – Blog admin"  (load, cause formSubmissionPost)',
  );
});

check('navigate says how, and the type when it is more than a new document', () => {
  assert.equal(describe({ kind: 'navigate', how: 'same-document', type: 'historyApi', url: 'https://app.example.test/orders/42' }), 'https://app.example.test/orders/42  (same-document, historyApi)');
  assert.equal(describe({ kind: 'navigate', how: 'load', type: 'reload', url: 'https://blog.example.com/' }), 'https://blog.example.com/  (load, reload)');
  assert.equal(describe({ kind: 'navigate', how: 'existing', url: 'https://blog.example.com/', title: 'Blog' }), 'https://blog.example.com/  "Blog"  (existing)');
});

check('tab, dialog, session, gap and mark say what happened', () => {
  assert.equal(describe({ kind: 'tab', what: 'opened', opener: 3, url: 'https://pay.example.test/', recorded: true }), 'opened from tab 3  https://pay.example.test/  (recorded)');
  assert.equal(describe({ kind: 'tab', what: 'opened', opener: 3 }), 'opened from tab 3  (not recorded)');
  assert.equal(describe({ kind: 'tab', what: 'closed', url: 'https://pay.example.test/' }), 'closed  https://pay.example.test/');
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

check('a kind of a later version prints what such events usually carry', () => {
  assert.equal(describe({ kind: 'input', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring' }), 'textbox "Title"  [field=post[title]]  = "Spring"');
  assert.equal(describe({ kind: 'acme.audit', url: 'https://blog.example.com/' }), 'https://blog.example.com/');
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
