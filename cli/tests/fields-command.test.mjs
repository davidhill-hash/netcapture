// `netcapture fields` against reference servers with the events feature and
// without it: the requests of a capture that carry values entered on the
// page, from its link events and its index rows, as text and as JSON, and
// `netcapture events` printing the links; a clear refusal from a server that
// does not store page activity.
//
//   node cli/tests/fields-command.test.mjs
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
const ID = '20261016-110000-new-post';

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

const T = Date.UTC(2026, 9, 16, 11, 0, 0, 0);
const policy = { v: 1, preset: 'custom', actions: true, pages: 'all', maskCredentials: true, maskRules: 1 };
const request = (req, t, method, url) => ({
  startedDateTime: new Date(t).toISOString(),
  time: 5,
  request: { method, url, headers: [] },
  response: { status: 200, headers: [], content: { size: 2, mimeType: 'application/json', text: '{}' } },
  _requestId: req,
  _tabId: 3,
});
const ENTRIES = [
  request('100.1', T + 1_000, 'GET', 'https://blog.example.com/admin/posts/new'),
  request('100.2', T + 5_100, 'POST', 'https://blog.example.com/session'),
  request('100.3', T + 9_200, 'PATCH', 'https://blog.example.com/api/posts/42'),
];
const EVENTS = [
  { id: 'q7m2xa.1', kind: 'session', t: T, boot: 'q7m2xa', detail: { policy } },
  { id: 'q7m2xa.2', kind: 'input', t: T + 4_000, tab: 3, state: 'commit', role: 'textbox', name: 'Email', field: 'session[email]', value: 'ada@example.com' },
  { id: 'q7m2xa.3', kind: 'input', t: T + 5_000, tab: 3, state: 'commit', role: 'textbox', name: 'Password', field: 'session[password]', value: { masked: 'password' } },
  { id: 'q7m2xa.4', kind: 'link', t: T + 5_100, tab: 3, e: 'q7m2xa.2', req: '100.2', at: 'form:session[email]', match: 'exact' },
  { id: 'q7m2xa.5', kind: 'link', t: T + 5_100, tab: 3, e: 'q7m2xa.3', req: '100.2', at: 'form:session[password]', match: 'exact', masked: 'password' },
  { id: 'q7m2xa.6', kind: 'input', t: T + 9_000, tab: 3, state: 'commit', role: 'textbox', name: 'Title', field: 'post[title]', value: 'Spring update' },
  { id: 'q7m2xa.7', kind: 'link', t: T + 9_200, tab: 3, e: 'q7m2xa.6', req: '100.3', at: 'body:$.post.title', match: 'exact' },
];

