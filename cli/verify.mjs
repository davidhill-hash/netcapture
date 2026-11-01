#!/usr/bin/env node
// The netcapture protocol conformance suite.
//
//   netcapture verify                      # the configured server
//   netcapture verify http://localhost:8787
//   netcapture verify http://localhost:8787 --assume policy,events
//
// This file has no dependencies and runs on its own, so a server can be checked
// without the rest of the repository:
//
//   NETCAPTURE_SECRET=… node verify.mjs http://localhost:8787 [--assume policy,events,blobs,chunks]
//
// Every assertion here is something docs/protocol.md requires and the recorder
// depends on, so a server that passes can be used by the extension.
//
// The run behaves like the recorder: handshake, start, two gzipped chunks, a
// repeated chunk to show retries do not duplicate entries, finish. It then
// reads the capture back through every view, checks that projects stay
// separate, and deletes what it created. The captures it makes are named
// `zzzz-verify…` and are removed before it returns, and on a server with
// the blobs feature it stores two blobs, the empty one and a short text
// that names it (KEPT_BLOBS), in the project zzzz-verify, the same on every
// run. It sweeps only a project of the run's own, which it leaves with no
// blob: a sweep of zzzz-verify could remove another run's blob between its
// upload and the chunk that refers to it. A sweep removes only the digests a
// client names, and the only digests it names are those it made up for the
// run, so that even a server whose sweep reaches another project removes
// nothing of a recording's.
// It is safe to run against production. It exits non-zero if any check
// fails.
//
// A section for an optional view or feature runs only when the handshake
// advertises it, and is otherwise reported as skipped: a server need not
// offer it, and clients check the handshake before they use it. --assume
// runs such a section all the same, so that a server can be checked before
// it advertises what it is building. The summary names what was exercised.
//
// The checks under "v1 clarifications" test requirements the protocol made
// explicit after servers were found not to meet them. They are safe to run
// against a server that still does not: see that section. The checks under
// "unrecognised fields" test a rule of version 1 that earlier versions of
// this suite did not: that a server ignores fields it does not recognise.
//
// The application's snapshot viewer, /view-token and /view, is no part of the
// protocol, which is all this suite checks: it never requests them, and a
// server need not have them. The reference server has neither. Of the
// viewer, the suite sees only the handshake's optional viewOrigin, which
// must be an origin when it is there, as a client records nothing on it.

import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const PROTOCOL_VERSION = 1;

/** Whether `value` is an http(s) origin written as one: `scheme://host[:port]`, with nothing after it. */
function isOrigin(value) {
  try {
    return typeof value === 'string' && /^https?:\/\//.test(value) && new URL(value).origin === value;
  } catch {
    return false;
  }
}

/** Named so anything a run leaves behind is identifiable, and sorts last in listings. */
const ID = 'zzzz-verify-delete-me';
const PROJECT = 'zzzz-verify';
const OTHER_PROJECT = 'zzzz-verify-other';
const OTHER_ID = 'zzzz-verify-other-delete-me';
/** Started with no project at all, to prove it lands in "default". */
const DEFAULT_ID = 'zzzz-verify-default-delete-me';
/** Never started: finishing it has to be a 404. */
const GHOST_ID = 'zzzz-verify-never-started';
/** Started with a policy, for the policy feature. */
const POLICY_ID = 'zzzz-verify-policy-delete-me';
/** Started with policies a server drops. */
const POLICY_DROPPED_ID = 'zzzz-verify-policy-dropped-delete-me';
/** Sent chunks with events, for the events feature, in PROJECT and, with one event of its own, in OTHER_PROJECT. */
const EVENTS_ID = 'zzzz-verify-events-delete-me';
/** In every event's detail, so that a detail that reaches a row shows. */
const DETAIL_MARKER = 'zzzz-verify-event-detail';
/** Sent chunks that refer to blobs no one uploads, for the blobs feature; its blob ops name it too, and need no capture. */
const BLOBS_ID = 'zzzz-verify-blobs-delete-me';
/** A capture whose chunk refers to a blob, in the project of its own the blobs section sweeps. */
const SWEPT_ID = 'zzzz-verify-sweep-delete-me';
/** A capture whose chunk comes in the middle of a sweep there, and refers to a blob the sweep is about to remove. */
const DURING_ID = 'zzzz-verify-sweep-during-delete-me';
/**
 * The digest of no bytes: one of the two blobs the blobs section uploads, to
 * PROJECT, where a server with the feature keeps them. The suite does not
 * sweep PROJECT; this blob holds no data, and every run stores it at one
 * address.
 */
const EMPTY_DIGEST = 'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
/**
 * The other: text the reads put back, search and serve, the same on every
 * run, so that runs leave it at one address too. It names the suite, and
 * holds a word that nothing else the suite sends does, for the search.
 */
const READ_BLOB = 'zzzz-verify: a body stored once and read back, zzzzverifyneedle, café';
const READ_NEEDLE = 'zzzzverifyneedle';
/** The digests of the blobs a run leaves on a server with the feature, in the project zzzz-verify. */
export const KEPT_BLOBS = [EMPTY_DIGEST, `sha256:${createHash('sha256').update(READ_BLOB).digest('hex')}`];
/** Started and sent a chunk with fields no version of the protocol defines. */
const FIELDS_ID = 'zzzz-verify-fields-delete-me';
/** In those fields, so that one that reaches the index shows. */
const FIELD_MARKER = 'zzzz-verify-unrecognised-field';
/** Never stored anywhere: read with a project of "..", which has to be refused. */
const PROBE_ID = 'zzzz-verify-probe';
/** Never stored anywhere either, as an id or a project, and unique to the run, so that no server holds it. */
const DOTS_ID = `zzzz-verify-dots-${randomUUID().slice(0, 8)}`;

const entry = (n, url, status, body) => ({
  pageref: 'page_1',
  startedDateTime: new Date(1756000000000 + n * 1000).toISOString(),
  time: 12 + n,
  request: {
    method: n % 2 ? 'POST' : 'GET',
    url,
    headers: [{ name: 'cookie', value: 'session=abc' }],
    queryString: [],
    cookies: [],
    postData: n % 2 ? { mimeType: 'application/json', text: `{"n":${n}}` } : undefined,
  },
  response: {
    status,
    statusText: 'OK',
    headers: [],
    cookies: [],
    content: { size: body.length, mimeType: 'application/json', text: body },
    redirectURL: '',
    bodySize: body.length,
  },
  cache: {},
  timings: { blocked: -1, dns: 1, connect: 2, ssl: -1, send: 1, wait: 8, receive: 1 },
  _resourceType: 'XHR',
  _tabId: 7,
});

/**
 * A value as JSON with every object's members in sorted order, so that two
 * values compare equal whatever order a server stored their members in.
 */
const canonical = (value) =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
const sameJson = (a, b) => canonical(a) === canonical(b);

/**
 * The optional sections --assume can run, by the name it takes: a feature,
 * or `chunks` for the chunk views.
 */
const ASSUMABLE = ['policy', 'events', 'blobs', 'chunks'];

/**
 * The names an --assume value lists, comma separated. Throws for a name
 * this suite has no section for, so that a typo is not a section silently
 * not run.
 */
