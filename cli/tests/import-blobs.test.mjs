// `netcapture import` to a server with the blobs feature: a body of 64 KB
// or more, a response's content or a request's postData, is uploaded once
// as a blob of the project and referred to from its entry, as a client
// stores it there, and a body the server has already is not uploaded again.
// Everything else goes as it is in the file, as it always goes to a server
// without the feature.
//
//   node cli/tests/import-blobs.test.mjs
//
// Against the reference server, with the feature and without, and through
// a proxy in front of it that makes the server misbehave in one way at a
// time: chunk replies without the `refs` count, as from a server whose
// operator has turned the feature off, `have` refused as an op it does not
// know, one blob refused, and the storage busy for a moment. Whatever
// happens, `get` gives back every body as the file had it. The CLI runs with
// the server and the secret in an otherwise empty environment, so it reads
// no .env file.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import { startReferenceServer } from '../../reference-server/tests/helpers.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the import before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const SECRET = 'test-secret';
const CLI = fileURLToPath(new URL('../netcapture.mjs', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'netcapture-import-blobs-'));

const sha = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
/** `size` bytes of JSON text, unique to `name`. */
const json = (name, size) => JSON.stringify({ name, pad: '' }).replace('""', `"${'x'.repeat(size - JSON.stringify({ name, pad: '' }).length)}"`);
const PNG = Buffer.alloc(80_000, 7);
PNG.write('\x89PNG', 0, 'latin1');

const BIG = json('big', 100_000);
const POSTED = json('posted', 70_000);
const REHYDRATED = json('rehydrated', 66_000);
const LONE = `${'y'.repeat(70_000)}\ud800`;
const NOT_CANONICAL = `${Buffer.alloc(70_000, 3).toString('base64')}\n`;
const ELSEWHERE = `sha256:${'ab'.repeat(32)}`;

const response = (content) => ({ status: 200, statusText: 'OK', headers: [], cookies: [], redirectURL: '', content });
const request = (n, postData) => ({ method: postData ? 'POST' : 'GET', url: `https://shop.example.com/assets/${n}`, headers: [], queryString: [], cookies: [], ...(postData ? { postData } : {}) });
const entry = (n, { content = { size: 2, mimeType: 'text/plain', text: 'hi' }, postData } = {}) => ({
  startedDateTime: new Date(Date.UTC(2026, 9, 28, 12, 0, n)).toISOString(),
  time: 5,
  request: request(n, postData),
  response: response(content),
  cache: {},
  timings: { send: 0, wait: 5, receive: 0 },
});

/** The file's entries: which become blobs, and which do not, by the comment beside each. */
const ENTRIES = [
  entry(0, { content: { size: BIG.length, mimeType: 'application/json', text: BIG } }), // a blob, as text
  entry(1, { content: { size: PNG.length, mimeType: 'image/png', encoding: 'base64', text: PNG.toString('base64') } }), // a blob, as data
  entry(2, { postData: { mimeType: 'application/json', text: POSTED } }), // a request body, a blob
  entry(3), // too small: inline
  entry(4, { content: { size: LONE.length, mimeType: 'text/plain', text: LONE } }), // not well-formed Unicode: inline
  entry(5, { content: { size: BIG.length, mimeType: 'application/json', text: BIG } }), // the same blob as entry 0
  entry(6, { content: { size: REHYDRATED.length, mimeType: 'application/json', text: REHYDRATED, _blob: { digest: ELSEWHERE, bytes: 66_000 } } }), // as a download gives it: a blob again, by its text's digest
  entry(7, { content: { size: 12, mimeType: 'text/css', _blob: { digest: ELSEWHERE, bytes: 12 }, _blobMissing: true } }), // a reference the download could not fill: stays one, without the marker
  entry(8, { content: { size: 70_000, mimeType: 'application/octet-stream', encoding: 'base64', text: NOT_CANONICAL } }), // base64 the server would write otherwise: inline
];
const EVENTS = [{ id: 'q7m2xa.1', kind: 'snapshot', t: 1789208121004.3, tab: 3, detail: { doc: { _blob: { digest: ELSEWHERE, bytes: 9 } } } }];
const BLOB_DIGESTS = [sha(BIG), sha(PNG), sha(POSTED), sha(REHYDRATED)];
const BLOB_BYTES = BIG.length + PNG.length + POSTED.length + REHYDRATED.length;

const file = join(dir, 'walkthrough.har');
await writeFile(file, JSON.stringify({ log: { version: '1.2', creator: { name: 'netcapture', version: '1.0.1' }, pages: [], entries: ENTRIES, _events: EVENTS } }));