async function upload(base, { events = true, id = ID, pinned = policy, rows = EVENTS } = {}) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
      body: JSON.stringify({ project: PROJECT, captureId: id, ...body }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${body.op}: ${text}`);
    return JSON.parse(text);
  };
  await post({ op: 'start', label: 'new post', startedAt: new Date(T).toISOString(), scope: 'all-tabs', bodies: 'text', redacted: false, ...(pinned ? { policy: pinned } : {}) });
  await post({ op: 'chunk', seq: 1, pages: [], entries: ENTRIES, ...(events ? { events: rows } : {}) });
  await post({ op: 'finish', endedAt: new Date(T + 60_000).toISOString(), entries: ENTRIES.length, chunks: 1, ...(events ? { events: rows.length } : {}) });
}

// Captures that recorded no value links: Network only, and one without a
// policy, as release 1.0 recorded, which says nothing of page activity.
const NETWORK_ONLY = '20261016-111500-network-only';
const NO_POLICY = '20261016-112000-no-policy';
const networkPolicy = { v: 1, preset: 'network', bodies: 'text', maxBodyBytes: 2_000_000, bodyCeiling: 2_000_000, actions: false, maskCredentials: true, maskRules: 1 };

const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-fields-command-' });
const bare = await startReferenceServer({ secret: SECRET, name: 'netcapture-fields-command-bare-', env: { NETCAPTURE_FEATURES: 'policy' } });
try {
  await upload(server.base);
  await upload(bare.base, { events: false });
  await upload(server.base, { id: NETWORK_ONLY, pinned: networkPolicy, rows: [] });
  await upload(server.base, { id: NO_POLICY, pinned: null, rows: [] });
  const text = await cli(server.base, ['fields', ID]);
  const grep = await cli(server.base, ['fields', ID, '--grep', 'title']);
  const json = await cli(server.base, ['fields', ID, '--format', 'json']);
  const badFormat = await cli(server.base, ['fields', ID, '--format', 'yaml']);
  const links = await cli(server.base, ['events', ID, '--kind', 'link']);
  const refused = await cli(bare.base, ['fields', ID]);
  const networkOnly = await cli(server.base, ['fields', NETWORK_ONLY]);
  const networkJson = await cli(server.base, ['fields', NETWORK_ONLY, '--format', 'json']);
  const noPolicy = await cli(server.base, ['fields', NO_POLICY]);
  const lines = (out) => out.stdout.trimEnd().split('\n');

  check('fields prints the requests that carry values, from link events and index rows, as r<n> and e<n>', () => {
    assert.equal(text.code, 0, text.stderr);
    assert.deepEqual(lines(text), [
      '2 requests carry values entered on the page',
      'r1  POST    https://blog.example.com/session',
      '        e1  textbox "Email" [field=session[email]]        form:session[email]',
      '        e2  textbox "Password" [field=session[password]]  form:session[password]  <masked password>',
      'r2  PATCH   https://blog.example.com/api/posts/42',
      '        e5  textbox "Title" [field=post[title]]  body:$.post.title',
    ]);
  });
  check('--grep keeps what it finds', () =>
    assert.deepEqual(lines(grep), ['1 request carries values entered on the page', 'r2  PATCH   https://blog.example.com/api/posts/42', '        e5  textbox "Title" [field=post[title]]  body:$.post.title']));
  check('--format json gives the map as data', () => {
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.capture, ID);
    assert.equal(parsed.recorded, true);
    assert.deepEqual(parsed.requests.map((r) => [r.n, r.req, r.method, r.fields.map((f) => [f.e, f.at, f.masked])]), [
      [1, '100.2', 'POST', [[1, 'form:session[email]', null], [2, 'form:session[password]', 'password']]],
      [2, '100.3', 'PATCH', [[5, 'body:$.post.title', null]]],
    ]);
  });
  check('--format takes text or json', () => {
    assert.equal(badFormat.code, 1);
    assert.match(badFormat.stderr, /--format takes text or json/);
  });
  check('events prints a link with the e<n> of the event it links', () => {
    assert.deepEqual(lines(links).slice(1), [
      '    e3  11:00:05.100  tab 3    link      e1  form:session[email]  req 100.2',
      '    e4  11:00:05.100  tab 3    link      e2  form:session[password]  req 100.2  <masked password>',
      '    e6  11:00:09.200  tab 3    link      e5  body:$.post.title  req 100.3',
    ]);
  });
  check('a capture that recorded no page activity says value links were not recorded, with its policy, not that none were made', () => {
    assert.equal(networkOnly.code, 0, networkOnly.stderr);
    assert.deepEqual(lines(networkOnly), ['value links not recorded (policy: Network only · bodies text ≤2M · credentials masked)']);
    assert.deepEqual(JSON.parse(networkJson.stdout), { capture: NETWORK_ONLY, recorded: false, requests: [] });
    assert.deepEqual(lines(noPolicy), ['value links not recorded (policy: not recorded (bodies text))']);
  });
  check('a server without the events feature is refused, with the reason', () => {
    assert.equal(refused.code, 1);
    assert.equal(refused.stderr.trim(), 'this server does not store page activity (no "events" feature)');
  });
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await bare.stop();
}

console.log('fields command');
console.log(results.join('\n'));
