// The policy feature: a start may carry `policy`, the recording settings a
// client pinned for the capture, and a server that advertises the feature
// stores it with the capture's metadata and returns it wherever the metadata
// goes. A policy that is not a plain object, or is over 4 KB, is dropped
// without an error. NETCAPTURE_FEATURES chooses what a server advertises.
//
//   node reference-server/tests/policy.test.mjs
//   node reference-server/tests/policy.test.mjs <base-url>
//
// With no argument it starts the reference server on a free port of
// 127.0.0.1, in a temporary directory it removes, once as it is and once for
// each NETCAPTURE_FEATURES setting below; and, when it has been built (`npm
// run build`), the application once for each setting, the same way. Given the
// address of a running server that advertises the feature, it tests that
// server instead, with the secret in NETCAPTURE_SECRET, and deletes the
// captures it wrote. CI runs it against the application.
//
// The conformance suite checks what every server with the feature must do
// (cli/verify.mjs, "policy"). This test adds the 4 KB boundary, measured in
// UTF-8 bytes of the policy's JSON, and the operator's switch, which is how
// an operator keeps a feature off on a deployment.

import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

import { applicationBuilt, startApplication, startReferenceServer, waitUp } from './helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the requests, then check. A promise
    // here would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the requests before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const [given] = process.argv.slice(2);
const SECRET = given ? process.env.NETCAPTURE_SECRET : 'test-secret';
if (!SECRET) {
  console.error('NETCAPTURE_SECRET must be set to test a running server');
  process.exit(2);
}
const PROJECT = 'acme-shop';
const ID = '20261015T000000Z-policy';
const SIZES_ID = '20261015T000001Z-policy-sizes';

const POLICY = {
  v: 1,
  preset: 'network',
  bodies: 'text',
  maxBodyBytes: 2000000,
  pages: ['blog.example.test'],
  server: { maxChunkBytes: 4000000, features: ['policy'] },
  note: 'café   "quoted" </script>',
  unset: null,
};

/** A policy whose compact JSON is exactly `bytes` long in UTF-8, padded with `char`. */
const sized = (bytes, char = 'x') => {
  const empty = Buffer.byteLength(JSON.stringify({ pad: '' }));
  const width = Buffer.byteLength(char);
  return { pad: char.repeat(Math.floor((bytes - empty) / width)) + 'x'.repeat((bytes - empty) % width) };
};

function client(base) {
  const ingest = async (payload) => {
    const res = await fetch(`${base}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': SECRET, 'x-netcapture-encoding': 'gzip', 'x-netcapture-protocol': '1' },
      body: gzipSync(JSON.stringify(payload)),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const read = async (path) => {
    const res = await fetch(`${base}${path}`, { headers: { 'x-netcapture-secret': SECRET } });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const remove = (id) =>
    fetch(`${base}/api/captures?id=${id}&project=${PROJECT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } }).catch(() => {});
  return { ingest, read, remove };
}

/** Starts the capture with `policy`, and reads back where its metadata goes. */
async function roundTrip({ ingest, read }, id, policy) {
  const started = await ingest({ op: 'start', captureId: id, project: PROJECT, label: 'policy', policy });
  const listed = (await read(`/api/captures?project=${PROJECT}&limit=200`)).body?.captures?.find((c) => c.id === id);
  const index = (await read(`/api/captures/${id}?project=${PROJECT}&view=index`)).body;
  return { started, listed, index };
}

/** The checks every server advertising the feature passes. */
async function featureChecks(label, base) {
  const api = client(base);
  try {
    const caps = await (await fetch(`${base}/api/ingest`)).json();
    check(`${label}: the handshake lists the policy feature`, () => assert.ok(caps.features?.includes('policy'), JSON.stringify(caps.features)));

    const { started, listed, index } = await roundTrip(api, ID, POLICY);
    check(`${label}: the start's reply, the list row and the index carry the policy as sent`, () => {
      assert.equal(started.status, 200, JSON.stringify(started.body));
      assert.deepEqual(started.body.capture.policy, POLICY);
      assert.deepEqual(listed?.policy, POLICY);
      assert.deepEqual(index?.capture?.policy, POLICY);
    });
    await api.ingest({ op: 'chunk', captureId: ID, project: PROJECT, seq: 1, entries: [{ request: { url: 'https://example.com/' } }], pages: [] });
    const finished = await api.ingest({ op: 'finish', captureId: ID, project: PROJECT, entries: 1, chunks: 1 });
    const har = (await api.read(`/api/captures/${ID}?project=${PROJECT}`)).body;
    check(`${label}: finish keeps the policy, and the download carries it in log._capture`, () => {
      assert.equal(finished.status, 200);
      assert.equal(finished.body.capture.status, 'finished');
      assert.deepEqual(finished.body.capture.policy, POLICY);
      assert.deepEqual(har?.log?._capture?.policy, POLICY);
    });
    const again = await roundTrip(api, ID, undefined);
    check(`${label}: a start without a policy replaces the metadata, and the policy with it`, () => {
      assert.equal(again.started.status, 200);
      assert.equal('policy' in again.started.body.capture, false);
      assert.equal(again.listed && 'policy' in again.listed, false);
    });

    const kept = [];
    for (const [what, policy] of [
      ['4,096 bytes', sized(4096)],
      ['4,096 bytes, of two-byte characters', sized(4096, 'é')],
      ['an empty object', {}],
    ]) {
      const { started, index } = await roundTrip(api, SIZES_ID, policy);
      if (started.status !== 200 || JSON.stringify(started.body.capture.policy) !== JSON.stringify(policy) || JSON.stringify(index?.capture?.policy) !== JSON.stringify(policy)) {
        kept.push(`${what}: ${started.status} ${JSON.stringify(started.body?.capture?.policy)?.slice(0, 40)}`);
      }
    }
    check(`${label}: a plain object of up to 4,096 bytes of JSON is kept`, () => assert.deepEqual(kept, []));

    const dropped = [];
    for (const [what, policy] of [
      ['4,097 bytes', sized(4097)],
      ['4,097 bytes, of two-byte characters', sized(4097, 'é')],
      ['a string', 'full'],
      ['a number', 42],
      ['true', true],
      ['null', null],
      ['an array', [{ v: 1 }]],
    ]) {
      const { started, listed, index } = await roundTrip(api, SIZES_ID, policy);
      if (started.status !== 200 || 'policy' in started.body.capture || (listed && 'policy' in listed) || 'policy' in (index?.capture ?? {})) {
        dropped.push(`${what}: ${started.status} ${JSON.stringify(started.body).slice(0, 80)}`);
      }
    }
    check(`${label}: anything else is dropped, and the start still succeeds`, () => assert.deepEqual(dropped, []));
  } finally {
    await api.remove(ID);
    await api.remove(SIZES_ID);
  }
}

