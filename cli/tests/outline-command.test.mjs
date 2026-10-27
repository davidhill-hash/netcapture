// `netcapture outline` against reference servers with the events feature
// and without it: an outline named, the page at a moment (an event, a
// request, a time of day, by default the last), the frames inside it, an
// outline the same as an earlier one, JSON, and the refusals.
//
//   node cli/tests/outline-command.test.mjs
//
// Captures are uploaded straight through the protocol. The CLI runs with the
// server and the secret in an otherwise empty environment, so it reads no
// .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the CLI before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'test-secret';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const PROJECT = 'acme-shop';
const ID = '20261016-100000-checkout';
const NONE = '20261016-110000-network';

const cli = async (base, args) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, ...args, '--project', PROJECT], {
      env: { PATH: process.env.PATH, NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
};

const T = Date.UTC(2026, 9, 16, 10, 0, 0, 0);
const policy = { v: 1, preset: 'standard', actions: true, outlines: true, pages: ['shop.example.com'], maskCredentials: true, maskRules: 1, redactSecrets: false };
const VIEWPORT = { w: 1280, h: 800, dpr: 1, x: 0, y: 0 };
const outline = (id, t, more, nodes) => ({
  id,
  kind: 'outline',
  t: T + t,
  tab: 7,
  top: true,
  url: 'https://shop.example.com/cart',
  title: 'Cart – Acme Shop',
  reason: 'load',
  nodes: nodes.length,
  total: 220,
  ...more,
  detail: { format: 'outline/1', viewport: VIEWPORT, nodes },
});
const EVENTS = [
  { id: 'q7.1', kind: 'session', t: T, boot: 'q7', extension: '1.1.0', chrome: 155, detail: { policy } },
  { id: 'q7.2', kind: 'navigate', t: T + 100, tab: 7, top: true, url: 'https://shop.example.com/cart', how: 'load', title: 'Cart – Acme Shop' },
  outline('q7.3', 900, { of: 'q7.2' }, [{ d: 0, role: 'main' }, { d: 1, role: 'heading', name: 'Cart', level: 1 }, { d: 1, role: 'button', name: 'Checkout' }]),
  { id: 'q7.4', kind: 'click', t: T + 2000, tab: 7, top: true, url: 'https://shop.example.com/cart', role: 'button', name: 'Checkout', detail: { target: { role: 'button', name: 'Checkout' } } },
  outline('q7.5', 2600, { reason: 'action', of: 'q7.4' }, [{ d: 0, role: 'main' }, { d: 1, role: 'dialog', name: 'Sign in' }, { d: 2, role: 'textbox', name: 'Password', type: 'password', value: { masked: 'password' } }]),
  { ...outline('q7.6', 3000, { top: undefined, frame: 'PAY', url: 'https://pay.example.test/card', title: 'Card', reason: 'action' }, [{ d: 0, role: 'textbox', name: 'Card number', value: { masked: 'card' } }]) },
  { id: 'q7.7', kind: 'outline', t: T + 4000, tab: 7, top: true, url: 'https://shop.example.com/cart', title: 'Cart – Acme Shop', reason: 'stop', nodes: 3, total: 220, detail: { same: 'q7.5' } },
  { id: 'q7.8', kind: 'outline', t: T + 4500, tab: 7, top: true, url: 'https://shop.example.com/cart', reason: 'action', skipped: 'cap' },
];

async function upload(base, captureId, events) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
      body: JSON.stringify({ project: PROJECT, captureId, ...body }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${body.op}: ${text}`);
    return JSON.parse(text);
  };
  await post({ op: 'start', label: 'checkout', startedAt: new Date(T).toISOString(), scope: 'all-tabs', bodies: 'text', redacted: false, policy: events ? policy : { ...policy, preset: 'network', actions: false, outlines: false } });
  await post({
    op: 'chunk',
    seq: 1,
    pages: [],
    entries: [
      {
        startedDateTime: new Date(T + 2_100).toISOString(),
        time: 5,
        request: { method: 'POST', url: 'https://shop.example.com/api/checkout', headers: [] },
        response: { status: 200, headers: [], content: { size: 2, mimeType: 'application/json', text: '{}' } },
        _tabId: 7,
      },
    ],
    ...(events ? { events } : {}),
  });
  await post({ op: 'finish', endedAt: new Date(T + 60_000).toISOString(), entries: 1, chunks: 1, ...(events ? { events: events.length } : {}) });
}

const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-outline-command-' });
const bare = await startReferenceServer({ secret: SECRET, name: 'netcapture-outline-command-bare-', env: { NETCAPTURE_FEATURES: 'policy' } });
try {
  await upload(server.base, ID, EVENTS);
  await upload(server.base, NONE, null);
  await upload(bare.base, ID, null);

  const last = await cli(server.base, ['outline', ID]);
  const named = await cli(server.base, ['outline', ID, 'e4']);
  const load = await cli(server.base, ['outline', ID, '--at', 'e3']);
  const atRequest = await cli(server.base, ['outline', ID, '--at', 'r0']);
  const atClock = await cli(server.base, ['outline', ID, '--at', '10:00:03.500']);
  const withFrames = await cli(server.base, ['outline', ID, '--at', '10:00:03.500', '--frames', 'all']);
  const json = await cli(server.base, ['outline', ID, '--format', 'json']);
  const notOutline = await cli(server.base, ['outline', ID, 'e3']);
  const skipped = await cli(server.base, ['outline', ID, 'e7']);
  const early = await cli(server.base, ['outline', ID, '--at', '09:00']);
  const both = await cli(server.base, ['outline', ID, 'e4', '--at', 'e3']);
  const badAt = await cli(server.base, ['outline', ID, '--at', 'soon']);
  const badFrames = await cli(server.base, ['outline', ID, '--frames', 'some']);
  const none = await cli(server.base, ['outline', NONE]);
  const refused = await cli(bare.base, ['outline', ID]);
  const events = await cli(server.base, ['events', ID, '--kind', 'outline']);
  const lines = (out) => out.stdout.trimEnd().split('\n');

  check('without an outline or --at, the last outline of a top frame, one the same as an earlier printed as that one', () => {
    assert.equal(last.code, 0, last.stderr);
    assert.deepEqual(lines(last), [
      'e6  10:00:04.000  https://shop.example.com/cart  "Cart – Acme Shop"  tab 7  stop  1280x800  same as e4',
      '- main',
      '  - dialog "Sign in"',
      '    - textbox "Password" [type=password] = <masked password>',
      '(3 of 220 elements shown; hidden and decorative elements omitted)',
    ]);
  });
  check('an outline named, with the action it was taken after', () => {
    assert.equal(named.code, 0, named.stderr);
    assert.equal(lines(named)[0], 'e4  10:00:02.600  https://shop.example.com/cart  "Cart – Acme Shop"  tab 7  action after e3 click button "Checkout"  1280x800');
  });
  check('--at an event, a request or a time of day: the latest outline of its tab\'s top frame taken at or before it', () => {
    assert.match(lines(load)[0], /^e2  10:00:00\.900  .*  load after e1 navigate  1280x800$/);
    assert.match(lines(atRequest)[0], /^e2 /);
    assert.match(lines(atClock)[0], /^e4 /);
  });
  check('--frames all prints the frames inside the page as they were then, after it', () => {
    const out = lines(withFrames);
    assert.match(out[0], /^e4 /);
    const blank = out.indexOf('');
    assert.ok(blank > 0, withFrames.stdout);
    assert.equal(out[blank + 1], 'e5  10:00:03.000  https://pay.example.test/card  "Card"  tab 7  action  1280x800');
    assert.equal(out[blank + 2], '- textbox "Card number" = <masked card>');
  });
  check('--format json gives each outline as stored, one the same as another with its nodes and their n', () => {
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.capture, ID);
    assert.deepEqual(parsed.outlines.map((o) => [o.n, o.same, o.event.id, o.event.detail.nodes.length]), [[6, 4, 'q7.7', 3]]);
  });
  check('an event that is no outline, or one skipped, says so', () => {
    assert.equal(notOutline.code, 1);
    assert.match(notOutline.stderr, /^e3 is a click event; outlines are listed by events --kind outline/);
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.equal(lines(skipped)[1], '(not recorded: the capture had recorded as many outlines as it keeps)');
  });
  check('a moment before the first outline, an outline and --at together, and flags without a value they take, are errors', () => {
    for (const out of [early, both, badAt, badFrames]) assert.equal(out.code, 1, out.stdout);
    assert.match(early.stderr, /^no outline of a top frame at or before 09:00 in /);
    assert.match(badAt.stderr, /--at takes an event, a request or a time of day/);
    assert.match(badFrames.stderr, /--frames takes top or all/);
  });
  check('a capture that recorded no outlines says they were not recorded, with its policy', () => {
    assert.equal(none.code, 1);
    assert.match(none.stderr, /^outlines not recorded \(policy: Network only/);
  });
  check('a server without the events feature is refused, with the reason', () => {
    assert.equal(refused.code, 1);
    assert.equal(refused.stderr.trim(), 'this server does not store page activity (no "events" feature)');
  });
  check('events lists the outlines, by their title, nodes and what they followed', () => {
    assert.equal(events.code, 0, events.stderr);
    assert.deepEqual(lines(events).slice(1), [
      '    e2  10:00:00.900  tab 7    outline   "Cart – Acme Shop"  3 nodes of 220  (load, after e1)',
      '    e4  10:00:02.600  tab 7    outline   "Cart – Acme Shop"  3 nodes of 220  (action, after e3)',
      '    e5  10:00:03.000  tab 7    outline   "Card"  1 node of 220  (action)',
      '    e6  10:00:04.000  tab 7    outline   "Cart – Acme Shop"  3 nodes of 220  (stop)',
      '    e7  10:00:04.500  tab 7    outline   skipped (cap)  (action)',
    ]);
  });
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await bare.stop();
}

console.log('outline command');
console.log(results.join('\n'));
