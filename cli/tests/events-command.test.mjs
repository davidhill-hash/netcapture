// `netcapture events`, `event`, `list` and `status` against reference
// servers with the events feature and without it: a capture's page activity
// listed, filtered and read whole, its count in the listing, and a clear
// refusal from a server that does not store it.
//
//   node cli/tests/events-command.test.mjs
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
const PROJECT = 'blog';
const ID = '20261016-100000-walkthrough';

/** The CLI's exit code, stdout and stderr. */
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
const policy = { v: 1, preset: 'custom', actions: true, pages: 'all', maskCredentials: true, maskRules: 1 };
const EVENTS = [
  [
    { id: 'q7m2xa.1', kind: 'session', t: T, boot: 'q7m2xa', extension: '1.1.0', chrome: 155, detail: { policy } },
    { id: 'q7m2xa.2', kind: 'navigate', t: T + 1_000, tab: 3, top: true, url: 'https://blog.example.com/admin/posts', how: 'existing', title: 'Posts – Blog admin' },
    { id: 'q7m2xa.3', kind: 'navigate', t: T + 5_250, tab: 3, top: true, url: 'https://blog.example.com/admin/posts/42', how: 'load', cause: 'anchorClick', req: '611.2', title: 'Spring update' },
  ],
  [
    { id: 'q7m2xa.4', kind: 'dialog', t: T + 7_000, tab: 3, dialog: 'prompt', message: 'Enter your password', result: true, value: { masked: 'password' } },
    { id: 'q7m2xa.5', kind: 'tab', t: T + 8_000, tab: 9, what: 'opened', opener: 3, recorded: true, url: 'https://pay.example.test/' },
    { id: 'q7m2xa.6', kind: 'mark', t: T + 9_000, tab: 9, text: 'total looks wrong\u001b[2J' },
  ],
];
const ALL = EVENTS.flat();

async function upload(base, captureId, { events = true } = {}) {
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
  await post({ op: 'start', label: 'walkthrough', startedAt: new Date(T).toISOString(), scope: 'all-tabs', bodies: 'text', redacted: false, policy });
  await post({
    op: 'chunk',
    seq: 1,
    pages: [],
    entries: [
      {
        startedDateTime: new Date(T + 5_250).toISOString(),
        time: 5,
        request: { method: 'GET', url: 'https://blog.example.com/admin/posts/42', headers: [] },
        response: { status: 200, headers: [], content: { size: 2, mimeType: 'text/html', text: 'hi' } },
        _requestId: '611.2',
      },
    ],
    ...(events ? { events: EVENTS[0] } : {}),
  });
  await post({ op: 'chunk', seq: 2, pages: [], entries: [], ...(events ? { events: EVENTS[1] } : {}) });
  await post({ op: 'finish', endedAt: new Date(T + 60_000).toISOString(), entries: 1, chunks: 2, ...(events ? { events: ALL.length } : {}) });
}

