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
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { KEPT_BLOBS, assumeArg, conformanceLine, parseAssume, verify } from '../verify.mjs';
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
 * [status, json, headers]; `hooks.upload(payload)` may rewrite an upload's decoded
 * body, or refuse it by returning [status, json]; `hooks.reply(payload,
 * body)` may rewrite the JSON reply to an upload that succeeded. Everything
 * else is passed through unchanged.
 */
async function proxy(target, hooks = {}) {
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    let raw = Buffer.concat(pieces);
    const url = new URL(req.url, 'http://127.0.0.1');
    let payload = null;
    try {
      if ((hooks.upload || hooks.reply) && req.method === 'POST' && url.pathname === '/api/ingest') {
        const gzipped = req.headers['x-netcapture-encoding'] === 'gzip';
        try {
          payload = JSON.parse((gzipped ? gunzipSync(raw) : raw).toString('utf8'));
        } catch {
          /* passed on as it is, for the server to refuse */
        }
      }
      if (hooks.upload && payload) {
        const gzipped = req.headers['x-netcapture-encoding'] === 'gzip';
        const changed = hooks.upload(payload);
        if (Array.isArray(changed)) {
          const [status, body] = changed;
          res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', 'cache-control': 'no-store' });
          return res.end(JSON.stringify(body));
        }
        if (changed) raw = gzipped ? gzipSync(JSON.stringify(changed)) : Buffer.from(JSON.stringify(changed));
      }
      const own = await hooks.answer?.(req.method, url, raw, req.headers);
      if (own) {
        const [status, body, extra] = own;
        res.writeHead(status, { 'content-type': 'application/json', 'x-netcapture-protocol': '1', 'cache-control': 'no-store', ...extra });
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
      if (hooks.reply && payload && upstream.ok) {
        body = Buffer.from(JSON.stringify(hooks.reply(payload, JSON.parse(body.toString('utf8')))));
      }
      const out = {};
      for (const name of ['content-type', 'content-disposition', 'x-netcapture-protocol', 'cache-control', 'x-content-type-options', 'content-security-policy', 'repr-digest', 'retry-after']) {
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
  // Small, so that the oversized-chunk check builds a small body; and with
  // blobs, which the server lists only when named, so that every section runs.
  env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events,blobs' },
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

  // --- the blobs feature, on the reference server -------------------------------
  {
    const result = await run(reference.base);
    const section = sectionOf(result.lines, 'blobs') ?? [];
    check('reference server: the blobs section runs, and its checks pass', () => {
      assert.ok(section.length >= 18, JSON.stringify(section));
      assert.ok(section.every((line) => line.startsWith('  ok')), section.join('\n'));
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
      // The events section checks the chunk views too, where it runs: the
      // events they give each seq; and the blobs section, the references.
      const events = (sectionOf(result.lines, 'events') ?? []).filter((line) => /^  FAIL (chunks lists the size of each seq's events|chunk returns the stored events)/.test(line));
      const blobs = (sectionOf(result.lines, 'blobs') ?? []).filter((line) => /^  FAIL chunk returns references as stored/.test(line));
      check('chunk views advertised and not implemented: no check outside the section fails, but the events section\'s two of the chunk views and the blobs section\'s one', () => {
        assert.equal(events.length, 2, events.join('\n'));
        assert.equal(blobs.length, 1, blobs.join('\n'));
        assert.deepEqual(failing(result.lines), [...failing(chunkViews), ...events, ...blobs]);
      });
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
  // protocol grows. These servers break that rule, each in one way.
  // They know `policy`, `events` and `blobs`, since they advertise all three features.
  const KNOWN = new Set(['op', 'captureId', 'project', 'label', 'startedAt', 'userAgent', 'scope', 'bodies', 'redacted', 'policy', 'seq', 'entries', 'pages', 'events', 'endedAt', 'chunks', 'digests', 'digest', 'bytes', 'text', 'data']);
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
      check('no features in the handshake: the policy, events and blobs sections are skipped, and say so', () => {
        assert.equal(sectionOf(result.lines, 'policy'), null);
        assert.equal(sectionOf(result.lines, 'events'), null);
        assert.equal(sectionOf(result.lines, 'blobs'), null);
        assert.ok(result.lines.includes('skip  policy: not advertised'), result.lines.filter((l) => /policy|skip/.test(l)).join('\n'));
        assert.ok(result.lines.includes('skip  events: not advertised'), result.lines.filter((l) => /events|skip/.test(l)).join('\n'));
        assert.ok(result.lines.includes('skip  blobs: not advertised'), result.lines.filter((l) => /blobs|skip/.test(l)).join('\n'));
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

  {
    const named = await proxy(reference.base, { caps: (caps) => ({ ...caps, viewOrigin: 'https://view.example.test:8443' }) });
    const bad = await proxy(reference.base, { caps: (caps) => ({ ...caps, viewOrigin: 'https://view.example.test/view' }) });
    try {
      const result = await run(named.base);
      const refused = await run(bad.base);
      check('a viewOrigin that is an origin passes, and the suite asks nothing of a viewer', () => assert.deepEqual(failing(result.lines), []));
      check('one that is not fails the handshake, and nothing else', () =>
        assert.deepEqual(failing(refused.lines).map((line) => line.replace(/:.*$/, '')), ['  FAIL viewOrigin, when present, is an http(s) origin']));
    } finally {
      await named.close();
      await bad.close();
    }
  }

  // --- the events feature ------------------------------------------------------
  {
    const result = await run(reference.base);
    const section = sectionOf(result.lines, 'events') ?? [];
    check('reference server: the events section runs, and its checks pass', () => {
      assert.ok(section.length >= 20, JSON.stringify(section));
      assert.ok(section.every((line) => line.startsWith('  ok')), section.join('\n'));
    });
    const cleanup = sectionOf(result.lines, 'cleanup') ?? [];
    check('reference server: the cleanup checks that a delete removes events', () =>
      assert.ok(cleanup.some((line) => line.startsWith('  ok   delete removes events')), cleanup.join('\n')));
  }
  {
    // Lists the feature and its views, and does not keep events.
    const off = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy' },
      name: 'netcapture-verify-sections-',
    });
    const p = await proxy(off.base, { caps: (caps) => ({ ...caps, features: ['policy', 'events'], views: [...caps.views, 'events', 'event'] }) });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'events') ?? [];
      const cleanup = sectionOf(result.lines, 'cleanup') ?? [];
      check('events advertised and not implemented: the section fails', () => assert.ok(failing(section).length >= 10, section.join('\n')));
      check('events advertised and not implemented: so does the check that a delete removes events, and nothing else', () =>
        assert.deepEqual(failing(result.lines), [...failing(section), ...failing(cleanup)]));
    } finally {
      await p.close();
      await off.stop();
    }
  }
  {
    const p = await proxy(reference.base, { caps: (caps) => ({ ...caps, views: caps.views.filter((v) => v !== 'events' && v !== 'event') }) });
    try {
      const result = await run(p.base);
      check('events listed without its views fails the handshake, and nothing else', () =>
        assert.deepEqual(failing(result.lines).map((line) => line.replace(/:.*$/, '')), ['  FAIL views includes events and event when features includes events']));
    } finally {
      await p.close();
    }
  }
  for (const [label, hooks, expected] of [
    [
      'a server whose chunk reply has no events count',
      { reply: (payload, body) => (payload.op === 'chunk' ? { ...body, events: undefined } : body) },
      ['  FAIL a chunk with events reports the count', '  FAIL a chunk without events reports zero'],
    ],
    [
      'a server whose event rows keep the detail',
      {
        answer: async (method, url) => {
          if (method !== 'GET' || url.searchParams.get('view') !== 'events') return null;
          const read = (query) => fetch(`${reference.base}${url.pathname}?project=${url.searchParams.get('project')}${query}`, { headers: { 'x-netcapture-secret': SECRET } });
          const res = await read(`&view=events${url.searchParams.has('after') ? `&after=${url.searchParams.get('after')}` : ''}`);
          const listed = await res.json();
          if (!res.ok) return [res.status, listed];
          const events = [];
          for (const row of listed.events ?? []) events.push({ ...row, detail: (await (await read(`&view=event&n=${row.n}`)).json()).event?.detail });
          return [200, { ...listed, events }];
        },
      },
      ['  FAIL event rows contain no detail'],
    ],
  ]) {
    const p = await proxy(reference.base, hooks);
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'events') ?? [];
      check(`${label}: fails under "events"`, () => assert.deepEqual(failing(section).map((line) => line.replace(/:.*$/, '')), expected));
      check(`${label}: and nowhere else`, () => assert.deepEqual(failing(result.lines), failing(section)));
    } finally {
      await p.close();
    }
  }
  {
    // Keeps a seq's events when it is sent again without any, as a server
    // that writes events only when there are some would.
    const kept = new Map();
    const p = await proxy(reference.base, {
      upload: (payload) => {
        if (payload.op !== 'chunk') return null;
        const at = `${payload.project}/${payload.captureId}/${payload.seq}`;
        if (Array.isArray(payload.events) && payload.events.length) {
          kept.set(at, payload.events);
          return null;
        }
        return kept.has(at) ? { ...payload, events: kept.get(at) } : null;
      },
    });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'events') ?? [];
      check('a server that keeps events a seq is sent again without: fails "removes stored events"', () =>
        assert.ok(failing(section).some((line) => line.startsWith('  FAIL a chunk with an absent or empty events field removes stored events')), section.join('\n')));
      check('a server that keeps events a seq is sent again without: under "events" alone', () =>
        assert.deepEqual(failing(result.lines), failing(section)));
    } finally {
      await p.close();
    }
  }

  {
    // Keeps events by capture id and seq alone, as a server whose events
    // table has no project column would, while it keeps everything else, the
    // metadata included, by project. Its reads of events are served from
    // that store, for a capture the project has.
    const byId = new Map();
    const eventsOf = (id) =>
      [...byId.entries()]
        .filter(([at]) => at.startsWith(`${id}/`))
        .sort(([a], [b]) => Number(a.split('/').pop()) - Number(b.split('/').pop()))
        .flatMap(([at, events]) => events.map((event) => ({ seq: Number(at.split('/').pop()), event })));
    const p = await proxy(reference.base, {
      upload: (payload) => {
        if (payload.op !== 'chunk') return null;
        const at = `${payload.captureId}/${payload.seq}`;
        if (Array.isArray(payload.events) && payload.events.length) byId.set(at, payload.events);
        else byId.delete(at);
        return null;
      },
      answer: async (method, url) => {
        const id = decodeURIComponent(url.pathname.split('/').pop());
        if (method === 'DELETE') {
          for (const at of [...byId.keys()]) if (at.startsWith(`${url.searchParams.get('id')}/`)) byId.delete(at);
          return null;
        }
        const view = url.searchParams.get('view');
        if (method !== 'GET' || (view !== 'events' && view !== 'event') || (view === 'event' && !url.searchParams.has('n'))) return null;
        const upstream = await fetch(`${reference.base}${url.pathname}?project=${url.searchParams.get('project')}&view=events`, { headers: { 'x-netcapture-secret': SECRET } });
        if (!upstream.ok) return [upstream.status, await upstream.json().catch(() => ({}))];
        const all = eventsOf(id);
        if (view === 'event') {
          const n = Number(url.searchParams.get('n'));
          return all[n] ? [200, { capture: id, n, event: all[n].event }] : [404, { error: 'no such event', count: all.length }];
        }
        const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : -1;
        const rows = all.map(({ seq, event: { detail, ...rest } }, n) => ({ n, seq, ...rest })).filter((row) => row.n > after);
        return [200, { capture: id, count: all.length, events: rows }];
      },
    });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'events') ?? [];
      check('a server that keeps events by id and seq alone: fails the checks that events stay in their project', () =>
        assert.deepEqual(failing(section).map((line) => line.replace(/:.*$/, '')), [
          '  FAIL events do not resolve in another project',
          "  FAIL events sent in another project leave this project's as they were",
        ]));
      check('a server that keeps events by id and seq alone: under "events" alone', () =>
        assert.deepEqual(failing(result.lines), failing(section)));
    } finally {
      await p.close();
    }
  }

  // --- the blobs feature, on servers that differ -------------------------------
  {
    // As it starts, the reference server does not list blobs: it does not
    // remove the ones no capture refers to yet.
    const plain = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000' }, name: 'netcapture-verify-sections-' });
    try {
      const result = await run(plain.base);
      check('the reference server with NETCAPTURE_FEATURES unset: the blobs section is skipped, and every check passes', () => {
        assert.equal(sectionOf(result.lines, 'blobs'), null);
        assert.ok(result.lines.includes('skip  blobs: not advertised'), result.lines.filter((l) => /blobs|skip/.test(l)).join('\n'));
        assert.deepEqual(failing(result.lines), []);
      });
    } finally {
      await plain.stop();
    }
  }
  {
    // Lists the feature, and does not implement it.
    const off = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events' },
      name: 'netcapture-verify-sections-',
    });
    const p = await proxy(off.base, { caps: (caps) => ({ ...caps, features: [...caps.features, 'blobs'] }) });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'blobs') ?? [];
      check('blobs advertised and not implemented: the section fails', () => assert.ok(failing(section).length >= 10, section.join('\n')));
      check("blobs advertised and not implemented: nothing outside the section fails but the handshake's check of the feature's view", () => {
        const outside = failing(result.lines).filter((line) => !failing(section).includes(line));
        assert.deepEqual(outside.map((line) => line.replace(/:.*$/, '')), ['  FAIL views includes blob and blobs when features includes blobs']);
      });
    } finally {
      await p.close();
      await off.stop();
    }
  }
  /** The digest of what a blob op carries, as a server that took it for the digest would have. */
  const carried = (payload) => {
    const bytes = typeof payload.text === 'string' ? Buffer.from(payload.text, 'utf8') : typeof payload.data === 'string' ? Buffer.from(payload.data, 'base64') : null;
    return bytes ? `sha256:${createHash('sha256').update(bytes).digest('hex')}` : payload.digest;
  };
  {
    // A sweep's mark is only as good as what removes it, and nothing a proxy
    // can do shows that: a copy of the reference server, in which one kind
    // of operation leaves the mark alone, is certified by no run.
    const source = await readFile(fileURLToPath(new URL('../../reference-server/server.mjs', import.meta.url)), 'utf8');
    const scratch = await mkdtemp(join(tmpdir(), 'netcapture-verify-mark-'));
    /** The source with the lines that remove the mark in the block from `from` on taken out, as many as `count`. */
    const without = (from, count) => {
      const at = source.indexOf(from);
      assert.notEqual(at, -1, from);
      let left = count;
      const rest = source.slice(at).replace(/^ *await clearSweep\(project\);\n/gm, (line) => (left-- > 0 ? '' : line));
      assert.ok(left <= 0, from);
      return source.slice(0, at) + rest;
    };
    try {
      for (const [what, text, expected] of [
        ['a chunk with references', without("if (payload.op === 'chunk') {", 2), ['  FAIL a chunk with references stops a sweep: its removal is 409, and the blob it refers to stays and reads back']],
        ['a blob', without("if (payload.op === 'blob' && BLOBS) {", 2), ['  FAIL a blob stops a sweep: its removal is 409, and removes nothing']],
        ['a have', without("if (payload.op === 'have' && BLOBS) {", 1), ['  FAIL a write to the project stops a sweep, whose removal is 409 with Retry-After and removes nothing']],
      ]) {
        const script = join(scratch, `${what.replaceAll(' ', '-')}.mjs`);
        await writeFile(script, text);
        const server = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, script });
        try {
          const result = await run(server.base);
          const section = sectionOf(result.lines, 'blobs') ?? [];
          check(`a server where ${what} leaves a sweep's mark alone is not certified`, () => {
            assert.ok(result.failures.length > 0, result.lines.slice(-2).join('\n'));
            assert.deepEqual(failing(section).map((line) => line.replace(/: \d.*$/, '')).filter((line) => line.includes('stops a sweep')), expected);
          });
        } finally {
          await server.stop();
        }
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  /** What the last page of a whole walk of a sweep says. */
  const walkOf = async (project, sweep, secret) => {
    for (let cursor; ; ) {
      const res = await fetch(`${reference.base}/api/captures?view=blobs&project=${project}&sweep=${sweep}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { headers: secret });
      const page = await res.json();
      if (!page.cursor) return page.walked;
      cursor = page.cursor;
    }
  };
  /** The digest of no bytes: one of the two blobs the suite uploads, and a server keeps (KEPT_BLOBS). */
  const EMPTY = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  /** Every well-formed digest a chunk carries, wherever it is. */
  const anyDigest = (payload) => new Set(JSON.stringify(payload).match(/sha256:[0-9a-f]{64}/g) ?? []).size;
  for (const [label, hooks, expected] of [
    [
      'a server that stores a blob under the digest of what it carries, whatever digest it claims',
      { upload: (payload) => (payload.op === 'blob' ? { ...payload, digest: carried(payload) } : null) },
      ['  FAIL a digest mismatch is 400 and the digest stays missing', '  FAIL a malformed digest is 400'],
    ],
    [
      // The protocol asks for the digests a project lacks, not an order:
      // a client reads them as a set.
      'a server whose have lists what is missing in another order, and a digest asked twice twice',
      {
        reply: (payload, body) => {
          if (payload.op !== 'have' || !Array.isArray(body.missing)) return body;
          const missing = new Set(body.missing);
          return { ...body, missing: payload.digests.filter((digest) => missing.has(digest)).reverse() };
        },
      },
      [],
    ],
    [
      // A have with such a name only looks a path up on a server that took
      // it for a path segment, so it is safe to send; it is how a blob op
      // that does not refuse it shows.
      'a server whose have takes a project or captureId made only of dots',
      {
        upload: (payload) =>
          payload.op === 'have' && (/^\.+$/.test(String(payload.project)) || /^\.+$/.test(String(payload.captureId)))
            ? [200, { ok: true, missing: payload.digests }]
            : null,
      },
      ['  FAIL a have with project ".." returns 400', '  FAIL a have with a captureId made only of dots returns 400'],
    ],
    [
      // An extension would rewrite every body it meant to store as a blob
      // to _bodySkipped: 'blob-rejected'.
      'a server that refuses every blob it should store',
      { upload: (payload) => (payload.op === 'blob' && KEPT_BLOBS.includes(payload.digest) ? [400, { error: 'refused' }] : null) },
      [
        '  FAIL a text blob uploads, and have then finds it',
        '  FAIL a binary blob uploads, as data',
        '  FAIL a repeated upload returns 200',
        '  FAIL the blob the reads read uploads',
      ],
    ],
    [
      'a server that refuses a blob sent as data',
      { upload: (payload) => (payload.op === 'blob' && 'data' in payload ? [400, { error: 'no data' }] : null) },
      ['  FAIL a binary blob uploads, as data'],
    ],
    [
      'a server whose have answers for one project whatever the request names',
      { upload: (payload) => (payload.op === 'have' && payload.project !== '..' ? { ...payload, project: 'zzzz-verify' } : null) },
      // The sweep's checks ask `have` what a sweep of the run's own project removed.
      [
        '  FAIL a blob uploaded to one project is missing in another',
        '  FAIL a write to the project stops a sweep, whose removal is 409 with Retry-After and removes nothing',
        '  FAIL a blob stops a sweep',
        '  FAIL a chunk with references stops a sweep',
        '  FAIL a removal removes the blobs it names and no other, and says which',
      ],
    ],
    [
      'a server whose chunk reply has no refs count',
      { reply: (payload, body) => (payload.op === 'chunk' ? { ...body, refs: undefined } : body) },
      [
        '  FAIL the chunk reply echoes refs, counting a digest once',
        "  FAIL references anywhere under an event's detail are counted, and elsewhere on an event not",
        '  FAIL a _blob with text "" or text null is not a reference',
        '  FAIL a _blob in pages, or elsewhere on an entry, is not a reference',
        '  FAIL a malformed _blob is not a reference',
        '  FAIL a chunk sent again counts its own references, not those it had',
      ],
    ],
    [
      // The protocol says the counts are there with blobs=on, not that they
      // are absent without it, and no client reads them then.
      'a server whose every search reply counts the blobs it read, none without blobs=on',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'GET' || url.searchParams.get('view') !== 'search' || url.searchParams.get('blobs') === 'on') return null;
          const res = await fetch(`${reference.base}${url.pathname}${url.search}`, { headers: { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' } });
          const body = await res.json();
          return [res.status, res.ok ? { ...body, blobsSearched: 0, blobsSkipped: 0 } : body];
        },
      },
      [],
    ],
    [
      // As a server of 1.0 answers a view it does not know: with the listing.
      'a server whose view=blobs is the listing of captures',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'GET' || url.pathname !== '/api/captures' || url.searchParams.get('view') !== 'blobs') return null;
          const query = new URLSearchParams(url.search);
          query.delete('view');
          const res = await fetch(`${reference.base}/api/captures?${query}`, { headers: { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' } });
          return [res.status, await res.json()];
        },
      },
      // Its walk does not show the run's project, so the run sends it no sweep.
      [
        "  FAIL view=blobs walks a project's blobs and the digests its captures refer to, in pages",
        '  FAIL a blob in a page says its stored size and its age in seconds',
        '  FAIL view=blobs holds to a limit of 1, and its cursors reach every blob',
        '  FAIL view=blobs with a malformed cursor is 400',
        '  FAIL view=blobs with a limit of 0 is 400',
        '  FAIL view=blobs without a project lists every project that has blobs, in pages that add up',
        "  FAIL the last page of a sweep's walk says it was walked",
      ],
    ],
    [
      'a server whose sweep answers as one and removes nothing',
      {
        answer: async (method, url) =>
          method === 'DELETE' && url.searchParams.get('view') === 'blobs' ? [200, { ok: true, removed: [] }] : null,
      },
      // It gives no id, so the run sends it no removal.
      ['  FAIL a sweep begins with an id'],
    ],
    [
      // As one whose ingest does not remove the mark, or whose removal does not read it.
      'a server whose removal removes what it is told whatever was written',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'DELETE' || url.searchParams.get('view') !== 'blobs' || !url.searchParams.has('sweep')) return null;
          const secret = { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' };
          const project = url.searchParams.get('project');
          const body = JSON.parse(raw.toString() || '{}');
          // What a removal with no walk behind it gets, this one's own checks' concern.
          if (!body.walked || body.walked === 'zzzz-verify') return null;
          const begun = await (await fetch(`${reference.base}/api/captures?view=blobs&project=${project}`, { method: 'DELETE', headers: secret })).json();
          const walked = await walkOf(project, begun.sweep, secret);
          const res = await fetch(`${reference.base}/api/captures?view=blobs&project=${project}&sweep=${begun.sweep}`, { method: 'DELETE', headers: secret, body: JSON.stringify({ ...body, walked }) });
          return [res.status, await res.json()];
        },
      },
      [
        '  FAIL a write to the project stops a sweep, whose removal is 409 with Retry-After and removes nothing',
        '  FAIL a blob stops a sweep',
        '  FAIL a chunk with references stops a sweep',
        '  FAIL a sweep begun after another stops the first',
        '  FAIL a removal of a blob the project lacks removes nothing else',
        '  FAIL a removal removes the blobs it names and no other, and says which',
      ],
    ],
    [
      // As Vercel Blob storage answers: a delete there succeeds whether the
      // object was stored or not, so a server on it cannot tell the two
      // apart, and lists every digest it was asked to remove.
      'a server whose removal lists every digest it was named, stored or not',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'DELETE' || url.searchParams.get('view') !== 'blobs' || !url.searchParams.has('sweep')) return null;
          const res = await fetch(`${reference.base}${url.pathname}${url.search}`, { method: 'DELETE', headers: { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' }, body: raw });
          // A refusal is answered again by the server, with its own headers.
          return res.ok ? [200, { ...(await res.json()), removed: JSON.parse(raw.toString()).digests }] : null;
        },
      },
      [],
    ],
    [
      // As the application on Vercel Blob answers, while what was under way
      // when the sweep began can still be running.
      'a server that asks the first removal of each sweep to wait',
      (() => {
        const waited = new Set();
        return {
          answer: async (method, url) => {
            const sweep = url.searchParams.get('sweep');
            if (method !== 'DELETE' || url.searchParams.get('view') !== 'blobs' || !sweep || waited.has(sweep)) return null;
            waited.add(sweep);
            return [503, { error: 'storage is busy', retryAfter: 1 }, { 'retry-after': '1' }];
          },
        };
      })(),
      [],
    ],
    [
      // As a server does that treats a sweep as a list of blobs to remove, which
      // would remove what a capture refers to on the word of any client.
      'a server whose removal does not ask for a walk',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'DELETE' || url.searchParams.get('view') !== 'blobs' || !url.searchParams.has('sweep')) return null;
          const secret = { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' };
          const project = url.searchParams.get('project');
          const body = JSON.parse(raw.toString() || '{}');
          if (body.walked) return null;
          const res = await fetch(`${reference.base}${url.pathname}${url.search}`, { method: 'DELETE', headers: secret, body: JSON.stringify({ ...body, walked: await walkOf(project, url.searchParams.get('sweep'), secret) }) });
          return [res.status, await res.json()];
        },
      },
      // What it removed is gone for the checks that follow.
      [
        "  FAIL a removal without the walk's word for it is 400, and removes nothing, whatever it names",
        '  FAIL a write to the project stops a sweep, whose removal is 409 with Retry-After and removes nothing',
        '  FAIL a removal removes the blobs it names and no other, and says which',
      ],
    ],
    [
      // As one that takes the walk of a sweep for any walk.
      'a server that does not answer a page of a stopped sweep with 409',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'GET' || url.searchParams.get('view') !== 'blobs' || !url.searchParams.has('sweep')) return null;
          const secret = { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' };
          if ((await fetch(`${reference.base}/api/captures${url.search}`, { headers: secret })).status !== 409) return null;
          const query = new URLSearchParams(url.search);
          query.delete('sweep');
          const res = await fetch(`${reference.base}/api/captures?${query}`, { headers: secret });
          return [res.status, await res.json()];
        },
      },
      ['  FAIL a page of the walk of a stopped sweep is 409'],
    ],
    [
      // As one that takes a removal for a sweep of the project.
      'a server whose removal removes the blobs captures refer to too',
      {
        answer: async (method, url, raw, headers) => {
          if (method !== 'DELETE' || url.searchParams.get('view') !== 'blobs' || !url.searchParams.has('sweep')) return null;
          const secret = { 'x-netcapture-secret': headers['x-netcapture-secret'] ?? '' };
          const project = url.searchParams.get('project');
          const { digests, last, walked } = JSON.parse(raw.toString() || '{}');
          const { blobs } = await (await fetch(`${reference.base}/api/captures?view=blobs&project=${project}`, { headers: secret })).json();
          const body = JSON.stringify({ digests: digests?.length ? [...digests, ...blobs.map((blob) => blob.digest)] : digests, walked, ...(last ? { last } : {}) });
          const res = await fetch(`${reference.base}${url.pathname}${url.search}`, { method: 'DELETE', headers: secret, body });
          return [res.status, await res.json()];
        },
      },
      [
        '  FAIL a write to the project stops a sweep, whose removal is 409 with Retry-After and removes nothing',
        '  FAIL a removal of a blob the project lacks removes nothing else',
        '  FAIL a removal removes the blobs it names and no other, and says which',
      ],
    ],
    [
      'a server that counts every digest a chunk carries as a reference',
      { reply: (payload, body) => (payload.op === 'chunk' && 'refs' in body ? { ...body, refs: anyDigest(payload) } : body) },
      [
        "  FAIL references anywhere under an event's detail are counted, and elsewhere on an event not",
        '  FAIL a _blob with text "" or text null is not a reference',
        '  FAIL a _blob in pages, or elsewhere on an entry, is not a reference',
        '  FAIL a malformed _blob is not a reference',
      ],
    ],
  ]) {
    const p = await proxy(reference.base, hooks);
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'blobs') ?? [];
      check(`${label}: ${expected.length ? 'fails under "blobs"' : 'passes "blobs"'}`, () => assert.deepEqual(failing(section).map((line) => line.replace(/:.*$/, '')), expected));
      check(`${label}: and nowhere else`, () => assert.deepEqual(failing(result.lines), failing(section)));
    } finally {
      await p.close();
    }
  }
  {
    // Answers the empty blob with 200 and keeps none. On a server that has
    // stored it before, it would pass: the suite uploads it again each run,
    // and reads it back, as the download's body and with view=blob.
    const fresh = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events,blobs' },
      name: 'netcapture-verify-sections-',
    });
    const p = await proxy(fresh.base, {
      upload: (payload) => (payload.op === 'blob' && payload.digest === EMPTY ? [200, { ok: true, digest: payload.digest, bytes: payload.bytes }] : null),
    });
    try {
      const result = await run(p.base);
      const section = sectionOf(result.lines, 'blobs') ?? [];
      check('a server that answers a blob with 200 and keeps none: fails under "blobs", and nowhere else', () => {
        assert.deepEqual(failing(section).map((line) => line.replace(/:.*$/, '')), [
          '  FAIL a text blob uploads, and have then finds it',
          '  FAIL the download rehydrates content and postData, and keeps _blob',
          '  FAIL view=blob of the empty blob is 200 with no bytes',
        ]);
        assert.deepEqual(failing(result.lines), failing(section));
      });
    } finally {
      await p.close();
      await fresh.stop();
    }
  }
  /**
   * What a run leaves in a server's data directory: two blobs in the suite's
   * project, the empty one among them, and nothing else, the blobs of the
   * project of its own that it sweeps included.
   */
  const LEFT = KEPT_BLOBS.map((digest) => join('blobs', 'zzzz-verify', 'sha256', digest.slice(7, 9), digest.slice(7))).sort();
  check('a run leaves the empty blob, and one more', () => assert.ok(KEPT_BLOBS.length === 2 && KEPT_BLOBS.includes(EMPTY)));
  {
    // A server whose JSON parser writes U+FFFD for a lone surrogate, as Go's
    // encoding/json does when it decodes a string: it never sees one, and
    // stores the bytes it hashed, which hash to the digest it was sent.
    // Integrity holds, and it conforms.
    const lenient = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events,blobs' },
      name: 'netcapture-verify-sections-',
    });
    const p = await proxy(lenient.base, {
      upload: (payload) =>
        payload.op === 'blob' && typeof payload.text === 'string' && !payload.text.isWellFormed() ? { ...payload, text: payload.text.toWellFormed() } : null,
    });
    try {
      const result = await run(p.base);
      const left = (await readdir(lenient.dir, { recursive: true, withFileTypes: true })).filter((item) => item.isFile()).map((item) => relative(lenient.dir, join(item.parentPath, item.name)));
      check('a server whose parser writes U+FFFD for a lone surrogate passes, and is left no blob but the two every run leaves', () => {
        assert.deepEqual(failing(result.lines), []);
        assert.deepEqual(left.sort(), LEFT);
      });
    } finally {
      await p.close();
      await lenient.stop();
    }
  }
  {
    // A run against a server that conforms leaves two blobs, the same on
    // every run, in the suite's project, and nothing else: it sweeps only a
    // project of its own, and leaves that one with no blob.
    const fresh = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events,blobs' },
      name: 'netcapture-verify-sections-',
    });
    try {
      const directories = async () =>
        (await readdir(fresh.dir, { recursive: true, withFileTypes: true }))
          .filter((item) => item.isDirectory())
          .map((item) => relative(fresh.dir, join(item.parentPath, item.name)))
          .sort();
      const result = await run(fresh.base);
      const afterOne = await directories();
      const again = await run(fresh.base);
      const afterTwo = await directories();
      const left = (await readdir(fresh.dir, { recursive: true, withFileTypes: true })).filter((item) => item.isFile()).map((item) => relative(fresh.dir, join(item.parentPath, item.name)));
      check('a run against a server with every feature passes, and leaves no file in its data directory but those two blobs, after two runs as after one', () => {
        assert.deepEqual(failing(result.lines), []);
        assert.deepEqual(failing(again.lines), []);
        assert.ok(sectionOf(result.lines, 'blobs'), 'the blobs section ran');
        assert.deepEqual(left.sort(), LEFT);
      });
      check('... and no directory of the project of its own that it sweeps, so that a second run leaves the directories the first did', () => {
        assert.deepEqual(afterOne.filter((path) => path.includes('zzzz-verify-sweep')), []);
        assert.deepEqual(afterTwo, afterOne);
      });
    } finally {
      await fresh.stop();
    }
  }

  {
    // A server whose sweep, or whose walk and sweep, ignore the query's
    // project, as one that reads it from elsewhere or defaults it, works on
    // another project than the run's. A removal takes only the digests it
    // names, and the run names only those it made up: a blob a recording to
    // that project has uploaded and not yet referred to, uploaded just now
    // to acme-shop, is still there after the run.
    for (const [what, ignored] of [
      ['whose sweep ignores the project', ['DELETE']],
      ['whose walk and sweep ignore the project', ['GET', 'DELETE']],
    ]) {
      const fresh = await startReferenceServer({
        secret: SECRET,
        env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events,blobs' },
        name: 'netcapture-verify-sections-',
      });
      const recorded = `recorded just now ${what}`;
      const digest = `sha256:${createHash('sha256').update(recorded).digest('hex')}`;
      const ingest = (payload) =>
        fetch(`${fresh.base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET }, body: JSON.stringify({ captureId: 'live', project: 'acme-shop', ...payload }) }).then((res) => res.json());
      await ingest({ op: 'blob', digest, bytes: Buffer.byteLength(recorded), text: recorded });
      const named = [];
      const p = await proxy(fresh.base, {
        answer: async (method, url, raw) => {
          if (url.pathname !== '/api/captures' || url.searchParams.get('view') !== 'blobs' || !url.searchParams.has('project') || !ignored.includes(method)) return null;
          if (method === 'DELETE' && raw?.length) named.push(...(JSON.parse(raw.toString()).digests ?? []));
          url.searchParams.set('project', 'acme-shop');
          const res = await fetch(`${fresh.base}${url.pathname}${url.search}`, { method, headers: { 'x-netcapture-secret': SECRET }, ...(method === 'DELETE' && raw?.length ? { body: raw } : {}) });
          return [res.status, await res.json()];
        },
      });
      try {
        const result = await run(p.base);
        const { missing } = await ingest({ op: 'have', digests: [digest] });
        check(`a server ${what}: the run names no blob it did not make, so that a recording's blob in another project is kept`, () => {
          assert.ok(!named.includes(digest), JSON.stringify(named));
          assert.deepEqual(missing, []);
        });
        check(`a server ${what}: fails under "blobs"`, () => {
          const section = sectionOf(result.lines, 'blobs') ?? [];
          assert.ok(failing(section).length > 0, section.join('\n'));
        });
      } finally {
        await p.close();
        await fresh.stop();
      }
    }
  }

  // --- --assume ----------------------------------------------------------------
  check('--assume takes the names of the optional sections, and refuses others', () => {
    assert.deepEqual(parseAssume('policy'), ['policy']);
    assert.deepEqual(parseAssume(' chunks, policy ,events'), ['chunks', 'policy', 'events']);
    assert.deepEqual(parseAssume('blobs'), ['blobs']);
    assert.deepEqual(parseAssume(''), []);
    assert.throws(() => parseAssume('policy,acme.audit'), /acme\.audit/);
  });
  check('--assume without a value is refused, at the end of the command line or before another flag', () => {
    assert.equal(assumeArg(['http://127.0.0.1:8787']), '');
    assert.equal(assumeArg(['--assume', 'policy', 'http://127.0.0.1:8787']), 'policy');
    assert.throws(() => assumeArg(['http://127.0.0.1:8787', '--assume']), /--assume needs a value: policy, events, blobs, chunks/);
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
        assert.equal(
          conformanceLine(off.base, assumed.exercised),
          `${off.base} conforms to netcapture protocol 1 (features: policy (assumed); views: chunks, chunk; ui)`,
        );
      });
    } finally {
      await off.stop();
    }
  }
  {
    // Implements the events feature and does not list it.
    const off = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy' },
      name: 'netcapture-verify-sections-',
    });
    try {
      const assumed = await run(off.base, { assume: ['events'] });
      const section = sectionOf(assumed.lines, 'events') ?? [];
      check('--assume events runs the section against a server that does not list the feature, and says so', () =>
        assert.ok(section.some((line) => /assume events/.test(line) && !line.startsWith('  ok') && !line.startsWith('  FAIL')), section.join('\n')));
      check('--assume events: there, the checks that events are kept fail', () =>
        assert.ok(failing(section).some((line) => line.startsWith('  FAIL a chunk with events reports the count')), section.join('\n')));
      check('--assume events: the summary marks the feature as assumed', () =>
        assert.match(conformanceLine(off.base, assumed.exercised), /\(features: policy, events \(assumed\); views: chunks, chunk; ui\)$/));
    } finally {
      await off.stop();
    }
  }
  {
    // Implements the blobs feature and does not list it.
    const off = await startReferenceServer({
      secret: SECRET,
      env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000', NETCAPTURE_FEATURES: 'policy,events' },
      name: 'netcapture-verify-sections-',
    });
    try {
      const assumed = await run(off.base, { assume: ['blobs'] });
      const section = sectionOf(assumed.lines, 'blobs') ?? [];
      check('--assume blobs runs the section against a server that does not list the feature, and says so', () =>
        assert.ok(section.some((line) => /assume blobs/.test(line) && !line.startsWith('  ok') && !line.startsWith('  FAIL')), section.join('\n')));
      check('--assume blobs: there, have and the refs count fail, as ops and fields the server does not know', () => {
        assert.ok(failing(section).some((line) => line.startsWith('  FAIL have reports unknown digests as missing')), section.join('\n'));
        assert.ok(failing(section).some((line) => line.startsWith('  FAIL the chunk reply echoes refs')), section.join('\n'));
      });
      check('--assume blobs: the summary marks the feature as assumed', () =>
        assert.match(conformanceLine(off.base, assumed.exercised), /\(features: policy, events, blobs \(assumed\); views: chunks, chunk; ui\)$/));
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
          `${p.base} conforms to netcapture protocol 1 (features: policy, events, blobs; views: chunks, chunk (assumed); ui)`,
        ));
    } finally {
      await p.close();
    }
  }
  {
    const cli = await script(CLI, ['verify', '--assume', 'policy'], reference.base);
    check('netcapture verify --assume prints the summary with what it exercised', () => {
      assert.equal(cli.code, 0, cli.out.slice(-400));
      assert.match(cli.out, new RegExp(`All \\d+ checks passed\\. ${reference.base.replace(/[.]/g, '\\.')} conforms to netcapture protocol 1 \\(features: policy, events, blobs; views: chunks, chunk; ui\\)`));
    });
    const direct = await script(VERIFY, [reference.base, '--assume', 'chunks,policy,events,blobs']);
    check('node verify.mjs <url> --assume prints the same summary', () => {
      assert.equal(direct.code, 0, direct.out.slice(-400));
      assert.match(direct.out, /conforms to netcapture protocol 1 \(features: policy, events, blobs; views: chunks, chunk; ui\)/);
    });
    const bad = await script(VERIFY, [reference.base, '--assume', 'snapshots']);
    const badCli = await script(CLI, ['verify', '--assume', 'snapshots'], reference.base);
    check('an --assume name with no section is a usage error, before anything is sent', () => {
      assert.equal(bad.code, 2, bad.out);
      assert.match(bad.out, /--assume.*snapshots/s);
      assert.doesNotMatch(bad.out, /handshake/);
      assert.equal(badCli.code, 1, badCli.out);
      assert.match(badCli.out, /--assume.*snapshots/s);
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
        assert.match(out, /--assume needs a value: policy, events, blobs, chunks/, what);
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