try {
  if (given) {
    await waitUp(given.replace(/\/+$/, ''));
    await featureChecks(given, given.replace(/\/+$/, ''));
  } else {
    const server = await startReferenceServer({ secret: SECRET, name: 'netcapture-policy-' });
    try {
      await featureChecks('reference server', server.base);
    } finally {
      await server.stop();
    }

    // --- NETCAPTURE_FEATURES --------------------------------------------------
    for (const [setting, features] of [
      ['policy', ['policy']],
      [' policy , ', ['policy']],
      ['none', []],
      ['acme.audit', []],
    ]) {
      const server = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: setting }, name: 'netcapture-policy-' });
      try {
        const caps = await (await fetch(`${server.base}/api/ingest`)).json();
        const { started } = await roundTrip(client(server.base), ID, POLICY);
        check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: advertises ${JSON.stringify(features)}`, () =>
          assert.deepEqual(caps.features, features));
        check(`NETCAPTURE_FEATURES=${JSON.stringify(setting)}: ${features.includes('policy') ? 'stores' : 'ignores'} a start's policy`, () => {
          assert.equal(started.status, 200);
          assert.equal('policy' in started.body.capture, features.includes('policy'));
        });
        if (setting === 'acme.audit') {
          check('a name the server does not implement is reported when it starts', () =>
            assert.match(server.stderr(), /NETCAPTURE_FEATURES.*acme\.audit/));
        }
      } finally {
        await server.stop();
      }
    }

    // --- NETCAPTURE_FEATURES, on the application -------------------------------
    //
    // lib/tests/features.test.mjs checks what lib/features.ts resolves the
    // switch to; this checks that the routes go by it: the handshake lists
    // what it resolves to, and a start keeps a policy only while the feature
    // is listed.
    if (applicationBuilt()) {
      for (const [setting, features] of [
        ['none', []],
        ['policy', ['policy']],
        ['acme.audit', []],
      ]) {
        const app = await startApplication({ secret: SECRET, env: { NETCAPTURE_FEATURES: setting }, name: 'netcapture-policy-app-' });
        try {
          const caps = await (await fetch(`${app.base}/api/ingest`)).json();
          const { started, listed, index } = await roundTrip(client(app.base), ID, POLICY);
          const label = `application, NETCAPTURE_FEATURES=${JSON.stringify(setting)}`;
          check(`${label}: advertises ${JSON.stringify(features)}`, () => assert.deepEqual(caps.features, features));
          check(`${label}: ${features.includes('policy') ? 'stores' : 'ignores'} a start's policy, in its reply, the list row and the index`, () => {
            assert.equal(started.status, 200, JSON.stringify(started.body));
            for (const [where, meta] of [['reply', started.body?.capture], ['list row', listed], ['index', index?.capture]]) {
              assert.ok(meta, `no ${where}`);
              if (features.includes('policy')) assert.deepEqual(meta.policy, POLICY, where);
              else assert.equal('policy' in meta, false, where);
            }
          });
          if (setting === 'acme.audit') {
            // Written once the switch is first read, by the handshake; the
            // output can reach this process a moment later.
            const deadline = Date.now() + 5000;
            while (!/NETCAPTURE_FEATURES.*acme\.audit/.test(app.log()) && Date.now() < deadline) {
              await new Promise((done) => setTimeout(done, 50));
            }
            check(`${label}: the name it does not implement is reported`, () =>
              assert.match(app.log(), /NETCAPTURE_FEATURES names acme\.audit, which this server does not implement/));
          }
        } finally {
          await app.stop();
        }
      }
    } else {
      results.push('  skip NETCAPTURE_FEATURES on the application: it is not built (npm run build)');
    }
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
}

console.log(`policy (${given ?? 'reference server'})`);
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.filter((line) => line.startsWith('  ok')).length} checks passed`);