const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-events-command-' });
const bare = await startReferenceServer({ secret: SECRET, name: 'netcapture-events-command-bare-', env: { NETCAPTURE_FEATURES: 'policy' } });
try {
  await upload(server.base, ID);
  await upload(bare.base, ID, { events: false });

  const all = await cli(server.base, ['events', ID]);
  const navigations = await cli(server.base, ['events', ID, '--kind', 'navigate,mark']);
  const tab9 = await cli(server.base, ['events', ID, '--tab', '9']);
  const grep = await cli(server.base, ['events', ID, '--grep', 'spring']);
  const after = await cli(server.base, ['events', ID, '--after', '3', '--limit', '2']);
  const json = await cli(server.base, ['events', ID, '--kind', 'dialog', '--format', 'json']);
  const whole = await cli(server.base, ['event', ID, 'e0']);
  const byNumber = await cli(server.base, ['event', ID, '4']);
  const beyond = await cli(server.base, ['event', ID, 'e99']);
  const badRef = await cli(server.base, ['event', ID, 'r2']);
  const badAfter = await cli(server.base, ['events', ID, '--after', 'x']);
  const list = await cli(server.base, ['list']);
  const status = await cli(server.base, ['status']);
  const refused = await cli(bare.base, ['events', ID]);
  const refusedOne = await cli(bare.base, ['event', ID, 'e0']);
  const bareList = await cli(bare.base, ['list']);
  const bareStatus = await cli(bare.base, ['status']);
  const lines = (out) => out.stdout.trimEnd().split('\n');

  check('events lists every event, one line each, in order, after a count', () => {
    assert.equal(all.code, 0, all.stderr);
    const out = lines(all);
    assert.equal(out[0], `${ALL.length} of ${ALL.length} events`);
    assert.deepEqual(out.slice(1).map((l) => l.trim().split(/\s+/)[0]), ['e0', 'e1', 'e2', 'e3', 'e4', 'e5']);
    assert.equal(out[1], '    e0  10:00:00.000           session   started  extension 1.1.0  Chrome 155');
    assert.equal(out[3], '    e2  10:00:05.250  tab 3    navigate  "https://blog.example.com/admin/posts/42"  "Spring update"  (load, cause anchorClick)');
    assert.equal(out[4], '    e3  10:00:07.000  tab 3    dialog    prompt  "Enter your password"  = <masked password>');
  });
  check('what a page wrote is printed escaped, never as terminal control', () => {
    assert.ok(!all.stdout.includes('\u001b'), JSON.stringify(all.stdout));
    assert.ok(all.stdout.includes('"total looks wrong\\u001b[2J"'));
  });
  check('--kind, --tab and --grep filter, and the count line names the kinds', () => {
    assert.equal(lines(navigations)[0], `3 of ${ALL.length} events (navigate, mark)`);
    assert.deepEqual(lines(tab9).slice(1).map((l) => l.trim().split(/\s+/)[0]), ['e4', 'e5']);
    assert.deepEqual(lines(grep).slice(1).map((l) => l.trim().split(/\s+/)[0]), ['e2']);
  });
  check('--after asks the server for the later events only, and --limit takes the first of them', () =>
    assert.deepEqual(lines(after).slice(1).map((l) => l.trim().split(/\s+/)[0]), ['e4', 'e5']));
  check('--format json gives the rows as the server does, without their detail', () => {
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.capture, ID);
    assert.equal(parsed.count, ALL.length);
    assert.deepEqual(parsed.events.map((e) => [e.n, e.seq, e.kind]), [[3, 2, 'dialog']]);
    assert.equal('detail' in parsed.events[0], false);
  });
  check('event prints one event whole, its detail included, named e<n> or n', () => {
    assert.deepEqual(JSON.parse(whole.stdout), ALL[0]);
    assert.deepEqual(JSON.parse(byNumber.stdout), ALL[4]);
  });
  check('an event beyond the last, or a reference that is not one, is an error', () => {
    assert.equal(beyond.code, 1);
    assert.match(beyond.stderr, /^404/);
    assert.equal(badRef.code, 1);
    assert.match(badRef.stderr, /e12 or 12/);
    assert.equal(badAfter.code, 1);
  });
  check('list counts a capture\'s events, as its finish gave them', () => {
    const row = lines(list)[lines(list).findIndex((l) => l.startsWith(`${ID}  `)) + 1];
    assert.match(row, /\s1 requests\s+6 events\s/);
    const bareRow = lines(bareList)[lines(bareList).findIndex((l) => l.startsWith(`${ID}  `)) + 1];
    assert.ok(!bareRow.includes('events'), bareRow);
  });
  check('status says what the server offers, and whether it stores page activity', () => {
    assert.match(status.stdout, /^features  policy, events, blobs$/m);
    assert.match(status.stdout, /^views     .*\bevents, event\b/m);
    assert.match(bareStatus.stdout, /^features  policy \(page activity is not stored\)$/m);
  });
  check('a server without the events feature is refused, with the reason', () => {
    for (const out of [refused, refusedOne]) {
      assert.equal(out.code, 1);
      assert.equal(out.stderr.trim(), 'this server does not store page activity (no "events" feature)');
      assert.equal(out.stdout, '');
    }
  });
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await bare.stop();
}

console.log('events command');
console.log(results.join('\n'));
