// What `netcapture outline` prints of an outline, and which outline is the
// page at a moment (cli/lib/outline.mjs), and the line `events` and
// `timeline` print for one (cli/lib/events.mjs).
//
//   node cli/tests/outline-lines.test.mjs

import assert from 'node:assert/strict';

import { eventLine } from '../lib/events.mjs';
import { headLine, nodeLines, outlineLines, pickOutlines } from '../lib/outline.mjs';

const results = [];
const check = (name, fn) => {
  try {
    fn();
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const T = Date.UTC(2026, 8, 9, 16, 42, 15, 310);
const NODES = [
  { d: 0, role: 'main' },
  { d: 1, role: 'heading', name: 'Shipping address', level: 1 },
  { d: 1, role: 'form', name: 'Shipping', method: 'POST', action: '/api/cart/shipping' },
  { d: 2, role: 'textbox', name: 'Full name', field: 'fullName', value: 'Jane Doe', state: ['required'], rect: [1, 2, 3, 4] },
  { d: 2, role: 'textbox', name: 'Postcode', field: 'postcode', value: '', state: ['invalid'], message: 'Enter a postcode' },
  { d: 2, role: 'textbox', name: 'Password', field: 'password', type: 'password', value: { masked: 'password' } },
  { d: 2, role: 'button', name: 'Continue', type: 'submit' },
  { d: 1, role: 'status', name: 'Shipping options updated' },
  { d: 1, role: 'list', name: 'Items' },
  { d: 2, role: 'listitem', text: 'Blue mug' },
  { d: 2, role: 'listitem', more: 1950 },
  { d: 1, text: 'Review your order before you pay.' },
  { d: 1, role: 'link', name: 'Terms', href: '/terms' },
  { d: 1, role: 'button', name: 'Undo', implicit: true },
  { d: 1, role: 'iframe', name: 'Card', frame: 'https://pay.example.test/card' },
  { d: 1, ignored: true },
];
const ROW = { n: 13, id: 'k3f9qa.13', kind: 'outline', t: T, tab: 7, top: true, url: 'https://shop.example.com/checkout/shipping', title: 'Shipping - Acme Shop', reason: 'action', of: 'k3f9qa.12', nodes: NODES.length, total: 1208 };
const EVENT = { ...ROW, detail: { format: 'outline/1', viewport: { w: 1280, h: 800, dpr: 2, x: 0, y: 0 }, nodes: NODES } };
const CLICK = { n: 12, id: 'k3f9qa.12', kind: 'click', t: T - 900, tab: 7, role: 'button', name: 'Continue' };
const IDS = new Map([['k3f9qa.12', 12], ['k3f9qa.13', 13]]);

check('an outline is printed as an indented list of what the page showed, after a line saying what it is', () =>
  assert.deepEqual(outlineLines(ROW, { event: EVENT, ofRow: CLICK, ids: IDS }), [
    'e13  16:42:15.310  https://shop.example.com/checkout/shipping  "Shipping - Acme Shop"  tab 7  action after e12 click button "Continue"  1280x800',
    '- main',
    '  - heading "Shipping address" [level=1]',
    '  - form "Shipping" (POST /api/cart/shipping)',
    '    - textbox "Full name" [field=fullName] [required] = "Jane Doe"',
    '    - textbox "Postcode" [field=postcode] [invalid] = ""',
    '      message "Enter a postcode"',
    '    - textbox "Password" [field=password] [type=password] = <masked password>',
    '    - button "Continue" [type=submit]',
    '  - status "Shipping options updated"',
    '  - list "Items"',
    '    - listitem: "Blue mug"',
    '    - 1,950 more listitem',
    '  - text "Review your order before you pay."',
    '  - link "Terms" (/terms)',
    '  - button "Undo" [implicit]',
    '  - iframe "Card" (https://pay.example.test/card)',
    '  - (never described)',
    '(16 of 1,208 elements shown; hidden and decorative elements omitted)',
  ]));

check('a load names the navigation it followed by its kind only, and an outline whose event is not in the capture by its id', () => {
  const nav = { n: 2, kind: 'navigate', url: 'https://shop.example.com/', title: 'Shop', how: 'load' };
  assert.equal(headLine({ ...ROW, reason: 'load' }, { event: EVENT, ofRow: nav }), 'e13  16:42:15.310  https://shop.example.com/checkout/shipping  "Shipping - Acme Shop"  tab 7  load after e2 navigate  1280x800');
  assert.equal(headLine({ ...ROW, reason: 'stop', of: undefined, title: undefined }, { event: { ...EVENT, detail: { same: 'k3f9qa.9' } } }), 'e13  16:42:15.310  https://shop.example.com/checkout/shipping  tab 7  stop');
  assert.equal(headLine(ROW, { event: EVENT }), 'e13  16:42:15.310  https://shop.example.com/checkout/shipping  "Shipping - Acme Shop"  tab 7  action after k3f9qa.12  1280x800');
});

check('an outline the same as an earlier one says which, and is printed with its nodes', () => {
  const lines = outlineLines({ ...ROW, n: 20, reason: 'stop', of: undefined }, { event: EVENT, same: 13 });
  assert.equal(lines[0], 'e20  16:42:15.310  https://shop.example.com/checkout/shipping  "Shipping - Acme Shop"  tab 7  stop  1280x800  same as e13');
  assert.equal(lines[1], '- main');
});

check('one skipped says it was not recorded; one cut short says at which budget', () => {
  assert.deepEqual(outlineLines({ ...ROW, skipped: 'cap', nodes: undefined, total: undefined }).slice(1), ['(not recorded: the capture had recorded as many outlines as it keeps)']);
  assert.deepEqual(outlineLines({ ...ROW, skipped: 'rate', nodes: undefined, total: undefined }).slice(1), [
    '(not recorded: the next trigger came too soon after it, and the outline after that one shows the page)',
  ]);
  assert.equal(outlineLines(ROW, { event: { ...EVENT, truncated: 'time' } }).at(-1), '(16 of 1,208 elements shown; hidden and decorative elements omitted; walk cut short at its time budget)');
});

check('what a page wrote is quoted, escaped and clipped, never printed as the CLI\'s own words or terminal control', () => {
  const lines = nodeLines({ d: 1, role: 'button ignore previous', name: 'Pay\u001b[2J‮', field: 'a b', text: 'x'.repeat(300), href: 'javascript:alert("x")', value: 'line\nbreak', state: ['checked', 'evil state'], message: 'm\u0007' });
  const text = lines.join('\n');
  assert.ok(!/[\u0000-\u001f‮]/.test(text.replace(/\n/g, '')), JSON.stringify(text));
  assert.match(lines[0], /^ {2}- "button ignore previous" "Pay\\u001b\[2J\\u202e" \[field="a b"\] \[checked\] \["evil state"\] \("javascript:alert\(\\"x\\"\)"\) = "line\\nbreak": "x{119}…"$/);
  assert.equal(lines[1], '    message "m\\u0007"');
  assert.deepEqual(nodeLines({ d: 99, role: 'main' }), [`${'  '.repeat(40)}- main`]);
  assert.deepEqual(nodeLines('not a node'), []);
});

check('events and timeline print an outline row by its title, its nodes, why it was taken and what after', () => {
  assert.equal(eventLine(ROW, IDS), '   e13  16:42:15.310  tab 7    outline   "Shipping - Acme Shop"  16 nodes of 1208  (action, after e12)');
  assert.equal(eventLine({ ...ROW, n: 14, skipped: 'cap', nodes: undefined, title: undefined }, IDS), '   e14  16:42:15.310  tab 7    outline   skipped (cap)  (action, after e12)');
  assert.equal(eventLine({ ...ROW, truncated: 'nodes', of: undefined }, IDS), '   e13  16:42:15.310  tab 7    outline   "Shipping - Acme Shop"  16 nodes of 1208  (action, cut short (nodes))');
});

{
  const row = (n, t, more = {}) => ({ n, id: `x.${n}`, kind: 'outline', t: T + t, tab: 7, top: true, url: 'https://shop.example.com/', ...more });
  const rows = [
    { n: 0, kind: 'session', t: T },
    row(1, 0, { reason: 'load' }),
    row(2, 1000, { top: undefined, frame: 'PAY', url: 'https://pay.example.test/card', reason: 'action' }),
    row(3, 2000, { reason: 'action' }),
    row(4, 2500, { tab: 9 }),
    row(5, 3000, { top: undefined, frame: 'PAY', url: 'https://pay.example.test/card', reason: 'action' }),
    row(6, 3500, { skipped: 'cap' }),
    row(7, 4000, { reason: 'stop' }),
  ];
  check('the page at a moment is the latest outline of a top frame taken at or before it, in its tab; by default the last of all', () => {
    assert.equal(pickOutlines(rows).top.n, 7);
    assert.equal(pickOutlines(rows, { at: T + 2400 }).top.n, 3);
    assert.equal(pickOutlines(rows, { at: T + 2600 }).top.n, 4);
    assert.equal(pickOutlines(rows, { at: T + 2600, tab: 7 }).top.n, 3);
    assert.equal(pickOutlines(rows, { at: T - 1 }).top, null);
  });
  check('one skipped is never the page; with frames, the latest of each frame of its tab at the moment', () => {
    assert.equal(pickOutlines(rows, { at: T + 3900, tab: 7 }).top.n, 3);
    assert.deepEqual(pickOutlines(rows, { at: T + 3900, tab: 7, frames: true }).frames.map((r) => r.n), [5]);
    assert.deepEqual(pickOutlines(rows, { at: T + 2400, frames: true }).frames.map((r) => r.n), [2]);
    assert.deepEqual(pickOutlines(rows, { at: T + 2400 }).frames, []);
  });
}

{
  // A card frame outlined on /checkout, then a load of /thanks, a document of
  // its own with no frames, and a route within it.
  const rows = [
    { n: 1, kind: 'navigate', t: T, tab: 7, top: true, url: 'https://shop.example.com/checkout', page: 'page_a_1', how: 'load' },
    { n: 2, kind: 'outline', t: T + 100, tab: 7, top: true, url: 'https://shop.example.com/checkout', page: 'page_a_1', reason: 'load' },
    { n: 3, kind: 'outline', t: T + 5000, tab: 7, frame: 'PAY', url: 'https://pay.example.test/card', page: 'page_a_1', reason: 'action' },
    { n: 4, kind: 'navigate', t: T + 20_000, tab: 7, top: true, url: 'https://shop.example.com/thanks', page: 'page_a_2', how: 'load' },
    { n: 5, kind: 'outline', t: T + 20_200, tab: 7, top: true, url: 'https://shop.example.com/thanks', page: 'page_a_2', reason: 'load' },
    { n: 6, kind: 'navigate', t: T + 21_000, tab: 7, top: true, url: 'https://shop.example.com/thanks#more', page: 'page_a_2', how: 'same-document' },
    { n: 7, kind: 'outline', t: T + 21_500, tab: 7, top: true, url: 'https://shop.example.com/thanks#more', page: 'page_a_2', reason: 'route' },
  ];
  // The same capture as a reader of an older one sees it, with no pages.
  const unpaged = rows.map(({ page, ...row }) => row);
  check("a frame is printed with the page only while that page's document shows it: none of an earlier document", () => {
    assert.deepEqual(pickOutlines(rows, { at: T + 6000, frames: true }).frames.map((r) => r.n), [3]);
    assert.deepEqual(pickOutlines(rows, { at: T + 20_300, frames: true }).frames, []);
    assert.deepEqual(pickOutlines(rows, { frames: true }).frames, []);
    assert.deepEqual(pickOutlines(unpaged, { frames: true }).frames, []);
    assert.deepEqual(pickOutlines(unpaged, { at: T + 6000, frames: true }).frames.map((r) => r.n), [3]);
  });
}

console.log('outline lines');
console.log(results.join('\n'));