export function parseAssume(text) {
  const names = String(text ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const unknown = names.filter((name) => !ASSUMABLE.includes(name));
  if (unknown.length) {
    throw new Error(`--assume takes ${ASSUMABLE.join(' or ')}; this suite has no checks for ${unknown.join(', ')}`);
  }
  return [...new Set(names)];
}

/**
 * The value of --assume in `args`, a command line's arguments, or '' when the
 * flag is absent. Throws when the flag has no value, being the last argument
 * or followed by another flag: a run without the section it was meant to run
 * would otherwise pass. Both entry points, this file and `netcapture verify`,
 * read the flag with it.
 */
export function assumeArg(args) {
  const at = args.indexOf('--assume');
  if (at === -1) return '';
  const value = args[at + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--assume needs a value: ${ASSUMABLE.join(', ')}`);
  return value;
}

/**
 * The last line of a run that passed: the server, and what the run
 * exercised beyond what every server implements (`exercised` as verify()
 * returns it).
 */
export function conformanceLine(target, exercised) {
  const unit = ({ names, assumed }) => `${names.join(', ')}${assumed ? ' (assumed)' : ''}`;
  const parts = [`features: ${exercised.features.length ? exercised.features.map(unit).join(', ') : 'none'}`];
  if (exercised.views.length) parts.push(`views: ${exercised.views.map(unit).join(', ')}`);
  if (exercised.ui) parts.push('ui');
  return `${target.replace(/\/+$/, '')} conforms to netcapture protocol ${PROTOCOL_VERSION} (${parts.join('; ')})`;
}

const page = (onLoad) => ({
  id: 'page_1',
  startedDateTime: new Date().toISOString(),
  title: 'https://example.test/',
  pageTimings: { onLoad },
  _tabId: 7,
});

/**
 * Run the whole suite against one server.
 *
 * Returns { checks, failures, capabilities, exercised } instead of exiting, so
 * a caller can run it against several servers, or from a test, without owning
 * the process. `assume` lists optional sections to run even when the server
 * does not advertise them (see parseAssume).
 */
export async function verify({ base, secret, log = console.log, assume = [] }) {
  const BASE = base.replace(/\/+$/, '');
  const failures = [];
  let checks = 0;

  const ok = (name, cond, extra = '') => {
    checks += 1;
    log(`${cond ? '  ok  ' : '  FAIL'} ${name}${cond ? '' : `: ${extra}`}`);
    if (!cond) failures.push(name);
  };
  const section = (name) => log(`\n${name}`);

  const post = async (payload, { gzip = true, key = secret } = {}) => {
    const headers = {
      'content-type': gzip ? 'application/octet-stream' : 'application/json',
      'x-netcapture-secret': key,
      'x-netcapture-protocol': String(PROTOCOL_VERSION),
    };
    if (gzip) headers['x-netcapture-encoding'] = 'gzip';
    const res = await fetch(`${BASE}/api/ingest`, {
      method: 'POST',
      headers,
      body: gzip ? gzipSync(JSON.stringify(payload)) : JSON.stringify(payload),
    });
    return [res.status, await res.json().catch(() => ({})), res];
  };

  const api = async (path) => {
    const res = await fetch(`${BASE}${path}`, { headers: { 'x-netcapture-secret': secret } });
    const isJson = res.headers.get('content-type')?.includes('json');
    return [res, isJson ? await res.json() : await res.text()];
  };

  const CAP = `/api/captures/${ID}?project=${PROJECT}`;
  /**
   * The project the blobs section sweeps, unique to the run, so that no
   * client and no other run writes to it: a sweep removes only what this
   * run uploaded, and leaves it no blob.
   */
  const SWEPT = `zzzz-verify-sweep-${randomUUID().slice(0, 8)}`;
  /** The blobs the blobs section uploaded to SWEPT: all the cleanup may name. */
  const sweptDigests = [];
  /**
   * One request of a sweep of SWEPT: `query` after the project, and a
   * removal's body, if it has one. A 503 with Retry-After is waited out, as a
   * client does: a server can ask a removal to wait for what was under way
   * when the sweep began.
   */
  const sweeping = async (query, body) => {
    for (let tries = 1; ; tries++) {
      const res = await fetch(`${BASE}/api/captures?view=blobs&project=${SWEPT}${query}`, {
        method: 'DELETE',
        headers: { 'x-netcapture-secret': secret, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const wait = Number(res.headers.get('retry-after'));
      if (res.status !== 503 || !Number.isSafeInteger(wait) || wait < 1 || tries === 4) return [res, await res.json().catch(() => ({}))];
      await new Promise((done) => setTimeout(done, Math.min(wait, 90) * 1000));
    }
  };

  /**
   * Every page of a walk of view=blobs, `query` after the view: the pages, and
   * the answer that ended it, the last page's or the first that was no page.
   * A server whose cursors never end stops at 1,000.
   */
  const walk = async (query) => {
    const pages = [];
    for (;;) {
      const cursor = pages.at(-1)?.cursor;
      const [res, body] = await api(`/api/captures?view=blobs${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (res.status !== 200 || typeof body !== 'object' || body === null) return { res, body, pages };
      pages.push(body);
      if (typeof body.cursor !== 'string' || pages.length >= 1000) return { res, body, pages };
    }
  };
  /** What the last page of a whole walk of a sweep of SWEPT says, which its removals send back. */
  const walkedBy = async (id) => (await walk(`&project=${SWEPT}&sweep=${encodeURIComponent(id)}`)).body?.walked;

  // The entries of the main capture's first two chunks, as sent, for the
  // sections that read them back as stored.
  const SEQ1 = [
    entry(0, 'https://app.example.test/orders', 200, '{"orders":[]}'),
    entry(1, 'https://api.example.test/v1/checkout', 201, '{"paid":true,"order":"412"}'),
  ];
  const SEQ2 = [entry(2, 'https://cdn.example.test/app.js', 200, 'console.log(1)')];

  /** What the run exercised beyond what every server implements, for the summary. */
  const exercised = { features: [], views: [], ui: false };

  /**
   * Whether a section for an optional view or feature runs: when the
   * handshake advertises it, or --assume names it. A section that does not
   * run says so, and one that runs only because of --assume says that.
   * `counts` is where the summary records it: { features: [...] } or
   * { views: [...] }.
   */
  const runs = (title, advertised, name, counts) => {
    if (!advertised && !assume.includes(name)) {
      log(`\nskip  ${title}: not advertised`);
      return false;
    }
    section(title);
    if (!advertised) log(`       not advertised; run because of --assume ${name}`);
    for (const [kind, names] of Object.entries(counts)) exercised[kind].push({ names, assumed: !advertised });
    return true;
  };
  const views = () => (Array.isArray(caps?.views) ? caps.views : []);
  const features = () => (Array.isArray(caps?.features) ? caps.features : []);
  /**
   * Captures the optional sections started, for the cleanup to delete and
   * check: by id in PROJECT, and as `project/id` in another project.
   */
  const made = new Set();

  // A non-conforming server can make a section throw (for example by omitting
  // a field the next check reads). Each section is guarded so that the run
  // continues and the cleanup section always executes.
  const guarded = async (run) => {
    try {
      await run();
    } catch (err) {
      ok('the section completed without an exception', false, String(err?.message || err));
    }
  };

  const hasProtocolHeader = (res) => res.headers.get('x-netcapture-protocol') === String(PROTOCOL_VERSION);
  const isJson = (res) => (res.headers.get('content-type') || '').includes('application/json');

  // --- 1. the handshake -----------------------------------------------------
  //
  // A client reads maxChunkBytes from here before its first upload, which is
  // how a self-hosted server accepts bodies above a host's request cap.
  let caps = null;
  await guarded(async () => {
    section('handshake');
    const res = await fetch(`${BASE}/api/ingest`);
    ok('GET /api/ingest returns 200', res.ok, `${res.status} ${res.statusText}`);
    caps = await res.json().catch(() => null);
    ok('the response body is JSON', Boolean(caps), 'body was not JSON');
    ok('protocol is 1', caps?.protocol === PROTOCOL_VERSION, `protocol ${caps?.protocol}`);
    ok('maxChunkBytes is a positive number', Number(caps?.maxChunkBytes) > 0, caps?.maxChunkBytes);
    ok('encodings includes gzip', (caps?.encodings || []).includes('gzip'), JSON.stringify(caps?.encodings));
    ok(
      'views includes index, entry and search',
      ['index', 'entry', 'search'].every((v) => (caps?.views || []).includes(v)),
      JSON.stringify(caps?.views),
    );
    ok(
      'the response carries x-netcapture-protocol',
      res.headers.get('x-netcapture-protocol') === String(PROTOCOL_VERSION),
      res.headers.get('x-netcapture-protocol'),
    );
    ok(
      'ui, when present, is a path on this server',
      caps?.ui === undefined || (typeof caps.ui === 'string' && /^\/[^/]/.test(caps.ui)),
      JSON.stringify(caps?.ui),
    );
    ok(
      'viewOrigin, when present, is an http(s) origin',
      caps?.viewOrigin === undefined || isOrigin(caps.viewOrigin),
      JSON.stringify(caps?.viewOrigin),
    );
    // Absent means no optional features, as on every server of 1.0.
    ok(
      'features, when present, is an array of strings',
      caps?.features === undefined || (Array.isArray(caps.features) && caps.features.every((f) => typeof f === 'string')),
      JSON.stringify(caps?.features),
    );
    // A client finds the views of a feature in `views`, as any other view.
    ok(
      'views includes events and event when features includes events',
      !features().includes('events') || (views().includes('events') && views().includes('event')),
      JSON.stringify(caps?.views),
    );
    ok(
      'views includes blob and blobs when features includes blobs',
      !features().includes('blobs') || (views().includes('blob') && views().includes('blobs')),
      JSON.stringify(caps?.views),
    );
    if (caps) {
      log(`       ${caps.server ?? '?'} · storage: ${caps.storage ?? '?'} · features: ${features().length ? features().join(', ') : 'none'}`);
    }
  });

  // --- 2. access control ----------------------------------------------------
  await guarded(async () => {
    section('access');
    const res = await fetch(`${BASE}/api/captures`);
    ok('a request without a secret returns 401', res.status === 401, res.status);
    const bad = await fetch(`${BASE}/api/captures`, { headers: { 'x-netcapture-secret': 'x'.repeat(secret.length) } });
    ok('an incorrect secret of the correct length returns 401', bad.status === 401, bad.status);
    const short = await fetch(`${BASE}/api/captures`, { headers: { 'x-netcapture-secret': 'x' } });
    ok('an incorrect secret of a different length returns 401', short.status === 401, short.status);
    const [status] = await post({ op: 'start', captureId: ID, project: PROJECT }, { key: 'nope' });
    ok('POST /api/ingest with an incorrect secret returns 401', status === 401, status);
    const byHeader = await fetch(`${BASE}/api/captures?limit=1`, { headers: { 'x-netcapture-secret': secret } });
    ok('the secret is accepted in the x-netcapture-secret header', byHeader.status === 200, byHeader.status);
    // A placeholder value is sent, not the real secret, so that the secret is
    // never written to an access log. Any 401 here shows the parameter is not a
    // credential the server consults.
    const byQuery = await fetch(`${BASE}/api/captures?key=${'x'.repeat(secret.length)}&secret=${'x'.repeat(secret.length)}`);
    ok('query string parameters are not accepted as credentials', byQuery.status === 401, byQuery.status);

    // An error is still a netcapture response: the protocol header, a JSON body
    // and a readable `error`. This is how a client distinguishes a wrong secret
    // from a server that does not implement netcapture.
    section('errors');
    const denied = await fetch(`${BASE}/api/captures`);
    const body = await denied.json().catch(() => null);
    ok('error responses carry x-netcapture-protocol', hasProtocolHeader(denied), denied.headers.get('x-netcapture-protocol'));
    ok('error responses are application/json', isJson(denied), denied.headers.get('content-type'));
    ok('error bodies have a string "error" field', typeof body?.error === 'string', JSON.stringify(body));
  });

  // --- 3. record ------------------------------------------------------------
  await guarded(async () => {
    section('ingest');
    // Before anything exists: finishing a capture that was never started fails.
    const [ghost] = await post({ op: 'finish', captureId: GHOST_ID, project: PROJECT, entries: 0, chunks: 0 });
    ok('finish for an unknown capture returns 404', ghost === 404, ghost);

    const [s, sBody] = await post({
      op: 'start',
      captureId: ID,
      project: PROJECT,
      label: 'verify',
      startedAt: new Date().toISOString(),
      userAgent: 'node',
      scope: 'all-tabs',
      bodies: 'text',
    });
    ok('start returns 200', s === 200, s);
    ok(
      'start returns the metadata with status "recording"',
      sBody.capture?.id === ID && sBody.capture?.project === PROJECT && sBody.capture?.status === 'recording',
      JSON.stringify(sBody),
    );

    const [c1, c1Body] = await post({
      op: 'chunk',
      captureId: ID,
      project: PROJECT,
      seq: 1,
      entries: SEQ1,
      pages: [page(900)],
    });
    ok('chunk 1 returns 200', c1 === 200, c1);
    ok('the chunk response reports seq and the number of entries', c1Body.seq === 1 && c1Body.entries === 2, JSON.stringify(c1Body));

    const [c2] = await post({
      op: 'chunk',
      captureId: ID,
      project: PROJECT,
      seq: 2,
      entries: SEQ2,
      pages: [page(1200)],
    });
    ok('chunk 2 returns 200', c2 === 200, c2);

    // The property the recorder's retry behaviour depends on: re-sending a seq
    // overwrites it rather than appending.
    const [c2again] = await post({
      op: 'chunk',
      captureId: ID,
      project: PROJECT,
      seq: 2,
      entries: SEQ2,
      pages: [],
    });
    ok('a repeated chunk returns 200', c2again === 200, c2again);

    // A client that cannot gzip must still be able to upload.
    const [plain] = await post(
      { op: 'chunk', captureId: ID, project: PROJECT, seq: 3, entries: [], pages: [] },
      { gzip: false },
    );
    ok('an uncompressed body is accepted', plain === 200, plain);

    const [badSeq] = await post({ op: 'chunk', captureId: ID, project: PROJECT, seq: 0, entries: [] });
    ok('seq 0 returns 400', badSeq === 400, badSeq);
    const [badOp] = await post({ op: 'nonsense', captureId: ID, project: PROJECT });
    ok('an unknown op returns 400', badOp === 400, badOp);
    const [badName] = await post({ op: 'start', captureId: '../../etc/passwd', project: PROJECT });
    ok('a captureId containing a path returns 400', badName === 400, badName);
    const [badProject] = await post({ op: 'start', captureId: ID, project: '../elsewhere' });
    ok('a project containing a path returns 400', badProject === 400, badProject);

    // The limit applies to the decompressed body. This one is a few KB on the
    // wire and one byte over the limit once decompressed, so a server that
    // checks Content-Length accepts it. Skipped when the limit is too large to
    // build a body for.
    const max = Number(caps?.maxChunkBytes) || 0;
    if (max > 0 && max <= 128_000_000) {
      const [big, bigBody] = await post({
        op: 'chunk',
        captureId: ID,
        project: PROJECT,
        seq: 9,
        entries: [{ padding: 'a'.repeat(max + 1) }],
        pages: [],
      });
      ok('a chunk exceeding maxChunkBytes after decompression returns 413', big === 413, big);
      ok('the 413 body includes maxChunkBytes', Number(bigBody.maxChunkBytes) === max, JSON.stringify(bigBody).slice(0, 120));
    }

    const [f, fBody] = await post({
      op: 'finish',
      captureId: ID,
      project: PROJECT,
      endedAt: new Date().toISOString(),
      entries: 3,
      chunks: 2,
    });
    ok('finish returns 200', f === 200, f);
    ok('finish returns the metadata with status "finished"', fBody.capture?.status === 'finished', JSON.stringify(fBody).slice(0, 200));

    // A recorder that never saw the answer to its start sends it again. That
    // must reopen the capture without disturbing the chunks already stored: the
    // index below still has to count three.
    const [again, againBody] = await post({ op: 'start', captureId: ID, project: PROJECT, label: 'verify' });
    ok('a repeated start returns 200 and resets status to "recording"', again === 200 && againBody.capture?.status === 'recording', again);
    const [f2] = await post({ op: 'finish', captureId: ID, project: PROJECT, entries: 3, chunks: 2 });
    ok('finish after a repeated start returns 200', f2 === 200, f2);

    const [noProject, noProjectBody] = await post({ op: 'start', captureId: DEFAULT_ID, label: 'verify' });
    ok(
      'a start without a project uses "default"',
      noProject === 200 && noProjectBody.capture?.project === 'default',
      JSON.stringify(noProjectBody).slice(0, 200),
    );
  });

  // --- 4. read back ---------------------------------------------------------
  await guarded(async () => {
    section('listing');
    // limit=200 rather than the default page: on a busy server the newest 50
    // rows may all be other people's captures.
    const [listRes, data] = await api('/api/captures?limit=200');
    ok('the listing carries x-netcapture-protocol', hasProtocolHeader(listRes), listRes.headers.get('x-netcapture-protocol'));
    const mine = data.captures?.find((c) => c.id === ID);
    ok('the capture is listed', Boolean(mine), JSON.stringify(data).slice(0, 200));
    ok('the listed status is "finished"', mine?.status === 'finished', mine?.status);
    ok('the listed project is correct', mine?.project === PROJECT, mine?.project);
    ok('the listed size is greater than zero', mine?.bytes > 0, mine?.bytes);

    const [, scoped] = await api(`/api/captures?project=${PROJECT}`);
    ok('a listing filtered by project includes the capture', scoped.captures.some((c) => c.id === ID), scoped.captures.length);
    const [, other] = await api('/api/captures?project=nothing-here');
    ok('a listing for another project excludes the capture', other.captures.length === 0, other.captures.length);

    ok(
      'rows include har and index paths',
      mine?.har === `/api/captures/${ID}?project=${PROJECT}` && mine?.index === `/api/captures/${ID}?project=${PROJECT}&view=index`,
      JSON.stringify({ har: mine?.har, index: mine?.index }),
    );
    const [, one] = await api('/api/captures?limit=1');
    ok('limit=1 returns one row', one.captures.length === 1, one.captures.length);

    // ?before= is a cursor on the id: strictly older than, in plain string order.
    const [, older] = await api(`/api/captures?project=${PROJECT}&before=${ID}`);
    ok('before=<id> excludes that id and newer captures', older.captures.length === 0, older.captures.length);
    const [, upTo] = await api(`/api/captures?project=${PROJECT}&before=${ID}z`);
    ok('a cursor that orders after an id includes it', upTo.captures.some((c) => c.id === ID), upTo.captures.length);
    const [badCursor] = await api('/api/captures?before=../x');
    ok('an invalid before value returns 400', badCursor.status === 400, badCursor.status);
    const [badScope] = await api('/api/captures?project=../x');
    ok('an invalid project value returns 400', badScope.status === 400, badScope.status);
  });

  await guarded(async () => {
    section('views');
    const [indexRes, data] = await api(`${CAP}&view=index`);
    ok('views carry x-netcapture-protocol and are application/json', hasProtocolHeader(indexRes) && isJson(indexRes), indexRes.headers.get('content-type'));
    ok('the index has one row per entry after a repeated chunk and a repeated start', data.count === 3, data.count);
    ok('index returns the capture metadata', data.capture?.id === ID && data.capture?.project === PROJECT, JSON.stringify(data.capture));
    ok(
      'index rows include url and status',
      data.entries[1].n === 1 && data.entries[1].status === 201,
      JSON.stringify(data.entries[1]),
    );
    ok('index rows contain no bodies', !JSON.stringify(data).includes('"paid"'), 'a body leaked into the index');
    ok('index rows report hasBody', data.entries[0].hasBody === true);

    const [, one] = await api(`${CAP}&view=entry&n=1`);
    ok(
      'entry 1 includes its response body',
      one.entry.response.content.text === '{"paid":true,"order":"412"}',
      JSON.stringify(one).slice(0, 200),
    );
    ok('entry 1 includes its POST data', one.entry.request.postData.text === '{"n":1}');
    ok('entry returns the capture id and n', one.capture === ID && one.n === 1, JSON.stringify({ capture: one.capture, n: one.n }));
    const [noN] = await api(`${CAP}&view=entry`);
    ok('entry without n returns 400', noN.status === 400, noN.status);
    const [res2] = await api(`${CAP}&view=entry&n=99`);
    ok('entry with n out of range returns 404', res2.status === 404, res2.status);
    const [, later] = await api(`${CAP}&view=entry&n=2`);
    ok(
      'entries in later chunks are addressable',
      later.entry.request.url === 'https://cdn.example.test/app.js',
      later.entry?.request?.url,
    );

    const [, byUrl] = await api(`${CAP}&view=search&q=example.test&in=url`);
    ok('search in=url matches all three entries', byUrl.hits === 3, byUrl.hits);
    const [, byBody] = await api(`${CAP}&view=search&q=paid&in=body`);
    ok(
      'search in=body matches one entry',
      byBody.hits === 1 && byBody.entries[0].n === 1,
      JSON.stringify(byBody).slice(0, 200),
    );
    const [, none] = await api(`${CAP}&view=search&q=zzzznotthere`);
    ok('a search without matches returns 200 with no hits', none.hits === 0, none.hits);
    const [, capped] = await api(`${CAP}&view=search&q=example.test&limit=1`);
    ok(
      'search applies limit to entries and reports the total scanned',
      capped.entries.length === 1 && capped.scanned === 3,
      JSON.stringify({ entries: capped.entries?.length, scanned: capped.scanned }),
    );
    const [noQ] = await api(`${CAP}&view=search`);
    ok('search without q returns 400', noQ.status === 400, noQ.status);
    const [badRead] = await api(`/api/captures/${ID}?project=../x&view=index`);
    ok('a read with an invalid project returns 400', badRead.status === 400, badRead.status);
  });

  await guarded(async () => {
    section('download');
    const [res, text] = await api(CAP);
    ok('the download carries x-netcapture-protocol and is application/json', hasProtocolHeader(res) && isJson(res), res.headers.get('content-type'));
    ok(
      'the download is an attachment named <id>.har',
      (res.headers.get('content-disposition') || '').includes(`filename="${ID}.har"`),
      res.headers.get('content-disposition'),
    );
    let har = null;
    try {
      har = typeof text === 'string' ? JSON.parse(text) : text;
      ok('the download is valid JSON', true);
    } catch (err) {
      ok('the download is valid JSON', false, String(err.message));
    }
    if (har) {
      ok('log.version is "1.2"', har.log.version === '1.2', har.log.version);
      ok('log.creator._protocol is 1', har.log.creator?._protocol === PROTOCOL_VERSION, JSON.stringify(har.log.creator));
      ok('the download contains every entry', har.log.entries.length === 3, har.log.entries.length);
      ok(
        'entries are in chunk order',
        har.log.entries[2].request.url === 'https://cdn.example.test/app.js',
        har.log.entries[2]?.request?.url,
      );
      ok('the download includes bodies', har.log.entries[1].response.content.text.includes('paid'));
      ok(
        'pages are de-duplicated to the last version',
        har.log.pages.length === 1 && har.log.pages[0].pageTimings.onLoad === 1200,
        JSON.stringify(har.log.pages),
      );
      ok('internal fields are removed from pages', har.log.pages[0]._tabId === undefined);
      ok('log._capture contains the metadata', har.log._capture?.label === 'verify', JSON.stringify(har.log._capture));
    }
  });

  // --- chunk views (optional) -----------------------------------------------
  //
  // view=chunks lists a capture's chunks with the stored sizes of their
  // entries and pages, and view=chunk returns one chunk as stored. A reader
  // uses them to fetch only the chunks it has not seen, or whose sizes have
  // changed. The main capture holds seq 1 (two entries, one page), seq 2
  // (one entry, sent twice, the second time without pages) and seq 3 (none,
  // sent uncompressed).
  await guarded(async () => {
    if (!runs('chunk views', views().includes('chunks'), 'chunks', { views: ['chunks', 'chunk'] })) return;
    if (views().includes('chunks')) ok('views includes chunk with chunks', views().includes('chunk'), JSON.stringify(caps?.views));

    const [listRes, listed] = await api(`${CAP}&view=chunks`);
    ok('view=chunks carries x-netcapture-protocol and is application/json', hasProtocolHeader(listRes) && isJson(listRes), listRes.headers.get('content-type'));
    const rows = Array.isArray(listed?.chunks) ? listed.chunks : [];
    const seqs = rows.map((c) => c.seq);
    ok(
      'chunks lists seqs in order with byte sizes',
      listed?.capture === ID &&
        rows.length > 0 &&
        seqs.every((seq, i) => Number.isInteger(seq) && seq >= 1 && (i === 0 || seq > seqs[i - 1])) &&
        seqs.includes(1) &&
        seqs.includes(2) &&
        rows.every((c) => Number.isInteger(c.bytes) && c.bytes > 0),
      JSON.stringify(listed).slice(0, 200),
    );
    const rowOf = (list, seq) => (Array.isArray(list?.chunks) ? list.chunks : []).find((c) => c.seq === seq);
    ok(
      "chunks gives the size of each seq's pages, 0 for one without pages",
      rows.every((c) => Number.isInteger(c.pages) && c.pages >= 0) && rowOf(listed, 1)?.pages > 0 && rowOf(listed, 3)?.pages === 0,
      JSON.stringify(rows).slice(0, 200),
    );

    const [oneRes, one] = await api(`${CAP}&view=chunk&seq=1`);
    ok('view=chunk carries x-netcapture-protocol and is application/json', hasProtocolHeader(oneRes) && isJson(oneRes), oneRes.headers.get('content-type'));
    ok(
      'chunk returns the stored entries',
      one?.capture === ID && one?.seq === 1 && sameJson(one?.entries, SEQ1) && Array.isArray(one?.pages) && one.pages[0]?.pageTimings?.onLoad === 900,
      JSON.stringify(one).slice(0, 200),
    );

    const all = [];
    for (const seq of seqs) {
      const [res, chunk] = await api(`${CAP}&view=chunk&seq=${seq}`);
      if (res.status !== 200 || !Array.isArray(chunk?.entries)) throw new Error(`view=chunk&seq=${seq}: ${res.status}`);
      all.push(...chunk.entries);
    }
    const [, index] = await api(`${CAP}&view=index`);
    ok(
      'concatenated chunks equal view=index in count and order',
      all.length === index.count && all.every((e, i) => e.request?.url === index.entries[i]?.url && e.startedDateTime === index.entries[i]?.at),
      `${all.length} entries in chunks, ${index.count} in the index`,
    );

    // A client resends a chunk whose acknowledgement was lost, with the same
    // entries and the pages recorded since: only the seq's pages change, and
    // its row has to show it, or a reader keeps the pages it read before.
    const before = rowOf(listed, 1);
    await post({ op: 'chunk', captureId: ID, project: PROJECT, seq: 1, entries: SEQ1, pages: [page(900), { ...page(1500), id: 'page_2' }] });
    const [, relisted] = await api(`${CAP}&view=chunks`);
    const after = rowOf(relisted, 1);
    const [, resent] = await api(`${CAP}&view=chunk&seq=1`);
    ok(
      'a seq resent with the same entries and new pages changes its row',
      Boolean(before && after) &&
        ['bytes', 'pages', 'events'].some((field) => after[field] !== before[field]) &&
        sameJson(resent?.entries, SEQ1) &&
        resent?.pages?.length === 2,
      JSON.stringify({ before, after, pages: resent?.pages?.length }),
    );

    const [missing] = await api(`${CAP}&view=chunk&seq=99`);
    ok('a missing seq is 404', missing.status === 404, missing.status);
    const accepted = [];
    for (const bad of [null, '0', '-1', '1.5', 'abc']) {
      const [res] = await api(`${CAP}&view=chunk${bad === null ? '' : `&seq=${bad}`}`);
      if (res.status !== 400) accepted.push(`seq=${bad}: ${res.status}`);
    }
    ok('a malformed seq is 400', accepted.length === 0, accepted.join(', '));

    const [elsewhere] = await api(`/api/captures/${ID}?project=${OTHER_PROJECT}&view=chunk&seq=1`);
    const [elsewhereList] = await api(`/api/captures/${ID}?project=${OTHER_PROJECT}&view=chunks`);
    ok(
      'a chunk does not resolve in another project',
      elsewhere.status === 404 && elsewhereList.status === 404,
      `${elsewhere.status}, ${elsewhereList.status}`,
    );
  });

  // --- 5. projects stay separate -------------------------------------------
  await guarded(async () => {
    section('projects');
    await post({
      op: 'start',
      captureId: OTHER_ID,
      project: OTHER_PROJECT,
      label: 'other',
      startedAt: new Date().toISOString(),
    });
    await post({
      op: 'chunk',
      captureId: OTHER_ID,
      project: OTHER_PROJECT,
      seq: 1,
      entries: [entry(0, 'https://other.example.test/x', 200, '{}')],
      pages: [],
    });
    await post({ op: 'finish', captureId: OTHER_ID, project: OTHER_PROJECT, entries: 1, chunks: 1 });

    // view=projects is optional, and tested when it is advertised.
    if (views().includes('projects')) {
      const [, listed] = await api('/api/captures?view=projects');
      const names = (listed.projects || []).map((p) => p.project);
      ok('view=projects lists both projects', names.includes(PROJECT) && names.includes(OTHER_PROJECT), names.join(','));
      const row = (listed.projects || []).find((p) => p.project === OTHER_PROJECT);
      ok('a project row reports its capture count', row?.captures === 1, JSON.stringify(row));
      ok('a project row reports bytes and newest', row?.bytes > 0 && row?.newest === OTHER_ID, JSON.stringify(row));
    } else {
      log('  skip  view=projects: not advertised');
    }

    const [, scoped] = await api(`/api/captures?project=${OTHER_PROJECT}`);
    ok('a listing filtered by project contains only that project', scoped.captures.length === 1 && scoped.captures[0].id === OTHER_ID, scoped.captures.length);

    const [crossed] = await api(`/api/captures/${ID}?project=${OTHER_PROJECT}&view=index`);
    ok('a capture id does not resolve in another project', crossed.status === 404, crossed.status);
  });

  // --- the policy feature (optional) ---------------------------------------
  //
  // A start may carry `policy`, the recording settings a client pinned for
  // the capture. A server with the feature stores it with the metadata and
  // returns it wherever the metadata goes, and drops, without refusing the
  // start, a policy that is not a plain object or is over 4 KB.
  await guarded(async () => {
    if (!runs('policy', features().includes('policy'), 'policy', { features: ['policy'] })) return;
    const POLICY = {
      v: 1,
      preset: 'network',
      bodies: 'text',
      maxBodyBytes: 2000000,
      pages: ['blog.example.test'],
      server: { maxChunkBytes: Number(caps?.maxChunkBytes) || 0, features: ['policy'] },
      note: 'caf\u00e9 "quoted"',
      unset: null,
      zzzzVerifyFuture: { nested: [1, { deeper: true }] },
    };
    made.add(POLICY_ID);
    const [s1, started] = await post({ op: 'start', captureId: POLICY_ID, project: PROJECT, label: 'verify', policy: POLICY });
    ok('start stores the policy object', s1 === 200 && sameJson(started.capture?.policy, POLICY), JSON.stringify(started).slice(0, 200));

    const [, listed] = await api(`/api/captures?project=${PROJECT}&limit=200`);
    const row = listed.captures?.find((c) => c.id === POLICY_ID);
    const [, index] = await api(`/api/captures/${POLICY_ID}?project=${PROJECT}&view=index`);
    ok(
      'the policy is returned in list rows and index metadata',
      sameJson(row?.policy, POLICY) && sameJson(index?.capture?.policy, POLICY),
      JSON.stringify({ row: row?.policy, index: index?.capture?.policy }).slice(0, 200),
    );

    const [f, finished] = await post({ op: 'finish', captureId: POLICY_ID, project: PROJECT, entries: 0, chunks: 0 });
    const [, after] = await api(`/api/captures/${POLICY_ID}?project=${PROJECT}&view=index`);
    ok(
      'finish keeps the policy',
      f === 200 && finished.capture?.status === 'finished' && sameJson(finished.capture?.policy, POLICY) && sameJson(after?.capture?.policy, POLICY),
      JSON.stringify(finished).slice(0, 200),
    );
    const [, har] = await api(`/api/captures/${POLICY_ID}?project=${PROJECT}`);
    ok('the download carries the policy in log._capture', sameJson(har?.log?._capture?.policy, POLICY), JSON.stringify(har?.log?._capture).slice(0, 200));

    made.add(POLICY_DROPPED_ID);
    // 8 KB, well clear of the limit however a server measures it.
    const [big, bigBody] = await post({ op: 'start', captureId: POLICY_DROPPED_ID, project: PROJECT, label: 'verify', policy: { v: 1, pad: 'x'.repeat(8192) } });
    ok('a policy over 4 KB is dropped, not rejected', big === 200 && bigBody.capture?.policy === undefined, `${big} ${JSON.stringify(bigBody).slice(0, 120)}`);
    const kept = [];
    for (const policy of ['full', 42, true, null, [{ v: 1 }]]) {
      const [status, body] = await post({ op: 'start', captureId: POLICY_DROPPED_ID, project: PROJECT, label: 'verify', policy });
      if (status !== 200 || body.capture?.policy !== undefined) kept.push(`${JSON.stringify(policy)}: ${status} ${JSON.stringify(body.capture?.policy)}`);
    }
    ok('a policy that is not an object is dropped, not rejected', kept.length === 0, kept.join('; '));
  });

  // --- the events feature (optional) ---------------------------------------
  //
  // A chunk may carry `events`, the page activity recorded with it. A server
  // with the feature stores them by seq, as sent, counts them in the chunk's
  // reply, replaces them when the seq is sent again and removes them when it
  // is sent without; it serves them as rows without their detail
  // (view=events) and whole (view=event), appends them to the download as
  // log._events, keeps a finish's count, and puts the fields that join an
  // entry to the events on index rows. The capture: seq 1 has two entries,
  // one with every join field, and two events; seq 2 an event and no
  // entries; seq 3 an entry and no events; seq 4 events that are replaced;
  // seqs 5 and 6 events that are removed, by [] and by an absent field. A
  // capture of the same id in another project has one event of its own at
  // seq 1, which neither capture's events may show in the other.
  await guarded(async () => {
    if (!runs('events', features().includes('events'), 'events', { features: ['events'] })) return;
    made.add(EVENTS_ID);
    const CAPTURE = `/api/captures/${EVENTS_ID}?project=${PROJECT}`;
    const event = (i, kind, extra = {}) => ({ id: `zzzzverify.${i}`, kind, t: 1756000000000.5 + i, tab: 7, ...extra });
    const SENT = {
      1: [
        event(1, 'navigate', { url: 'https://app.example.test/orders', top: true, page: 'page_1' }),
        event(2, 'click', { detail: { target: { role: 'button', name: DETAIL_MARKER } }, zzzzVerifyFuture: { nested: [1, { deeper: true }], none: null } }),
      ],
      2: [event(3, 'zzzzverify.note', { detail: DETAIL_MARKER })],
      4: [event(4, 'mark', { text: 'café "quoted"', detail: { more: DETAIL_MARKER } })],
    };
    const ALL = [...SENT[1], ...SENT[2], ...SENT[4]];
    const SEQS = [1, 1, 2, 4];
    const { pageref: _unused, ...BARE } = entry(1, 'https://app.example.test/bare', 200, '{}');
    const JOINED = {
      ...entry(0, 'https://app.example.test/graphql', 200, '{"data":{}}'),
      _frameId: 'ZZZZVERIFYFRAME',
      _requestId: 'zzzz.1',
      _initiator: { type: 'script', url: 'https://app.example.test/app.js' },
      _operation: 'graphql:ZzzzVerify',
      _target: { type: 'iframe', url: 'https://pay.example.test/frame' },
    };
    const PLAIN = entry(2, 'https://app.example.test/plain', 200, '{}');
    const chunk = (seq, fields) => post({ op: 'chunk', captureId: EVENTS_ID, project: PROJECT, seq, pages: [], ...fields });
    const read = (query) => api(`${CAPTURE}${query}`);

    await post({ op: 'start', captureId: EVENTS_ID, project: PROJECT, label: 'verify' });
    const [c1, c1Body] = await chunk(1, { entries: [JOINED, BARE], events: SENT[1] });
    const [c2, c2Body] = await chunk(2, { entries: [], events: SENT[2] });
    const [c3, c3Body] = await chunk(3, { entries: [PLAIN] });
    await chunk(4, { entries: [], events: [event(90, 'click'), event(91, 'click')] });
    const [c4, c4Body] = await chunk(4, { entries: [], events: SENT[4] });
    await chunk(5, { entries: [], events: [event(92, 'click')] });
    await chunk(6, { entries: [], events: [event(93, 'click')] });
    const [c5, c5Body] = await chunk(5, { entries: [], events: [] });
    const [c6] = await chunk(6, { entries: [] });
    ok('a chunk with events reports the count', c1 === 200 && c1Body.events === 2 && c4 === 200 && c4Body.events === 1, JSON.stringify([c1Body, c4Body]));
    ok('a chunk without events reports zero', c3 === 200 && c3Body.events === 0 && c5 === 200 && c5Body.events === 0, JSON.stringify([c3Body, c5Body]));
    const [f, finished] = await post({ op: 'finish', captureId: EVENTS_ID, project: PROJECT, entries: 3, chunks: 6, events: 4 });
    const [, listed] = await api(`/api/captures?project=${PROJECT}&limit=200`);
    ok(
      'finish stores the events count',
      f === 200 && finished.capture?.events === 4 && listed.captures?.find((c) => c.id === EVENTS_ID)?.events === 4,
      String(JSON.stringify(finished)).slice(0, 200),
    );

    const [eventsRes, rows] = await read('&view=events');
    const list = Array.isArray(rows?.events) ? rows.events : [];
    ok('view=events is JSON with the protocol header', eventsRes.status === 200 && hasProtocolHeader(eventsRes) && isJson(eventsRes), `${eventsRes.status} ${eventsRes.headers.get('content-type')}`);
    ok(
      'view=events lists all rows in seq order with n from 0 and seq',
      rows?.capture === EVENTS_ID && rows?.count === 4 && list.length === 4 && list.every((row, n) => row.n === n && row.seq === SEQS[n] && row.id === ALL[n].id),
      String(JSON.stringify(rows)).slice(0, 300),
    );
    ok('event rows contain no detail', list.length > 0 && !JSON.stringify(rows).includes(DETAIL_MARKER) && list.every((row) => !('detail' in row)), String(JSON.stringify(list)).slice(0, 300));
    ok('a chunk with events and no entries is stored', c2 === 200 && list[2]?.id === SENT[2][0].id && list[2]?.seq === 2, JSON.stringify({ row: list[2], reply: c2Body }));
    ok('a repeated chunk replaces its events', list[3]?.id === SENT[4][0].id && list.filter((row) => row.seq === 4).length === 1, JSON.stringify(list.filter((row) => row.seq === 4)));
    ok(
      'a chunk with an absent or empty events field removes stored events',
      c6 === 200 && list.length > 0 && list.every((row) => row.seq !== 5 && row.seq !== 6),
      JSON.stringify(list.map((row) => [row.n, row.seq, row.id])),
    );
    const [, later] = await read('&view=events&after=1');
    ok(
      'view=events with after returns only later rows',
      later?.count === 4 && Array.isArray(later?.events) && later.events.map((row) => row.n).join() === '2,3',
      String(JSON.stringify(later)).slice(0, 200),
    );

    const [oneRes, one] = await read('&view=event&n=1');
    ok('view=event returns the full record', oneRes.status === 200 && one?.capture === EVENTS_ID && one?.n === 1 && sameJson(one?.event, SENT[1][1]), String(JSON.stringify(one)).slice(0, 300));
    ok(
      'events are returned as stored, including unrecognised fields',
      sameJson(list[1]?.zzzzVerifyFuture, SENT[1][1].zzzzVerifyFuture) && list[1]?.kind === 'click' && sameJson(one?.event?.zzzzVerifyFuture, SENT[1][1].zzzzVerifyFuture),
      JSON.stringify(list[1]),
    );
    const [noN] = await read('&view=event');
    ok('view=event without n is 400', noN.status === 400, noN.status);
    const [beyond, beyondBody] = await read('&view=event&n=99');
    ok('view=event out of range is 404 with count', beyond.status === 404 && beyondBody?.count === 4, `${beyond.status} ${JSON.stringify(beyondBody)}`);

    const [, index] = await read('&view=index');
    const joined = index?.entries?.[0];
    const bare = index?.entries?.[1];
    const JOINS = { page: 'page_1', frame: 'ZZZZVERIFYFRAME', req: 'zzzz.1', initiator: 'script', op: 'graphql:ZzzzVerify', target: 'iframe' };
    ok(
      'index rows carry page, frame, req, initiator, op and target when the entry has them',
      Object.entries(JOINS).every(([field, value]) => joined?.[field] === value) && Boolean(bare) && Object.keys(JOINS).every((field) => bare[field] === undefined),
      String(JSON.stringify([joined, bare])).slice(0, 400),
    );

    const [harRes, harText] = await read('');
    let har = null;
    try {
      har = typeof harText === 'string' ? JSON.parse(harText) : harText;
    } catch {
      /* reported below */
    }
    ok('a download with events is valid JSON with an unchanged entry count', harRes.status === 200 && har?.log?.entries?.length === 3, `${harRes.status}, ${har?.log?.entries?.length} entries`);
    ok('the download carries log._events in seq order', sameJson(har?.log?._events, ALL), String(JSON.stringify(har?.log?._events)).slice(0, 300));
    const [, plain] = await api(CAP);
    ok(
      'a capture without events downloads parsed-equal to its chunks',
      Boolean(plain?.log) && !('_events' in plain.log) && sameJson(plain.log.entries, [...SEQ1, ...SEQ2]),
      JSON.stringify(Object.keys(plain?.log ?? {})),
    );

    // Where the chunk views are offered too, they give each seq's events.
    if (views().includes('chunks') || assume.includes('chunks')) {
      const [, chunks] = await read('&view=chunks');
      const size = (seq) => (Array.isArray(chunks?.chunks) ? chunks.chunks : []).find((c) => c.seq === seq)?.events;
      ok(
        "chunks lists the size of each seq's events, 0 for one without",
        [1, 2, 4].every((seq) => size(seq) > 0) && [3, 5, 6].every((seq) => size(seq) === 0),
        String(JSON.stringify(chunks?.chunks ?? chunks)).slice(0, 300),
      );
      const [, stored] = await read('&view=chunk&seq=1');
      const [, none] = await read('&view=chunk&seq=3');
      ok('chunk returns the stored events', sameJson(stored?.events, SENT[1]) && sameJson(none?.events, []), String(JSON.stringify([stored?.events, none?.events])).slice(0, 300));
    }

    // The same id in another project is another capture, with events of its
    // own: a server that kept events by id and seq alone would serve this
    // project's events there, or replace them with that capture's.
    const [unknown] = await api(`/api/captures/${EVENTS_ID}?project=${OTHER_PROJECT}&view=events`);
    ok('view=events of an id not started in that project is 404', unknown.status === 404, unknown.status);
    made.add(`${OTHER_PROJECT}/${EVENTS_ID}`);
    const OWN = event(80, 'zzzzverify.other');
    await post({ op: 'start', captureId: EVENTS_ID, project: OTHER_PROJECT, label: 'verify' });
    await post({ op: 'chunk', captureId: EVENTS_ID, project: OTHER_PROJECT, seq: 1, entries: [], pages: [], events: [OWN] });
    const ELSEWHERE = `/api/captures/${EVENTS_ID}?project=${OTHER_PROJECT}`;
    const [, otherRows] = await api(`${ELSEWHERE}&view=events`);
    const [, otherOne] = await api(`${ELSEWHERE}&view=event&n=0`);
    const [otherBeyond, otherBeyondBody] = await api(`${ELSEWHERE}&view=event&n=1`);
    ok(
      'events do not resolve in another project',
      otherRows?.count === 1 &&
        Array.isArray(otherRows?.events) &&
        otherRows.events.length === 1 &&
        otherRows.events[0]?.id === OWN.id &&
        sameJson(otherOne?.event, OWN) &&
        otherBeyond.status === 404 &&
        otherBeyondBody?.count === 1,
      String(JSON.stringify([otherRows, otherBeyond.status, otherBeyondBody])).slice(0, 300),
    );
    const [, ownRows] = await read('&view=events');
    ok(
      "events sent in another project leave this project's as they were",
      ownRows?.count === 4 && Array.isArray(ownRows?.events) && ownRows.events.map((row) => row.id).join() === ALL.map((e) => e.id).join(),
      String(JSON.stringify(ownRows)).slice(0, 300),
    );
  });

  // --- the blobs feature (optional) ----------------------------------------
  //
  // A client stores large bodies, snapshots and screenshots once per project
  // as blobs, by the SHA-256 of their bytes: `have` asks which digests a
  // project lacks, and `blob` uploads one, which the server checks against
  // its length and digest before it stores it. Chunks then refer to blobs,
  // and every chunk reply of a server with the feature counts the distinct
  // blobs that chunk references, as `refs`.
  //
  // Nothing removes a blob but a sweep of its project, and a sweep of the
  // suite's project could remove another run's blobs, so this section
  // stores two blobs there on a server that conforms, which every run
  // stores at the same addresses: the empty one, which holds no data, and
  // READ_BLOB, a text that names the suite, which the reads read back.
  // Every other blob it sends to that project is one the server must
  // refuse, each for one reason, and its references name blobs no one
  // uploads, which a server accepts all the same. The content and the
  // digests of those are unique to the run, so that even a server that
  // stores a blob it should have refused stores one no capture shares. The
  // report and the sweep it checks in a project of the run's own (SWEPT),
  // which it leaves with no blob.
  await guarded(async () => {
    if (!runs('blobs', features().includes('blobs'), 'blobs', { features: ['blobs'] })) return;
    const RUN = randomUUID();
    const sha = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
    const op = (fields) => post({ captureId: BLOBS_ID, project: PROJECT, ...fields });
    const have = (digests) => op({ op: 'have', digests });
    const blob = (fields) => op({ op: 'blob', ...fields });
    const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((x) => sha(`zzzz-verify ${x} ${RUN}`));
    // `missing` is read as a set, as a client reads it: its order, and
    // whether a digest asked twice is listed twice, are the server's.
    const sameSet = (list, expected) =>
      Array.isArray(list) && list.every((digest) => expected.includes(digest)) && expected.every((digest) => list.includes(digest));

    const [h1, h1Body] = await have([B, A, B, C]);
    ok(
      'have reports unknown digests as missing',
      h1 === 200 && h1Body.ok === true && sameSet(h1Body.missing, [A, B, C]),
      `${h1} ${JSON.stringify(h1Body).slice(0, 200)}`,
    );
    const [h0, h0Body] = await have([]);
    ok('have with no digests reports none missing', h0 === 200 && sameSet(h0Body.missing, []), `${h0} ${JSON.stringify(h0Body)}`);
    const hundred = Array.from({ length: 100 }, (_, i) => sha(`zzzz-verify ${i} ${RUN}`));
    const [h100, h100Body] = await have(hundred);
    ok('have takes 100 digests', h100 === 200 && sameSet(h100Body.missing, hundred), `${h100} ${h100Body.missing?.length} missing`);
    const [h101] = await have([...hundred, A]);
    ok('have with more than 100 digests is 400', h101 === 400, h101);
    // Names made only of dots, the v1 clarification, on the blob ops: their
    // project names a directory under blobs/. Only `have` is sent with one,
    // which a server that took the name for a path segment answers by
    // looking a path up; a `blob` would write outside the project's blobs.
    const [dotProject] = await post({ op: 'have', captureId: BLOBS_ID, project: '..', digests: [A] });
    ok('a have with project ".." returns 400', dotProject === 400, dotProject);
    const [dotId] = await post({ op: 'have', captureId: '..', project: PROJECT, digests: [A] });
    ok('a have with a captureId made only of dots returns 400', dotId === 400, dotId);

    const notRefused = [];
    for (const digests of [['sha256:abc'], [A.toUpperCase()], [A.slice(7)], [42], A, undefined]) {
      const [status] = await have(digests);
      if (status !== 400) notRefused.push(`${JSON.stringify(digests)?.slice(0, 40)}: ${status}`);
    }
    ok('a malformed have list is 400', notRefused.length === 0, notRefused.join(', '));

    const TEXT = `zzzz-verify ${RUN} café "quoted"`;
    const BYTES = Buffer.byteLength(TEXT);
    const DIGEST = sha(TEXT);
    const [mismatch, mismatchBody] = await blob({ digest: A, bytes: BYTES, text: TEXT });
    const [, afterMismatch] = await have([A]);
    ok(
      'a digest mismatch is 400 and the digest stays missing',
      mismatch === 400 && typeof mismatchBody.error === 'string' && sameSet(afterMismatch.missing, [A]),
      `${mismatch} ${JSON.stringify(mismatchBody).slice(0, 120)}; have ${JSON.stringify(afterMismatch)}`,
    );
    const [longer] = await blob({ digest: DIGEST, bytes: BYTES + 1, text: TEXT });
    const [chars] = await blob({ digest: DIGEST, bytes: TEXT.length, text: TEXT });
    ok('a length mismatch is 400, the length being in bytes', longer === 400 && chars === 400, `${longer}, ${chars}`);
    const accepted = [];
    for (const digest of [DIGEST.toUpperCase(), DIGEST.slice(7), DIGEST.slice(0, -1), `sha512:${DIGEST.slice(7)}`, undefined, 42]) {
      const [status] = await blob({ digest, bytes: BYTES, text: TEXT });
      if (status !== 400) accepted.push(`${JSON.stringify(digest)}: ${status}`);
    }
    ok('a malformed digest is 400', accepted.length === 0, accepted.join(', '));
    const [both] = await blob({ digest: DIGEST, bytes: BYTES, text: TEXT, data: Buffer.from(TEXT).toString('base64') });
    ok('text and data together is 400', both === 400, both);
    const [neither] = await blob({ digest: DIGEST, bytes: BYTES });
    ok('a blob with neither text nor data is 400', neither === 400, neither);
    // Uploads a server must keep. No run sweeps this project, so the blob
    // uploaded here is the empty one, in this suite's project: it holds no
    // data, and every run stores it at the same address, as it does
    // READ_BLOB below, so that runs leave those two behind, and nothing
    // else. It tells a server that refuses what it must accept, as text or
    // as data, or does not keep it, or keeps one set of blobs for every
    // project.
    const [sentText, sentTextBody] = await blob({ digest: EMPTY_DIGEST, bytes: 0, text: '' });
    const [, afterText] = await have([EMPTY_DIGEST, A]);
    ok(
      'a text blob uploads, and have then finds it',
      sentText === 200 && sentTextBody.ok === true && sentTextBody.digest === EMPTY_DIGEST && sentTextBody.bytes === 0 && sameSet(afterText?.missing, [A]),
      `${sentText} ${JSON.stringify(sentTextBody).slice(0, 160)}; have ${JSON.stringify(afterText).slice(0, 160)}`,
    );
    const [sentData, sentDataBody] = await blob({ digest: EMPTY_DIGEST, bytes: 0, data: '' });
    ok(
      'a binary blob uploads, as data',
      sentData === 200 && sentDataBody.ok === true && sentDataBody.digest === EMPTY_DIGEST && sentDataBody.bytes === 0,
      `${sentData} ${JSON.stringify(sentDataBody).slice(0, 160)}`,
    );
    const [again] = await blob({ digest: EMPTY_DIGEST, bytes: 0, text: '' });
    ok('a repeated upload returns 200', again === 200, again);
    const [, inOther] = await post({ op: 'have', captureId: BLOBS_ID, project: OTHER_PROJECT, digests: [EMPTY_DIGEST] });
    ok('a blob uploaded to one project is missing in another', sameSet(inOther?.missing, [EMPTY_DIGEST]), JSON.stringify(inOther).slice(0, 160));

    // No text that is not well-formed Unicode is sent: clients send none,
    // and a server may refuse one or, as a JSON parser that writes U+FFFD
    // for a lone surrogate does, check the digest against the bytes it then
    // has, which a probe would leave stored there.
    const max = Number(caps?.maxChunkBytes) || 0;
    if (max > 0 && max <= 128_000_000) {
      // Over the limit, and refused for its digest and length too, should
      // the limit not be checked.
      const [big, bigBody] = await blob({ digest: A, bytes: 1, text: 'a'.repeat(max + 1) });
      ok('a blob request over maxChunkBytes is 413, with the limit', big === 413 && Number(bigBody.maxChunkBytes) === max, `${big} ${JSON.stringify(bigBody).slice(0, 120)}`);
    }

    // References, in a capture of their own, to blobs no one uploads.
    made.add(BLOBS_ID);
    const ref = (digest, extra = {}) => ({ size: 12, mimeType: 'text/css', _blob: { digest, bytes: 12 }, ...extra });
    const referring = (n, content, postData) => {
      const base = entry(n, `https://app.example.test/blobs/${n}`, 200, '{}');
      return { ...base, request: { ...base.request, postData }, response: { ...base.response, content } };
    };
    const chunk = (seq, fields) => op({ op: 'chunk', seq, pages: [], ...fields });
    const plain = entry(3, 'https://app.example.test/blobs/3', 200, '{}');
    const SENT = {
      1: [referring(0, ref(A), ref(B)), referring(1, ref(A))],
      3: [referring(2, ref(C, { text: '' }), ref(D, { text: null }))],
      4: [{ ...plain, _blob: { digest: C, bytes: 1 }, request: { ...plain.request, _blob: { digest: D, bytes: 1 } }, response: { ...plain.response, _blob: { digest: D, bytes: 1 } } }],
      5: [
        referring(4, { _blob: { digest: C.toUpperCase(), bytes: 12 } }, { _blob: { digest: C, bytes: -1 } }),
        referring(5, { _blob: { digest: D } }, { _blob: D }),
        referring(6, { _blob: { digest: D, bytes: '12' } }, { _blob: [D, 12] }),
      ],
    };
    await post({ op: 'start', captureId: BLOBS_ID, project: PROJECT, label: 'verify' });
    const [c1, c1Body] = await chunk(1, { entries: SENT[1] });
    ok('the chunk reply echoes refs, counting a digest once', c1 === 200 && c1Body.refs === 2, `${c1} ${JSON.stringify(c1Body)}`);
    ok('a dangling reference is accepted', c1 === 200 && c1Body.entries === 2, `${c1} ${JSON.stringify(c1Body)}`);
    // Counted in events too, where a server keeps them.
    if (features().includes('events') || assume.includes('events')) {
      const events = [
        { id: 'zzzzverify.blob.1', kind: 'snapshot', t: 1756000000000, detail: { doc: ref(C), parts: [{ sheet: ref(A) }] } },
        { id: 'zzzzverify.blob.2', kind: 'click', t: 1756000000001, _blob: { digest: D, bytes: 1 }, target: ref(D) },
      ];
      const [c2, c2Body] = await chunk(2, { entries: [], events });
      ok("references anywhere under an event's detail are counted, and elsewhere on an event not", c2 === 200 && c2Body.refs === 2, `${c2} ${JSON.stringify(c2Body)}`);
    }
    const [, c3Body] = await chunk(3, { entries: SENT[3] });
    ok('a _blob with text "" or text null is not a reference', c3Body.refs === 0, JSON.stringify(c3Body));
    const [, c4Body] = await chunk(4, { entries: SENT[4], pages: [{ ...page(900), _blob: { digest: C, bytes: 1 } }] });
    ok('a _blob in pages, or elsewhere on an entry, is not a reference', c4Body.refs === 0, JSON.stringify(c4Body));
    const [, c5Body] = await chunk(5, { entries: SENT[5] });
    ok('a malformed _blob is not a reference', c5Body.refs === 0, JSON.stringify(c5Body));
    await chunk(6, { entries: [referring(7, ref(A))] });
    const [, c6Body] = await chunk(6, { entries: [referring(7, { text: '{}' })] });
    ok('a chunk sent again counts its own references, not those it had', c6Body.refs === 0, JSON.stringify(c6Body));
    const [, index] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=index`);
    const count = Object.values(SENT).flat().length + 1;
    ok('a capture with references to blobs it lacks reads back whole', index?.count === count, `${index?.count} entries indexed, ${count} sent`);
    if (views().includes('chunks') || assume.includes('chunks')) {
      const asStored = [];
      for (const seq of [1, 3, 5]) {
        const [, stored] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=chunk&seq=${seq}`);
        if (!sameJson(stored?.entries, SENT[seq])) asStored.push(`seq ${seq}: ${String(JSON.stringify(stored?.entries)).slice(0, 120)}`);
      }
      ok('chunk returns references as stored', asStored.length === 0, asStored.join('; '));
    }

    // --- reads ---------------------------------------------------------------
    // The reads that predate the feature give bodies whole: the download and
    // view=entry put a referenced blob's content back as the reference's
    // text, as UTF-8 or as base64 by what the body says, so that a client of
    // 1.0 reads every body. The blob they read is READ_BLOB, which every run
    // stores at the same address; the dangling references above read as
    // missing.
    const READ_BYTES = Buffer.byteLength(READ_BLOB);
    const READ_DIGEST = sha(READ_BLOB);
    const [sentRead, sentReadBody] = await blob({ digest: READ_DIGEST, bytes: READ_BYTES, text: READ_BLOB });
    ok('the blob the reads read uploads', sentRead === 200 && sentReadBody.digest === READ_DIGEST, `${sentRead} ${JSON.stringify(sentReadBody).slice(0, 160)}`);
    const READS = {
      text: referring(8, ref(READ_DIGEST, { size: READ_BYTES, mimeType: 'application/json' }), ref(READ_DIGEST, { size: READ_BYTES, mimeType: 'text/plain' })),
      base64: referring(9, ref(READ_DIGEST, { size: READ_BYTES, mimeType: 'image/png', encoding: 'base64' }), ref(READ_DIGEST, { size: READ_BYTES, mimeType: 'application/octet-stream', _encoding: 'base64' })),
      empty: referring(10, ref(EMPTY_DIGEST, { size: 0, mimeType: 'text/plain' })),
    };
    for (const holder of [READS.text.response.content, READS.text.request.postData, READS.base64.response.content, READS.base64.request.postData]) holder._blob.bytes = READ_BYTES;
    READS.empty.response.content._blob.bytes = 0;
    delete READS.empty.request.postData;
    await chunk(7, { entries: Object.values(READS) });
    const [download, har] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}`);
    const got = Array.isArray(har?.log?.entries) ? har.log.entries : [];
    const at = (n) => got.find((e) => e?.request?.url === `https://app.example.test/blobs/${n}`);
    const base64 = Buffer.from(READ_BLOB).toString('base64');
    ok('a download with references is valid JSON with an unchanged entry count', download.status === 200 && got.length === count + 3, `${download.status}, ${got.length} entries, ${count + 3} sent`);
    const textBack = at(8);
    ok(
      'the download rehydrates content and postData, and keeps _blob',
      textBack?.response?.content?.text === READ_BLOB &&
        textBack?.request?.postData?.text === READ_BLOB &&
        textBack?.response?.content?._blob?.digest === READ_DIGEST &&
        at(10)?.response?.content?.text === '',
      JSON.stringify(textBack)?.slice(0, 300),
    );
    ok(
      'the download rehydrates a base64 body as base64',
      at(9)?.response?.content?.text === base64 && at(9)?.request?.postData?.text === base64,
      JSON.stringify(at(9))?.slice(0, 300),
    );
    const dangling = at(0);
    ok(
      'a dangling reference downloads with _blobMissing',
      dangling?.response?.content?._blobMissing === true && !('text' in (dangling?.response?.content ?? {})) && dangling?.request?.postData?._blobMissing === true,
      JSON.stringify(dangling)?.slice(0, 300),
    );
    ok(
      'what is not a reference downloads as stored',
      sameJson(at(2), SENT[3][0]) && sameJson(at(4), SENT[5][0]) && sameJson(at(3), SENT[4][0]),
      `${JSON.stringify(at(2))?.slice(0, 160)}; ${JSON.stringify(at(4))?.slice(0, 160)}`,
    );
    if (features().includes('events') || assume.includes('events')) {
      const events = Array.isArray(har?.log?._events) ? har.log._events : [];
      const doc = events.find((e) => e?.id === 'zzzzverify.blob.1')?.detail?.doc;
      ok('the download leaves event references as references', doc && !('text' in doc) && !('_blobMissing' in doc) && doc._blob?.digest === C, JSON.stringify(events).slice(0, 200));
    }

    const [, readIndex] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=index`);
    const rows = Array.isArray(readIndex?.entries) ? readIndex.entries : [];
    const rowOf = (n) => rows.find((r) => r?.url === `https://app.example.test/blobs/${n}`);
    ok(
      'index rows report hasBody, posted and blob for blob bodies',
      rowOf(8)?.hasBody === true && rowOf(8)?.posted === true && rowOf(8)?.blob === true && rowOf(10)?.blob === true && rowOf(7)?.blob === undefined,
      JSON.stringify([rowOf(8), rowOf(7)]).slice(0, 300),
    );
    ok("index rows never carry a blob's content", !JSON.stringify(readIndex).includes(READ_NEEDLE));
    const n = rowOf(8)?.n;
    const [, whole] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=entry&n=${n}`);
    const [, refs] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=entry&n=${n}&blobs=refs`);
    ok(
      'view=entry rehydrates; view=entry with blobs=refs does not',
      Number.isInteger(n) && whole?.entry?.response?.content?.text === READ_BLOB && whole?.entry?.request?.postData?.text === READ_BLOB && sameJson(refs?.entry, READS.text),
      `${JSON.stringify(whole)?.slice(0, 160)}; ${JSON.stringify(refs)?.slice(0, 160)}`,
    );

    const search = async (query) => (await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=search&${query}`))[1];
    const found = await search(`q=${READ_NEEDLE.toUpperCase()}&blobs=on`);
    const unread = await search(`q=${READ_NEEDLE}`);
    const urls = await search(`q=${READ_NEEDLE}&blobs=on&in=url`);
    const hitsOf = (body) => (Array.isArray(body?.entries) ? body.entries.map((r) => r?.url) : null);
    ok(
      'search with blobs=on finds text inside a blob, and reports the blobs it searched',
      sameJson(hitsOf(found), ['https://app.example.test/blobs/8']) && Number.isSafeInteger(found?.blobsSearched) && Number.isSafeInteger(found?.blobsSkipped),
      JSON.stringify(found)?.slice(0, 300),
    );
    ok('search does not read a base64 body', !hitsOf(found)?.includes('https://app.example.test/blobs/9'), JSON.stringify(hitsOf(found)));
    // A server may give the counts without blobs=on too: they must then say it read none.
    ok('search without blobs=on leaves blobs out', sameJson(hitsOf(unread), []) && (unread?.blobsSearched === undefined || unread?.blobsSearched === 0), JSON.stringify(unread)?.slice(0, 200));
    ok('search in URLs reads no blob', sameJson(hitsOf(urls), []) && urls?.blobsSearched === 0, JSON.stringify(urls)?.slice(0, 200));

    // view=blob: a blob's bytes, as uploaded, never shown as a page.
    const blobPath = (digest, id = BLOBS_ID, project = PROJECT) => `/api/captures/${id}?project=${project}&view=blob&digest=${digest}`;
    const served = await fetch(`${BASE}${blobPath(READ_DIGEST)}`, { headers: { 'x-netcapture-secret': secret } });
    const servedBytes = Buffer.from(await served.arrayBuffer());
    const h = (name) => served.headers.get(name) ?? '';
    ok('view=blob returns the bytes', served.status === 200 && servedBytes.equals(Buffer.from(READ_BLOB)), `${served.status}, ${servedBytes.length} bytes`);
    ok(
      'view=blob returns them with octet-stream, nosniff, attachment, a sandbox CSP and Repr-Digest',
      h('content-type') === 'application/octet-stream' &&
        h('x-content-type-options') === 'nosniff' &&
        /^attachment\b/.test(h('content-disposition')) &&
        /(^|[;,]\s*)sandbox\s*([;,]|$)/.test(h('content-security-policy')) &&
        h('repr-digest') === `sha-256=:${createHash('sha256').update(READ_BLOB).digest('base64')}:` &&
        hasProtocolHeader(served),
      JSON.stringify(Object.fromEntries(served.headers)).slice(0, 400),
    );
    // A browser's cache keys a response on its URL, not on the secret's header: a blob it kept would be given to a request without the secret.
    ok('view=blob is never cached: Cache-Control no-store', /(^|,)\s*no-store\s*(,|$)/i.test(h('cache-control')), h('cache-control'));
    const emptyServed = await fetch(`${BASE}${blobPath(EMPTY_DIGEST)}`, { headers: { 'x-netcapture-secret': secret } });
    ok('view=blob of the empty blob is 200 with no bytes', emptyServed.status === 200 && (await emptyServed.arrayBuffer()).byteLength === 0, emptyServed.status);
    const [noSecret] = await Promise.all([fetch(`${BASE}${blobPath(READ_DIGEST)}`)]);
    await noSecret.body?.cancel();
    ok('view=blob without the secret is 401', noSecret.status === 401, noSecret.status);
    const [unknownBlob] = await api(blobPath(A));
    ok('an unknown blob is 404', unknownBlob.status === 404, unknownBlob.status);
    const [badDigest] = await api(blobPath(READ_DIGEST.toUpperCase()));
    const [noDigest] = await api(`/api/captures/${BLOBS_ID}?project=${PROJECT}&view=blob`);
    ok('view=blob with a malformed digest, or none, is 400', badDigest.status === 400 && noDigest.status === 400, `${badDigest.status}, ${noDigest.status}`);
    const [inOtherProject] = await api(blobPath(READ_DIGEST, OTHER_ID, OTHER_PROJECT));
    ok('view=blob does not resolve a blob in another project', inOtherProject.status === 404, inOtherProject.status);
    const [noCapture] = await api(blobPath(READ_DIGEST, GHOST_ID));
    ok('view=blob needs a capture that exists', noCapture.status === 404, noCapture.status);

    // --- the report and the sweep ---------------------------------------------
    // In a project of the run's own, SWEPT, which no client and no other run
    // writes to: a sweep with grace=0 of PROJECT could remove another run's
    // READ_BLOB between its upload and the chunk that refers to it, and a
    // sweep of any other project could remove what is not the suite's. Two
    // blobs, KEEP, which a capture refers to, and DROP, which none does; the
    // run leaves SWEPT with no blob. What a sweep removed is checked with
    // `have`, which no cache answers, never with a read, which a storage
    // that caches reads can still answer for a short time.
    made.add(`${SWEPT}/${SWEPT_ID}`);
    const KEEP = `zzzz-verify ${RUN} kept by the sweep`;
    const DROP = `zzzz-verify ${RUN} removed by the sweep`;
    const [KEEP_DIGEST, DROP_DIGEST] = [sha(KEEP), sha(DROP)];
    sweptDigests.push(KEEP_DIGEST, DROP_DIGEST);
    const swept = (fields) => post({ captureId: SWEPT_ID, project: SWEPT, ...fields });
    for (const text of [KEEP, DROP]) await swept({ op: 'blob', digest: sha(text), bytes: Buffer.byteLength(text), text });
    await swept({ op: 'start', label: 'verify' });
    await swept({ op: 'chunk', seq: 1, pages: [], entries: [referring(11, ref(KEEP_DIGEST, { size: Buffer.byteLength(KEEP), mimeType: 'text/plain' }))] });
    const missingIn = async (digests) => (await swept({ op: 'have', digests }))[1]?.missing;
    const size = (n) => Number.isSafeInteger(n) && n >= 0;

    const rowsOf = (pages) => pages.flatMap((page) => (Array.isArray(page.blobs) ? page.blobs : []));
    const refsOf = (pages) => pages.flatMap((page) => (Array.isArray(page.refs) ? page.refs : []));
    const walked = await walk(`&project=${SWEPT}`);
    const blobRows = rowsOf(walked.pages);
    const refDigests = refsOf(walked.pages);
    const blobRow = (digest) => blobRows.find((row) => row?.digest === digest);
    ok(
      "view=blobs walks a project's blobs and the digests its captures refer to, in pages",
      walked.res.status === 200 && isJson(walked.res) && hasProtocolHeader(walked.res) && walked.pages.every((page) => page.project === SWEPT && Array.isArray(page.blobs) && Array.isArray(page.refs)) &&
        typeof walked.body.cursor === 'undefined' && blobRows.length === 2 && blobRow(KEEP_DIGEST) && blobRow(DROP_DIGEST) && refDigests.includes(KEEP_DIGEST) && !refDigests.includes(DROP_DIGEST),
      `${walked.res.status} ${JSON.stringify(walked.body).slice(0, 300)}`,
    );
    ok(
      'a blob in a page says its stored size and its age in seconds',
      blobRows.length === 2 && blobRows.every((row) => size(row?.bytes) && size(row?.age)),
      JSON.stringify(blobRows).slice(0, 300),
    );
    const single = await walk(`&project=${SWEPT}&limit=1`);
    ok(
      'view=blobs holds to a limit of 1, and its cursors reach every blob',
      single.res.status === 200 && single.pages.every((page) => page.blobs?.length <= 1) && rowsOf(single.pages).length === 2,
      `${single.res.status} ${JSON.stringify(single.pages.map((page) => page.blobs)).slice(0, 300)}`,
    );
    const [badCursor] = await api(`/api/captures?view=blobs&project=${SWEPT}&cursor=zzzz-verify`);
    ok('view=blobs with a malformed cursor is 400', badCursor.status === 400, badCursor.status);
    const [badLimit] = await api(`/api/captures?view=blobs&project=${SWEPT}&limit=0`);
    ok('view=blobs with a limit of 0 is 400', badLimit.status === 400, badLimit.status);
    const totalsOf = (pages) => pages.flatMap((page) => (Array.isArray(page.projects) ? page.projects : []));
    const listed = await walk('');
    const listedRows = totalsOf(listed.pages).filter((row) => row?.project === SWEPT);
    ok(
      'view=blobs without a project lists every project that has blobs, in pages that add up',
      listed.res.status === 200 && listedRows.reduce((sum, row) => sum + row.blobs, 0) === 2 && listedRows.reduce((sum, row) => sum + row.bytes, 0) === blobRows.reduce((sum, row) => sum + row.bytes, 0),
      `${listed.res.status} ${JSON.stringify(listedRows).slice(0, 300)}`,
    );

    // The sweeps, in the steps a client takes: begin, which leaves a mark that
    // whatever can add a reference removes; the walk; and removals of the
    // digests it names. Those it names are the run's own.
    const removal = (id, walked, digests, last) => sweeping(`&sweep=${encodeURIComponent(id)}`, { digests, walked, ...(last ? { last } : {}) });
    const [begun, begunBody] = await sweeping('');
    ok(
      'a sweep begins with an id',
      begun.status === 200 && hasProtocolHeader(begun) && begunBody.ok === true && typeof begunBody.sweep === 'string' && begunBody.sweep.length > 0,
      `${begun.status} ${JSON.stringify(begunBody).slice(0, 200)}`,
    );
    if (typeof begunBody.sweep !== 'string') {
      log('  skip  the sweeps: the server gave no id to sweep with');
      return;
    }
    const proof = await walkedBy(begunBody.sweep);
    ok("the last page of a sweep's walk says it was walked", typeof proof === 'string' && proof.length > 0, JSON.stringify(proof));
    if (typeof proof !== 'string') {
      log('  skip  the removals: the server gave nothing to remove with');
      return;
    }
    const [unwalked, unwalkedBody] = await removal(begunBody.sweep, undefined, [KEEP_DIGEST, DROP_DIGEST], true);
    const [wrongProof] = await removal(begunBody.sweep, 'zzzz-verify', [KEEP_DIGEST, DROP_DIGEST], true);
    const afterUnwalked = await walk(`&project=${SWEPT}`);
    ok(
      "a removal without the walk's word for it is 400, and removes nothing, whatever it names",
      unwalked.status === 400 && wrongProof.status === 400 && rowsOf(afterUnwalked.pages).length === 2,
      `${unwalked.status} ${JSON.stringify(unwalkedBody).slice(0, 200)}; ${wrongProof.status}; ${rowsOf(afterUnwalked.pages).length} blobs left`,
    );
    await missingIn([]);
    const [stopped, stoppedBody] = await removal(begunBody.sweep, proof, [DROP_DIGEST], true);
    const [stoppedWalk] = await api(`/api/captures?view=blobs&project=${SWEPT}&sweep=${encodeURIComponent(begunBody.sweep)}`);
    const afterStopped = await missingIn([KEEP_DIGEST, DROP_DIGEST]);
    ok(
      'a write to the project stops a sweep, whose removal is 409 with Retry-After and removes nothing',
      stopped.status === 409 && size(stoppedBody.retryAfter) && stopped.headers.get('retry-after') === String(stoppedBody.retryAfter) && sameJson(afterStopped, []),
      `${stopped.status} ${JSON.stringify(stoppedBody).slice(0, 200)}; have ${JSON.stringify(afterStopped)}`,
    );
    ok('a page of the walk of a stopped sweep is 409', stoppedWalk.status === 409, stoppedWalk.status);

    // What the mark is there for. Each write lands with the walk done and the
    // sweep about to remove the blob it concerns: a server whose chunk or
    // blob left the mark alone would remove a blob a chunk refers to, and a
    // run with no chunk in this gap would certify it.
    const DURING = `zzzz-verify ${RUN} referred to during a sweep`;
    const DURING_DIGEST = sha(DURING);
    sweptDigests.push(DURING_DIGEST);
    const stopsSweep = async (write) => {
      const [, { sweep: during }] = await sweeping('');
      const proved = await walkedBy(during ?? 'zzzz-verify');
      const [written] = await write();
      const [res] = await removal(during ?? 'zzzz-verify', proved, [DURING_DIGEST], true);
      const left = await missingIn([DURING_DIGEST]);
      return [written, res, left];
    };
    const uploadDuring = () => swept({ op: 'blob', digest: DURING_DIGEST, bytes: Buffer.byteLength(DURING), text: DURING });
    await uploadDuring();
    {
      const [written, res, left] = await stopsSweep(uploadDuring);
      ok('a blob stops a sweep: its removal is 409, and removes nothing', written === 200 && res.status === 409 && sameJson(left, []), `${written} ${res.status}; have ${JSON.stringify(left)}`);
    }
    {
      made.add(`${SWEPT}/${DURING_ID}`);
      await uploadDuring();
      await post({ op: 'start', captureId: DURING_ID, project: SWEPT, label: 'verify' });
      const content = ref(DURING_DIGEST, { size: Buffer.byteLength(DURING), mimeType: 'text/plain' });
      content._blob.bytes = Buffer.byteLength(DURING);
      const [written, res, left] = await stopsSweep(() => post({ op: 'chunk', captureId: DURING_ID, project: SWEPT, seq: 1, pages: [], entries: [referring(12, content)] }));
      const [, read] = await api(`/api/captures/${DURING_ID}?project=${SWEPT}`);
      const body = read?.log?.entries?.[0]?.response?.content;
      ok(
        'a chunk with references stops a sweep: its removal is 409, and the blob it refers to stays and reads back',
        written === 200 && res.status === 409 && sameJson(left, []) && body?.text === DURING && !body?._blobMissing,
        `${written} ${res.status}; have ${JSON.stringify(left)}; ${JSON.stringify(body).slice(0, 200)}`,
      );
      await fetch(`${BASE}/api/captures?id=${DURING_ID}&project=${SWEPT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': secret } });
    }

    const [, firstBody] = await sweeping('');
    const firstWalked = await walkedBy(firstBody.sweep ?? 'zzzz-verify');
    const [, secondBody] = await sweeping('');
    const [replaced] = await removal(firstBody.sweep ?? 'zzzz-verify', firstWalked, [DROP_DIGEST], true);
    ok('a sweep begun after another stops the first', replaced.status === 409, replaced.status);
    const id = secondBody.sweep ?? 'zzzz-verify';
    const proved = await walkedBy(id);
    const [noList] = await sweeping(`&sweep=${encodeURIComponent(id)}`, { digests: 'all', walked: proved });
    ok('a removal without a list of digests is 400', noList.status === 400, noList.status);
    const [tooMany] = await removal(id, proved, Array(1001).fill(DROP_DIGEST));
    ok('a removal of more than 1,000 digests is 400', tooMany.status === 400, tooMany.status);
    const [malformed] = await removal(id, proved, ['sha256:zzzz']);
    ok('a removal of a malformed digest is 400', malformed.status === 400, malformed.status);
    // `removed` says a digest is no longer stored, and a store whose delete
    // succeeds either way cannot tell whether it ever was, so it may list this one.
    const ghost = sha(`zzzz-verify ${RUN} never uploaded`);
    const [absent, absentBody] = await removal(id, proved, [ghost]);
    ok('a removal of a blob the project lacks removes nothing else', absent.status === 200 && Array.isArray(absentBody.removed) && absentBody.removed.every((digest) => digest === ghost), `${absent.status} ${JSON.stringify(absentBody).slice(0, 200)}`);
    const [removed, removedBody] = await removal(id, proved, [DROP_DIGEST], true);
    const afterRemoval = await missingIn([KEEP_DIGEST, DROP_DIGEST]);
    ok(
      'a removal removes the blobs it names and no other, and says which',
      removed.status === 200 && hasProtocolHeader(removed) && removedBody.ok === true && sameJson(removedBody.removed, [DROP_DIGEST]) && sameJson(afterRemoval, [DROP_DIGEST]),
      `${removed.status} ${JSON.stringify(removedBody).slice(0, 200)}; have ${JSON.stringify(afterRemoval)}`,
    );

    await fetch(`${BASE}/api/captures?id=${SWEPT_ID}&project=${SWEPT}`, { method: 'DELETE', headers: { 'x-netcapture-secret': secret } });
    const afterDelete = refsOf((await walk(`&project=${SWEPT}`)).pages);
    ok("a capture's references are deleted with it", !afterDelete.includes(KEEP_DIGEST), JSON.stringify(afterDelete).slice(0, 200));
    const [, lastBody] = await sweeping('');
    await removal(lastBody.sweep ?? 'zzzz-verify', await walkedBy(lastBody.sweep ?? 'zzzz-verify'), [KEEP_DIGEST, DURING_DIGEST], true);
    const emptied = await walk('');
    ok(
      'a project whose blobs a sweep removed is no longer in view=blobs',
      emptied.res.status === 200 && !totalsOf(emptied.pages).some((row) => row?.project === SWEPT),
      JSON.stringify(emptied.body).slice(0, 300),
    );
  });

  // --- unrecognised fields --------------------------------------------------
  //
  // Version 1 has always required servers to ignore fields they do not
  // recognise: it is how the protocol grows without a new version, since a
  // client sends a field added later to every server. A server that refuses
  // one is not unsafe, but it breaks clients that send fields added to
  // version 1 after it was written. Earlier versions of this suite did not
  // test it, so its checks are reported under their own heading.
  await guarded(async () => {
    section('unrecognised fields');
    const unrecognised = { zzzzVerifyUnrecognised: { marker: FIELD_MARKER, list: [1, 'two', { three: 3 }], none: null } };
    const [s1, s1Body] = await post({ op: 'start', captureId: FIELDS_ID, project: PROJECT, label: 'verify', ...unrecognised });
    ok('a start with an unrecognised field returns 200', s1 === 200 && s1Body.capture?.id === FIELDS_ID, `${s1} ${JSON.stringify(s1Body).slice(0, 160)}`);
    // So that the checks below do not depend on the one above.
    if (s1 !== 200) await post({ op: 'start', captureId: FIELDS_ID, project: PROJECT, label: 'verify' });

    const url = 'https://app.example.test/fields';
    const [c1, c1Body] = await post({
      op: 'chunk',
      captureId: FIELDS_ID,
      project: PROJECT,
      seq: 1,
      entries: [entry(0, url, 200, '{}')],
      pages: [],
      zzzzVerifyUnrecognised: [{ marker: FIELD_MARKER, request: { url: `${url}/${FIELD_MARKER}` } }],
    });
    ok('a chunk with an unrecognised field returns 200', c1 === 200, `${c1} ${JSON.stringify(c1Body).slice(0, 160)}`);
    if (c1 !== 200) {
      await post({ op: 'chunk', captureId: FIELDS_ID, project: PROJECT, seq: 1, entries: [entry(0, url, 200, '{}')], pages: [] });
    }

    const [, index] = await api(`/api/captures/${FIELDS_ID}?project=${PROJECT}&view=index`);
    ok(
      'an unrecognised chunk field does not change the index',
      index?.count === 1 && index.entries?.length === 1 && index.entries[0].url === url && !JSON.stringify(index.entries).includes(FIELD_MARKER),
      JSON.stringify(index?.entries ?? index).slice(0, 200),
    );
  });

  // --- 6. v1 clarifications -------------------------------------------------
  //
  // Names made only of dots (docs/protocol.md, Names). The name pattern admits
  // ".", ".." and "...", and a server that takes ".." as a path segment reads,
  // writes and deletes outside the capture it is asked for: a delete with
  // project ".." and id "captures" removed every capture on the reference
  // server of 1.0.0.
  //
  // These checks must not do that to a server that still accepts such names,
  // so each request is one whose effect there is known. The read goes first
  // and changes nothing: such a server looks for the capture outside the
  // project and answers 404. A refused read says nothing about uploads, since
  // a server may check names on some routes only, so each start, which such
  // a server would write outside the capture, is sent only once a finish with
  // the same names was refused. A finish writes nothing to a capture that
  // does not exist, and both pairs of names resolve, as a path, to a capture
  // under a name unique to this run, which no server holds. That is why the
  // dot-only id is "." in a project of that name rather than "..", which
  // resolves to captures/ itself. The delete names an id no server holds,
  // unique to this run, so that resolved as a path it reaches nothing. A
  // delete with a dot-only id is never sent: on such a server it removes a
  // whole project.
  await guarded(async () => {
    section('v1 clarifications');
    const [probe] = await api(`/api/captures/${PROBE_ID}?project=..&view=index`);
    ok('a read with project ".." returns 400', probe.status === 400, probe.status);
    for (const [what, names] of [
      ['a captureId made only of dots', { captureId: '.', project: DOTS_ID }],
      ['project ".."', { captureId: DOTS_ID, project: '..' }],
    ]) {
      const [finish] = await post({ op: 'finish', ...names, entries: 0, chunks: 0 });
      ok(`a finish with ${what} returns 400`, finish === 400, finish);
      if (finish === 400) {
        const [start] = await post({ op: 'start', ...names });
        ok(`a start with ${what} returns 400`, start === 400, start);
      } else {
        log(`       the start with ${what} was not sent: this server would write it outside the capture`);
      }
    }
    const del = await fetch(`${BASE}/api/captures?id=${DOTS_ID}&project=..`, {
      method: 'DELETE',
      headers: { 'x-netcapture-secret': secret },
    });
    ok('a delete with project ".." returns 400', del.status === 400, del.status);
  });

  // --- 7. the browse page, if there is one -----------------------------------
  //
  // Optional. The page is a shell anyone can load, so a server that offers one
  // must keep the secret out of it.
  await guarded(async () => {
    if (typeof caps?.ui !== 'string') return;
    section('web ui');
    exercised.ui = true;
    const res = await fetch(`${BASE}${caps.ui}`);
    const html = await res.text();
    ok('the page returns 200 without a secret', res.status === 200, res.status);
    ok('the page is text/html', (res.headers.get('content-type') || '').includes('text/html'), res.headers.get('content-type'));
    ok('the page does not contain the secret', !html.includes(secret));
  });

  // --- 8. cleanup ----------------------------------------------------------
  await guarded(async () => {
    section('cleanup');
    const del = (project, id) =>
      fetch(`${BASE}/api/captures?id=${id}&project=${project}`, {
        method: 'DELETE',
        headers: { 'x-netcapture-secret': secret },
      });
    for (const [project, id, expect] of [
      [PROJECT, ID, 4],
      [OTHER_PROJECT, OTHER_ID, 2],
      ['default', DEFAULT_ID, 1],
      [PROJECT, FIELDS_ID, 2],
      [PROJECT, POLICY_ID, 1],
      [PROJECT, POLICY_DROPPED_ID, 1],
      [PROJECT, EVENTS_ID, 7],
      [OTHER_PROJECT, EVENTS_ID, 2],
      // The metadata, five or six chunks, and a pages file.
      [PROJECT, BLOBS_ID, 7],
    ]) {
      const res = await del(project, id);
      // A capture of a section that did not run is deleted all the same, in
      // case an earlier run left it, and not checked.
      const optional = [POLICY_ID, POLICY_DROPPED_ID, EVENTS_ID, BLOBS_ID].includes(id);
      if (optional && !made.has(project === PROJECT ? id : `${project}/${id}`)) continue;
      const body = await res.json().catch(() => ({}));
      ok(`delete removes ${id}${optional && project !== PROJECT ? ` in ${project}` : ''}`, body.ok && body.removed >= expect, JSON.stringify(body));
      if (id === ID) ok('the delete response carries x-netcapture-protocol', hasProtocolHeader(res), res.headers.get('x-netcapture-protocol'));
    }
    // The blobs section deletes its capture in SWEPT, and sweeps SWEPT
    // empty; again here, unchecked, in case the section stopped before.
    if (made.has(`${SWEPT}/${SWEPT_ID}`)) {
      await del(SWEPT, SWEPT_ID);
      await del(SWEPT, DURING_ID);
      const [, { sweep: id }] = await sweeping('').catch(() => [null, {}]);
      if (id) await sweeping(`&sweep=${encodeURIComponent(id)}`, { digests: sweptDigests, walked: await walkedBy(id).catch(() => undefined), last: true }).catch(() => {});
    }
    // Started again after its delete, a capture has none of its events.
    if (made.has(EVENTS_ID)) {
      await post({ op: 'start', captureId: EVENTS_ID, project: PROJECT, label: 'verify' });
      const [, again] = await api(`/api/captures/${EVENTS_ID}?project=${PROJECT}&view=events`);
      await del(PROJECT, EVENTS_ID);
      ok('delete removes events', again?.count === 0 && Array.isArray(again?.events) && again.events.length === 0, String(JSON.stringify(again)).slice(0, 200));
    }
    const twice = await del(PROJECT, ID);
    const twiceBody = await twice.json().catch(() => ({}));
    ok('deleting an unknown capture returns 200 with removed: 0', twice.status === 200 && twiceBody.removed === 0, JSON.stringify(twiceBody));
    const noId = await fetch(`${BASE}/api/captures?project=${PROJECT}`, {
      method: 'DELETE',
      headers: { 'x-netcapture-secret': secret },
    });
    ok('delete without id returns 400', noId.status === 400, noId.status);
    const [gone] = await api(`${CAP}&view=index`);
    ok('a deleted capture returns 404', gone.status === 404, gone.status);
    if (views().includes('projects')) {
      const [, after] = await api('/api/captures?view=projects');
      const left = (after.projects || []).map((p) => p.project).filter((p) => p.startsWith('zzzz-verify'));
      ok('a project without captures is not listed', left.length === 0, left.join(','));
    }
  });

  return { checks, failures, capabilities: caps, exercised };
}

// Direct run (`node verify.mjs <url>`) rather than through the CLI. False when
// the CLI imports this file, so that path is unchanged.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const usage = 'usage: NETCAPTURE_SECRET=<secret> node verify.mjs <server url> [--assume <section>[,...]]';
  const args = process.argv.slice(2);
  let assume;
  try {
    assume = parseAssume(assumeArg(args));
  } catch (err) {
    console.error(`${usage}\n${err.message}`);
    process.exit(2);
  }
  const target = args.find((arg, i) => !arg.startsWith('--') && args[i - 1] !== '--assume');
  const secret = process.env.NETCAPTURE_SECRET;
  if (!target || !secret) {
    console.error(usage);
    process.exit(2);
  }
  console.log(`verifying ${target.replace(/\/+$/, '')}`);
  const { checks, failures, exercised } = await verify({ base: target, secret, assume });
  if (failures.length) {
    console.log(`\n${failures.length} of ${checks} checks failed:`);
    for (const name of failures) console.log(`  · ${name}`);
    console.log('\nSee docs/protocol.md for the requirement behind each check.');
    process.exit(1);
  }
  console.log(`\nAll ${checks} checks passed. ${conformanceLine(target, exercised)}.`);
}
