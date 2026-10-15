// The conformance suite's sections for what the protocol has grown since
// 1.0: which of them run, which are skipped, and what each reports, against
// the reference server in this checkout and against servers that differ from
// it in one way.
//
//   node cli/tests/verify-sections.test.mjs
//
// The servers differ through a proxy on 127.0.0.1 in front of the reference
// server, which can change the handshake, answer some requests itself, or
// refuse them. A section for a view or a feature runs only when the server
// advertises it, and is otherwise reported as skipped; and a server that
// advertises one without implementing it fails that section's checks, under
// that section's heading.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { assumeArg, conformanceLine, parseAssume, verify } from '../verify.mjs';
import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the run, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the run before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'test-secret';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const VERIFY = fileURLToPath(new URL('../verify.mjs', import.meta.url));

/**
 * Runs a script with the secret, and the server in NETCAPTURE_URL, in an
 * otherwise empty environment, so that the CLI reads no .env file.
 */
const script = (file, args, url) =>
  promisify(execFile)(process.execPath, [file, ...args], {
    env: { PATH: process.env.PATH, NETCAPTURE_SECRET: SECRET, ...(url ? { NETCAPTURE_URL: url } : {}) },
    timeout: 120_000,
  }).then(
    (r) => ({ code: 0, out: r.stdout + r.stderr }),
    (err) => ({ code: err.code ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }),
  );

/**
 * A proxy in front of `target`. `hooks.caps(caps)` rewrites the handshake;
 * `hooks.answer(method, url, body)` may answer a request itself with
 * [status, json]; `hooks.upload(payload)` may rewrite an upload's decoded
 * body, or refuse it by returning [status, json]. Everything else is passed
 * through unchanged.
 */
async function proxy(target, hooks = {}) {
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    let raw = Buffer.concat(pieces);
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (hooks.upload && req.method === 'POST' && url.pathname === '/api/ingest') {
        const gzipped = req.headers['x-netcapture-encoding'] === 'gzip';
        let payload = null;
        try {
          payload = JSON.parse((gzipped ? gunzipSync(raw) : raw).toString('utf8'));
        } catch {
          /* passed on as it is, for the server to refuse */
        }
        const changed = payload && hooks.upload(payload);
        if (Array.isArray(changed)) {
          const [status, body] = changed;
          res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', 'cache-control': 'no-store' });
          return res.end(JSON.stringify(body));
        }
        if (changed) raw = gzipped ? gzipSync(JSON.stringify(changed)) : Buffer.from(JSON.stringify(changed));
      }
      const own = await hooks.answer?.(req.method, url, raw, req.headers);
      if (own) {
        const [status, body] = own;
        res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(body));
      }
      const headers = {};
      for (const name of ['x-netcapture-secret', 'x-netcapture-encoding', 'x-netcapture-protocol', 'content-type']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const upstream = await fetch(`${target}${req.url}`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw,
      });
      let body = Buffer.from(await upstream.arrayBuffer());
      if (hooks.caps && req.method === 'GET' && url.pathname === '/api/ingest' && upstream.ok) {
        body = Buffer.from(JSON.stringify(hooks.caps(JSON.parse(body.toString('utf8')))));
      }
      const out = {};
      for (const name of ['content-type', 'content-disposition', 'x-netcapture-protocol', 'cache-control']) {
        const value = upstream.headers.get(name);
        if (value) out[name] = value;
      }
      res.writeHead(upstream.status, out);
      res.end(body);
    } catch (err) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

/** The lines verify() logged under one section's heading, or null if it has none. */
function sectionOf(lines, title) {
  const at = lines.indexOf(title);
  if (at === -1) return null;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((line) => line && !line.startsWith(' '));
  return rest.slice(0, end === -1 ? undefined : end).filter(Boolean);
}

/** Runs verify() against `base`, with its log as lines. */
async function run(base, options = {}) {
  const lines = [];
  const result = await verify({ base, secret: SECRET, log: (text) => lines.push(...String(text).split('\n')), ...options });
  return { ...result, lines };
}

const failing = (lines) => lines.filter((line) => line.startsWith('  FAIL'));

