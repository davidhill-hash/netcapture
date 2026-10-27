// What `netcapture index` and `netcapture list` print of a capture's policy:
// index one line before its rows, list the preset in each row, and both say
// so when a capture has none.
//
//   node cli/tests/policy-line.test.mjs
//
// Against the reference server, with the policy feature and without it, and
// captures uploaded straight through the protocol. The CLI runs with the
// server and the secret in an otherwise empty environment, so it reads no
// .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { presetRecord, resolvePolicy, withSwitches } from '../../extension/policy.js';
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
const SETTINGS = { redactSecrets: false, scope: 'all-tabs', includeUrls: [], excludeUrls: [] };

const cli = async (base, args) =>
  (
    await promisify(execFile)(process.execPath, [CLI, ...args, '--project', PROJECT], {
      env: { PATH: process.env.PATH, NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET },
      timeout: 60_000,
    })
  ).stdout;

/** Upload a capture of one request: its start carries `fields`. */
async function upload(base, captureId, fields) {
  const post = async (body) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-protocol': '1' },
      body: JSON.stringify({ project: PROJECT, captureId, ...body }),
    });
    assert.equal(res.status, 200, `${body.op}: ${await res.text()}`);
  };
  await post({ op: 'start', label: captureId.slice(16), startedAt: '2026-10-16T09:00:00.000Z', scope: 'all-tabs', redacted: false, ...fields });
  await post({
    op: 'chunk',
    seq: 1,
    pages: [],
    entries: [
      {
        startedDateTime: '2026-10-16T09:00:00.000Z',
        time: 5,
        request: { method: 'GET', url: 'https://blog.example.com/', headers: [] },
        response: { status: 200, headers: [], content: { size: 2, mimeType: 'text/html', text: 'hi' } },
      },
    ],
  });
  await post({ op: 'finish', endedAt: '2026-10-16T09:01:00.000Z', entries: 1, chunks: 1 });
}

const network = resolvePolicy({ record: presetRecord('network'), settings: SETTINGS, server: { features: ['policy'], maxChunkBytes: 64_000_000 } });
const noLimit = resolvePolicy({
  record: withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null }),
  settings: { ...SETTINGS, maskCredentials: false, redactSecrets: true },
});
const hostile = { ...network, preset: 'acme\u001b[2J\u001b[Hpwned · credentials masked', pages: ['blog.example.com\u202e'] };

const ids = {
  network: '20261016-090000-network',
  noLimit: '20261016-090100-no-limit',
  legacy: '20261016-090200-legacy',
  hostile: '20261016-090300-hostile',
  noBodies: '20261016-090400-no-bodies',
};

const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-policy-line-' });
const bare = await startReferenceServer({ secret: SECRET, name: 'netcapture-policy-line-bare-', env: { NETCAPTURE_FEATURES: 'none' } });
try {
  await upload(server.base, ids.network, { bodies: 'text', policy: network });
  await upload(server.base, ids.noLimit, { bodies: 'all', policy: noLimit });
  await upload(server.base, ids.legacy, { bodies: 'text' });
  await upload(server.base, ids.hostile, { bodies: 'text', policy: hostile });
  // A start need carry only its captureId: the server keeps the missing bodies as ''.
  await upload(server.base, ids.noBodies, {});
  // A server without the feature drops the policy a client should not have sent.
  await upload(bare.base, ids.network, { bodies: 'text', policy: network });

  const index = {};
  for (const [name, id] of Object.entries(ids)) index[name] = await cli(server.base, ['index', id]);
  const bareIndex = await cli(bare.base, ['index', ids.network]);
  const list = await cli(server.base, ['list']);
  const bareList = await cli(bare.base, ['list']);
  const row = (out, id) => {
    const lines = out.split('\n');
    return lines[lines.findIndex((l) => l.startsWith(`${id}  `)) + 1] ?? '';
  };

  check('index prints the policy line first, then the requests', () => {
    const lines = index.network.split('\n');
    assert.equal(lines[0], 'policy: Network only · bodies text ≤2M · credentials masked · cookies kept');
    assert.equal(lines[1], '1 of 1 requests');
    assert.match(lines[2], /^\s+0\s+200 GET/);
  });
  check('a capture with no body limit says so, and that credentials were not masked and cookies were redacted', () =>
    assert.equal(index.noLimit.split('\n')[0], 'policy: Custom · bodies all ≤32MiB (no limit) · credentials not masked · cookies redacted'));
  check('a capture without a policy says it was not recorded, with its legacy bodies field', () =>
    assert.equal(index.legacy.split('\n')[0], 'policy: not recorded (bodies text)'));
  check('and without it when its start carried none', () => assert.equal(index.noBodies.split('\n')[0], 'policy: not recorded'));
  check('so does one kept by a server without the policy feature', () =>
    assert.equal(bareIndex.split('\n')[0], 'policy: not recorded (bodies text)'));
  check('what another client wrote into a policy is printed escaped, never as terminal control, and quoted, never as the line\'s own words', () => {
    const line = index.hostile.split('\n')[0];
    assert.ok(!line.includes('\u001b') && !line.includes('\u202e'), JSON.stringify(line));
    assert.ok(line.startsWith('policy: "acme\\u001b[2J\\u001b[Hpwned · credentials masked" · pages "blog.example.com\\u202e" · bodies text'), JSON.stringify(line));
  });
  check("list prints each capture's preset after its size", () => {
    assert.match(row(list, ids.network), /\s{2}Network only {2}network$/);
    assert.match(row(list, ids.noLimit), /\s{2}Custom {2}no-limit$/);
    assert.match(row(list, ids.legacy), /\s{2}policy not recorded {2}legacy$/);
  });
  check('and that a capture has none on a server without the feature', () =>
    assert.match(row(bareList, ids.network), /\s{2}policy not recorded {2}network$/));
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await server.stop();
  await bare.stop();
}

console.log('policy line');
console.log(results.join('\n'));