/** The CLI's exit code, stdout and stderr, importing `file` to `base`. */
const runImport = async (base, project, harFile = file) => {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [CLI, 'import', harFile, '--project', project], {
      env: { PATH: process.env.PATH, XDG_CACHE_HOME: join(dir, 'cache'), NETCAPTURE_URL: base, NETCAPTURE_SECRET: SECRET },
      timeout: 120_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
};
const idOf = (result) => /^(\S+)\s+\[/m.exec(result.stdout.split('\n').at(-2) ?? '')?.[1];
const headers = { 'x-netcapture-secret': SECRET };
const read = async (base, path) => (await fetch(`${base}${path}`, { headers })).json();
/** The stored entries of a capture, every chunk's in order, as stored. */
async function stored(base, project, id) {
  const { chunks } = await read(base, `/api/captures/${id}?project=${project}&view=chunks`);
  const entries = [];
  for (const { seq } of chunks) entries.push(...(await read(base, `/api/captures/${id}?project=${project}&view=chunk&seq=${seq}`)).entries);
  return entries;
}
const download = (base, project, id) => read(base, `/api/captures/${id}?project=${project}`);
const missing = async (base, project, digests) =>
  (await (await fetch(`${base}/api/ingest`, { method: 'POST', headers, body: JSON.stringify({ op: 'have', captureId: 'check', project, digests }) })).json()).missing;
/** Every body of a download's entries, as the file had them: text, or the marker of a reference that stays one. */
const bodies = (entries) => entries.map((e) => [e.response?.content?.text ?? (e.response?.content?._blob ? 'ref' : null), e.request?.postData?.text ?? null]);
const FILE_BODIES = bodies(ENTRIES);

/**
 * A proxy in front of `target` that records each upload's op, and lets
 * `hook(payload)` answer one itself with [status, headers, body], or
 * `reply(payload, body)` rewrite the server's reply.
 */
async function proxy(target, { hook, reply } = {}) {
  const ops = [];
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const raw = Buffer.concat(pieces);
    let payload = null;
    if (req.method === 'POST') {
      try {
        payload = JSON.parse((req.headers['x-netcapture-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString('utf8'));
      } catch {
        /* passed on as it is */
      }
      if (payload) ops.push(payload.op === 'blob' ? `blob ${payload.digest}` : payload.op === 'chunk' ? `chunk ${payload.seq}` : payload.op);
    }
    const own = payload && hook?.(payload);
    if (own) {
      const [status, extra, body] = own;
      res.writeHead(status, { 'content-type': 'application/json', ...extra });
      return res.end(JSON.stringify(body));
    }
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: Object.fromEntries(['x-netcapture-secret', 'x-netcapture-encoding', 'x-netcapture-protocol'].filter((n) => req.headers[n]).map((n) => [n, req.headers[n]])),
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw,
    });
    let body = Buffer.from(await upstream.arrayBuffer());
    if (reply && payload && upstream.ok) body = Buffer.from(JSON.stringify(reply(payload, JSON.parse(body.toString('utf8')))));
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(body);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    ops,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

const withBlobs = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' }, name: 'netcapture-import-blobs-' });
const withoutBlobs = await startReferenceServer({ secret: SECRET, name: 'netcapture-import-blobs-' });
try {
  // --- a server with the feature ------------------------------------------------------
  {
    const p = await proxy(withBlobs.base);
    const first = await runImport(p.base, 'acme-shop');
    const id = idOf(first);
    const rows = await stored(withBlobs.base, 'acme-shop', id);
    const har = await download(withBlobs.base, 'acme-shop', id);
    const left = await missing(withBlobs.base, 'acme-shop', BLOB_DIGESTS);
    const events = (await read(withBlobs.base, `/api/captures/${id}?project=acme-shop&view=event&n=0`)).event;
    check('import says how many bodies it stored as blobs, and their size', () => {
      assert.equal(first.code, 0, first.stderr);
      assert.match(first.stdout, /\n {2}4 bodies as blobs \(308\.6K; 0 already stored\)\n\S+ {2}\[acme-shop\] {2}9 requests {2}1 events\n$/);
    });
    check('it asks have which of them the project lacks, uploads each once, then sends the chunk', () => {
      const blobOps = p.ops.filter((op) => op.startsWith('blob '));
      assert.deepEqual(blobOps.sort(), BLOB_DIGESTS.map((d) => `blob ${d}`).sort());
      assert.ok(p.ops.indexOf('have') < p.ops.indexOf('chunk 1') && p.ops.lastIndexOf('blob ' + BLOB_DIGESTS[0]) < p.ops.indexOf('chunk 1'), p.ops.join(', '));
      assert.deepEqual(left, []);
    });
    check('a body of 64 KB or more is stored as a reference, its _blob the digest of its bytes, as text or as base64 data, with no text', () => {
      assert.deepEqual(rows[0].response.content, { size: BIG.length, mimeType: 'application/json', _blob: { digest: sha(BIG), bytes: BIG.length } });
      assert.deepEqual(rows[1].response.content, { size: PNG.length, mimeType: 'image/png', encoding: 'base64', _blob: { digest: sha(PNG), bytes: PNG.length } });
      assert.deepEqual(rows[2].request.postData, { mimeType: 'application/json', _blob: { digest: sha(POSTED), bytes: POSTED.length } });
      assert.deepEqual(rows[5].response.content._blob, { digest: sha(BIG), bytes: BIG.length });
    });
    check("a body as a download gives it, text beside a _blob, is a reference again, by its text's digest", () =>
      assert.deepEqual(rows[6].response.content, { size: REHYDRATED.length, mimeType: 'application/json', _blob: { digest: sha(REHYDRATED), bytes: REHYDRATED.length } }));
    check('a reference the file holds stays one, without the _blobMissing a read wrote', () =>
      assert.deepEqual(rows[7].response.content, { size: 12, mimeType: 'text/css', _blob: { digest: ELSEWHERE, bytes: 12 } }));
    check('a small body, text that is not well-formed Unicode, and base64 the server would write otherwise stay as they are', () => {
      for (const n of [3, 4, 8]) assert.deepEqual(rows[n], ENTRIES[n], `entry ${n}`);
    });
    check("the events go as they are, a reference under an event's detail included", () => assert.deepEqual(events, EVENTS[0]));
    check('get gives back every body as the file had it', () => assert.deepEqual(bodies(har.log.entries), FILE_BODIES));

    const again = await runImport(p.base, 'acme-shop');
    const uploadsAgain = p.ops.slice(p.ops.lastIndexOf('start')).filter((op) => op.startsWith('blob '));
    check('imported again to the project, the file uploads no blob: the project has them', () => {
      assert.match(again.stdout, /\n {2}4 bodies as blobs \(308\.6K; 4 already stored\)\n/);
      assert.deepEqual(uploadsAgain, []);
    });
    await p.close();
  }

  // --- a server without the feature ------------------------------------------------------
  {
    const plain = await runImport(withoutBlobs.base, 'acme-shop');
    const rows = await stored(withoutBlobs.base, 'acme-shop', idOf(plain));
    check('to a server without the feature, every entry goes as the file has it, and nothing is said of blobs', () => {
      assert.equal(plain.code, 0, plain.stderr);
      assert.doesNotMatch(plain.stdout, /blobs/);
      assert.deepEqual(rows, ENTRIES);
    });
  }

  // --- servers that misbehave --------------------------------------------------------------
  {
    // A server that stopped counting references after the handshake, as one
    // whose operator has turned the feature off: the chunk is sent again
    // with its bodies inline, and no more blobs are used.
    const p = await proxy(withBlobs.base, { reply: (payload, body) => (payload.op === 'chunk' ? { ...body, refs: undefined } : body) });
    const result = await runImport(p.base, 'no-refs');
    const id = idOf(result);
    const rows = await stored(withBlobs.base, 'no-refs', id);
    check('chunk replies without a refs count: import warns, and sends the chunk again with its bodies inline', () => {
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /warning: the server did not count the blobs chunk 1 refers to/);
      assert.deepEqual(p.ops.filter((op) => op === 'chunk 1').length, 2);
      assert.deepEqual(bodies(rows), FILE_BODIES);
      assert.ok(!rows.some((e) => e.response?.content?._blob && !e.response.content.text && e.response.content.size !== 12), 'no reference but the one the file had');
    });
    await p.close();
  }
  {
    const p = await proxy(withBlobs.base, { hook: (payload) => (payload.op === 'have' ? [400, {}, { error: 'unknown op' }] : null) });
    const result = await runImport(p.base, 'no-have');
    const rows = await stored(withBlobs.base, 'no-have', idOf(result));
    check('have refused as an unknown op: import says so, uploads no blob, and sends every body inline', () => {
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /note: the server does not take blobs \(have: 400\), so every body is uploaded inline/);
      assert.ok(!p.ops.some((op) => op.startsWith('blob ')), p.ops.join(', '));
      assert.deepEqual(bodies(rows), FILE_BODIES);
    });
    await p.close();
  }
  {
    const p = await proxy(withBlobs.base, { hook: (payload) => (payload.op === 'blob' && payload.digest === sha(PNG) ? [400, {}, { error: 'digest mismatch' }] : null) });
    const result = await runImport(p.base, 'one-refused');
    const rows = await stored(withBlobs.base, 'one-refused', idOf(result));
    check('a blob the server refuses is sent inline, and the others as references', () => {
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /\n {2}3 bodies as blobs /);
      assert.equal(rows[1].response.content.text, PNG.toString('base64'));
      assert.ok(rows[0].response.content._blob && !('text' in rows[0].response.content));
    });
    await p.close();
  }
  {
    let refused = 0;
    const p = await proxy(withBlobs.base, {
      hook: (payload) => (payload.op === 'blob' && refused++ === 0 ? [503, { 'retry-after': '1' }, { error: 'storage is busy', retryAfter: 1 }] : null),
    });
    const result = await runImport(p.base, 'busy');
    const har = await download(withBlobs.base, 'busy', idOf(result));
    check('a request the storage is too busy for is sent again once it says to', () => {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(p.ops.filter((op) => op.startsWith('blob ')).length, 5);
      assert.deepEqual(bodies(har.log.entries), FILE_BODIES);
    });
    await p.close();
  }
  {
    // A body whose blob op would not fit the server's limit, less 64 KB for
    // the rest of a request, stays inline, and goes in a chunk it fits.
    const small = await startReferenceServer({ secret: SECRET, env: { NETCAPTURE_FEATURES: 'policy,events,blobs', NETCAPTURE_MAX_CHUNK_BYTES: '300000' }, name: 'netcapture-import-blobs-' });
    try {
      const LARGE = json('large', 240_000);
      const largeFile = join(dir, 'large.har');
      await writeFile(largeFile, JSON.stringify({ log: { version: '1.2', creator: { name: 'netcapture', version: '1.0.1' }, pages: [], entries: [entry(0, { content: { size: LARGE.length, mimeType: 'application/json', text: LARGE } }), ENTRIES[0]] } }));
      const result = await runImport(small.base, 'acme-shop', largeFile);
      const rows = await stored(small.base, 'acme-shop', idOf(result));
      check('a body whose blob would not fit the server limit, less 64 KB, stays inline', () => {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(rows[0].response.content.text, LARGE);
        assert.deepEqual(rows[1].response.content._blob, { digest: sha(BIG), bytes: BIG.length });
        assert.match(result.stdout, /\n {2}1 body as a blob /);
      });
    } finally {
      await small.stop();
    }
  }
  {
    // A HAR from another tool can mark a base64 body either way: `encoding`
    // on a request's postData, `_encoding` on a response's content. The
    // servers take either, on either, for base64 (docs/protocol.md, Reads),
    // so the import does too: the blob holds the decoded bytes, and a
    // download gives back the file's text, not base64 of it.
    const DATA = Buffer.alloc(70_000, 5);
    DATA.write('posted as base64', 0, 'latin1');
    const SHOWN = Buffer.alloc(75_000, 9);
    SHOWN.write('shown as base64', 0, 'latin1');
    const marked = [
      entry(0, { postData: { mimeType: 'application/octet-stream', encoding: 'base64', text: DATA.toString('base64') } }),
      entry(1, { content: { size: SHOWN.length, mimeType: 'application/octet-stream', _encoding: 'base64', text: SHOWN.toString('base64') } }),
    ];
    const markedFile = join(dir, 'marked.har');
    await writeFile(markedFile, JSON.stringify({ log: { version: '1.2', creator: { name: 'other-tool', version: '1' }, pages: [], entries: marked } }));
    const result = await runImport(withBlobs.base, 'blog', markedFile);
    const id = idOf(result);
    const rows = await stored(withBlobs.base, 'blog', id);
    const har = await download(withBlobs.base, 'blog', id);
    check("a body marked base64 by the other member, a postData's encoding or a content's _encoding, is a blob of the bytes it decodes to", () => {
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(rows[0].request.postData._blob, { digest: sha(DATA), bytes: DATA.length });
      assert.deepEqual(rows[1].response.content._blob, { digest: sha(SHOWN), bytes: SHOWN.length });
    });
    check('... and get gives back its text as the file had it', () => assert.deepEqual(bodies(har.log.entries), bodies(marked)));
  }
} finally {
  await withBlobs.stop();
  await withoutBlobs.stop();
  await rm(dir, { recursive: true, force: true });
}

console.log('import with blobs');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