const reference = await startReferenceServer({
  secret: SECRET,
  // Small, so that the oversized-chunk check builds a small body.
  env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000' },
  name: 'netcapture-verify-sections-',
});
try {
  // --- the reference server --------------------------------------------------
  {
    const result = await run(reference.base);
    const chunkViews = sectionOf(result.lines, 'chunk views');
    check('reference server: every check passes', () => assert.deepEqual(failing(result.lines), []));
    check('reference server: the chunk views section runs, and its checks pass', () => {
      assert.ok(chunkViews && chunkViews.length >= 6, JSON.stringify(chunkViews));
      assert.ok(chunkViews.every((line) => line.startsWith('  ok')), chunkViews.join('\n'));
    });
  }

  // --- a server that does not advertise chunk views ---------------------------
  {
    const p = await proxy(reference.base, {
      caps: (caps) => ({ ...caps, views: caps.views.filter((v) => v !== 'chunks' && v !== 'chunk') }),
    });
    try {
      const result = await run(p.base);
      check('chunk views not advertised: the section is skipped, and says so', () => {
        assert.equal(sectionOf(result.lines, 'chunk views'), null);
        assert.ok(result.lines.includes('skip  chunk views: not advertised'), result.lines.filter((l) => /chunk|skip/.test(l)).join('\n'));
      });
      check('chunk views not advertised: every other check passes', () => assert.deepEqual(failing(result.lines), []));
    } finally {
      await p.close();
    }
  }

  // --- a server that advertises chunk views and answers them as 1.0 did -------
  {
    // A server of 1.0 answers a view it does not know with the HAR download.
    const p = await proxy(reference.base, {
      answer: async (method, url) => {
        const view = url.searchParams.get('view');
        if (method !== 'GET' || (view !== 'chunks' && view !== 'chunk')) return null;
        const har = await fetch(`${reference.base}${url.pathname}?project=${url.searchParams.get('project')}`, {
          headers: { 'x-netcapture-secret': SECRET },
        });
        return [har.status, await har.json().catch(() => ({ error: 'not json' }))];
      },
    });
    try {
      const result = await run(p.base);
      const chunkViews = sectionOf(result.lines, 'chunk views') ?? [];
      check('chunk views advertised and not implemented: the section fails', () => {
        assert.ok(failing(chunkViews).length >= 4, chunkViews.join('\n'));
      });
      check('chunk views advertised and not implemented: no check outside the section fails', () =>
        assert.deepEqual(failing(result.lines), failing(chunkViews)));
    } finally {
      await p.close();
    }
  }

  // --- a server whose chunk listing sizes the entries alone ---------------------
  {
    // A resent chunk with the same entries and new pages then lists as it was.
    const p = await proxy(reference.base, {
      answer: async (method, url) => {
        if (method !== 'GET' || url.searchParams.get('view') !== 'chunks') return null;
        const res = await fetch(`${reference.base}${url.pathname}${url.search}`, { headers: { 'x-netcapture-secret': SECRET } });
        const body = await res.json();
        return [res.status, { ...body, chunks: body.chunks?.map(({ pages, ...row }) => row) }];
      },
    });
    try {
      const result = await run(p.base);
      const chunkViews = sectionOf(result.lines, 'chunk views') ?? [];
      check('chunk listing without pages sizes: the pages checks fail, and nothing else', () =>
        assert.deepEqual(failing(result.lines).map((line) => line.replace(/:.*$/, '')), [
          "  FAIL chunks gives the size of each seq's pages, 0 for one without pages",
          '  FAIL a seq resent with the same entries and new pages changes its row',
        ]));
      check('chunk listing without pages sizes: under "chunk views"', () =>
        assert.deepEqual(failing(result.lines), failing(chunkViews)));
    } finally {
      await p.close();
    }
  }

  // --- fields a server does not recognise --------------------------------------
  //
  // Version 1 has always required servers to ignore them; it is how the
  // protocol grows. These servers break that rule, each in one way. They know
  // `policy`, since they advertise the feature.
  const KNOWN = new Set(['op', 'captureId', 'project', 'label', 'startedAt', 'userAgent', 'scope', 'bodies', 'redacted', 'policy', 'seq', 'entries', 'pages', 'endedAt', 'chunks']);
  const unknownFields = (payload) => Object.keys(payload).filter((key) => !KNOWN.has(key));
  {
    const result = await run(reference.base);
    const section = sectionOf(result.lines, 'unrecognised fields') ?? [];
    check('reference server: the unrecognised fields section runs, and its three checks pass', () => {
      assert.equal(section.length, 3, JSON.stringify(section));
      assert.ok(section.every((line) => line.startsWith('  ok')), section.join('\n'));
    });
  }
  for (const [label, upload, expected] of [
    [
      'a server that refuses an upload with a field it does not know',
      (payload) => (unknownFields(payload).length ? [400, { error: `unknown field ${unknownFields(payload)[0]}` }] : null),
      // The refused start and chunk are sent again without the field, so the
      // index check does not fail along with them.
      ['  FAIL a start with an unrecognised field returns 200', '  FAIL a chunk with an unrecognised field returns 200'],
    ],
    [
      'a server that stores an array field it does not know as entries',
      (payload) =>
        payload.op === 'chunk' && unknownFields(payload).some((key) => Array.isArray(payload[key]))
          ? { ...payload, entries: [...payload.entries, ...unknownFields(payload).flatMap((key) => payload[key])] }
          : null,
      ['  FAIL an unrecognised chunk field does not change the index'],
    ],
  ]) {
    const p = await proxy(reference.base, { upload });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'unrecognised fields') ?? [];
      check(`${label}: fails under "unrecognised fields"`, () =>
        assert.deepEqual(failing(section).map((line) => line.replace(/:.*$/, '')), expected));
      check(`${label}: and nowhere else`, () => assert.deepEqual(failing(result.lines), failing(section)));
    } finally {
      await p.close();
    }
  }

  // --- the policy feature ------------------------------------------------------
  {
    const result = await run(reference.base);
    const section = sectionOf(result.lines, 'policy') ?? [];
    check('reference server: the policy section runs, and its checks pass', () => {
      assert.ok(section.length >= 5, JSON.stringify(section));
      assert.ok(section.every((line) => line.startsWith('  ok')), section.join('\n'));
    });
  }
  {
    const p = await proxy(reference.base, { caps: ({ features, ...caps }) => caps });
    try {
      const result = await run(p.base);
      check('no features in the handshake: the policy section is skipped, and says so', () => {
        assert.equal(sectionOf(result.lines, 'policy'), null);
        assert.ok(result.lines.includes('skip  policy: not advertised'), result.lines.filter((l) => /policy|skip/.test(l)).join('\n'));
      });
      check('no features in the handshake: every other check passes', () => assert.deepEqual(failing(result.lines), []));
    } finally {
      await p.close();
    }
  }
  {
    // Lists the feature, and does not store a policy.
    const off = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'none' },
      name: 'netcapture-verify-sections-',
    });
    const p = await proxy(off.base, { caps: (caps) => ({ ...caps, features: ['policy'] }) });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'policy') ?? [];
      check('policy advertised and not implemented: the checks that a policy is stored fail', () =>
        assert.deepEqual(failing(section).map((line) => line.replace(/:.*$/, '')), [
          '  FAIL start stores the policy object',
          '  FAIL the policy is returned in list rows and index metadata',
          '  FAIL finish keeps the policy',
          '  FAIL the download carries the policy in log._capture',
        ]));
      check('policy advertised and not implemented: no check outside the section fails', () =>
        assert.deepEqual(failing(result.lines), failing(section)));
    } finally {
      await p.close();
      await off.stop();
    }
  }
  {
    const p = await proxy(reference.base, { caps: (caps) => ({ ...caps, features: 'policy' }) });
    try {
      const result = await run(p.base);
      check('features that is not an array of strings fails the handshake, and nothing else', () =>
        assert.deepEqual(failing(result.lines).map((line) => line.replace(/:.*$/, '')), ['  FAIL features, when present, is an array of strings']));
    } finally {
      await p.close();
    }
  }

  // --- --assume ----------------------------------------------------------------
  check('--assume takes the names of the optional sections, and refuses others', () => {
    assert.deepEqual(parseAssume('policy'), ['policy']);
    assert.deepEqual(parseAssume(' chunks, policy ,'), ['chunks', 'policy']);
    assert.deepEqual(parseAssume(''), []);
    assert.throws(() => parseAssume('policy,events'), /events/);
  });
  check('--assume without a value is refused, at the end of the command line or before another flag', () => {
    assert.equal(assumeArg(['http://127.0.0.1:8787']), '');
    assert.equal(assumeArg(['--assume', 'policy', 'http://127.0.0.1:8787']), 'policy');
    assert.throws(() => assumeArg(['http://127.0.0.1:8787', '--assume']), /--assume needs a value: policy, chunks/);
    assert.throws(() => assumeArg(['--assume', '--url', 'http://127.0.0.1:8787']), /--assume needs a value/);
  });
  {
    // Implements the policy feature and does not list it.
    const off = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'none' },
      name: 'netcapture-verify-sections-',
    });
    try {
      const plain = await run(off.base);
      const assumed = await run(off.base, { assume: ['policy'] });
      const section = sectionOf(assumed.lines, 'policy') ?? [];
      check('--assume policy runs the section against a server that does not list the feature, and says so', () => {
        assert.equal(sectionOf(plain.lines, 'policy'), null);
        assert.ok(section.some((line) => /assume/.test(line) && !line.startsWith('  ok') && !line.startsWith('  FAIL')), section.join('\n'));
      });
      check('--assume policy: there, the checks that a policy is kept fail', () =>
        assert.ok(failing(section).some((line) => line.startsWith('  FAIL start stores the policy object')), section.join('\n')));
      check('the summary of a run names the features it exercised, and the views', () => {
        assert.equal(conformanceLine(off.base, plain.exercised), `${off.base} conforms to netcapture protocol 1 (features: none; views: chunks, chunk; ui)`);
      });
    } finally {
      await off.stop();
    }
  }
  {
    // Implements the chunk views and does not list them.
    const p = await proxy(reference.base, {
      caps: (caps) => ({ ...caps, views: caps.views.filter((v) => v !== 'chunks' && v !== 'chunk') }),
    });
    try {
      const result = await run(p.base, { assume: ['chunks'] });
      const section = sectionOf(result.lines, 'chunk views') ?? [];
      check('--assume chunks runs the chunk views section, which passes where the views work', () => {
        assert.ok(section.filter((line) => line.startsWith('  ok')).length >= 6, section.join('\n'));
        assert.deepEqual(failing(result.lines), []);
      });
      check('the summary marks what was assumed', () =>
        assert.equal(
          conformanceLine(p.base, result.exercised),
          `${p.base} conforms to netcapture protocol 1 (features: policy; views: chunks, chunk (assumed); ui)`,
        ));
    } finally {
      await p.close();
    }
  }
  {
    const cli = await script(CLI, ['verify', '--assume', 'policy'], reference.base);
    check('netcapture verify --assume prints the summary with what it exercised', () => {
      assert.equal(cli.code, 0, cli.out.slice(-400));
      assert.match(cli.out, new RegExp(`All \\d+ checks passed\\. ${reference.base.replace(/[.]/g, '\\.')} conforms to netcapture protocol 1 \\(features: policy; views: chunks, chunk; ui\\)`));
    });
    const direct = await script(VERIFY, [reference.base, '--assume', 'chunks,policy']);
    check('node verify.mjs <url> --assume prints the same summary', () => {
      assert.equal(direct.code, 0, direct.out.slice(-400));
      assert.match(direct.out, /conforms to netcapture protocol 1 \(features: policy; views: chunks, chunk; ui\)/);
    });
    const bad = await script(VERIFY, [reference.base, '--assume', 'events']);
    const badCli = await script(CLI, ['verify', '--assume', 'events'], reference.base);
    check('an --assume name with no section is a usage error, before anything is sent', () => {
      assert.equal(bad.code, 2, bad.out);
      assert.match(bad.out, /--assume.*events/s);
      assert.doesNotMatch(bad.out, /handshake/);
      assert.equal(badCli.code, 1, badCli.out);
      assert.match(badCli.out, /--assume.*events/s);
    });
    // Each entry point, with the flag last, and followed by another flag.
    const missing = [
      ['node verify.mjs <url> --assume', await script(VERIFY, [reference.base, '--assume']), 2],
      ['node verify.mjs --assume --x <url>', await script(VERIFY, ['--assume', '--x', reference.base]), 2],
      ['netcapture verify --assume', await script(CLI, ['verify', '--assume'], reference.base), 1],
      ['netcapture verify <url> --assume', await script(CLI, ['verify', reference.base, '--assume']), 1],
      ['netcapture verify --assume --url <url>', await script(CLI, ['verify', '--assume', '--url', reference.base]), 1],
    ];
    check('--assume without a value is a usage error, before anything is sent, from either entry point', () => {
      for (const [what, { code, out }, expected] of missing) {
        assert.equal(code, expected, `${what}: ${out}`);
        assert.match(out, /--assume needs a value: policy, chunks/, what);
        assert.doesNotMatch(out, /handshake|checks passed/, what);
      }
    });
  }

  // --- view=projects, which is optional ---------------------------------------
  {
    const p = await proxy(reference.base, { caps: (caps) => ({ ...caps, views: caps.views.filter((v) => v !== 'projects') }) });
    try {
      const result = await run(p.base);
      const projects = sectionOf(result.lines, 'projects') ?? [];
      check('view=projects not advertised: its checks are skipped, and say so', () => {
        assert.ok(projects.includes('  skip  view=projects: not advertised'), projects.join('\n'));
        assert.ok(!result.lines.some((line) => /view=projects lists both projects|a project row reports/.test(line)), projects.join('\n'));
        assert.ok(projects.some((line) => line.startsWith('  ok   a capture id does not resolve in another project')), projects.join('\n'));
      });
      check('view=projects not advertised: every other check passes', () => assert.deepEqual(failing(result.lines), []));
    } finally {
      await p.close();
    }
  }
} finally {
  await reference.stop();
}

console.log('verify sections');
console.log(results.join('\n'));
