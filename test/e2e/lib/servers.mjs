// The servers a scenario records to and loads pages from: the reference
// server and the application, each run as a process of its own; an ingest
// proxy that sits in front of one to log, hold back or refuse what the
// extension uploads; and the fixture site.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { startSite } from '../../site/server.mjs';
import { HOST, REFERENCE_SERVER, REPO, SECRET, freePort, killPid, own } from './processes.mjs';
import { waitFor, withTimeout } from './util.mjs';

const PRELOAD = new URL('./listen-preload.mjs', import.meta.url).href;

/**
 * Start a reference server (this checkout's, or `script`, such as release
 * 1.0.0's) on a free port of 127.0.0.1, with captures in `dataDir`.
 *
 * env adds variables (NETCAPTURE_MAX_CHUNK_BYTES, ...); NETCAPTURE_SECRET is
 * SECRET unless env says otherwise. `port` reuses a port, for a server that is
 * stopped and started again at the same address, as the extension knows it.
 * `imports` are more modules to preload, by URL. Resolves to { url, port,
 * dataDir, pid, logFile, stop }.
 */
export async function startReferenceServer({ dataDir, env = {}, script = REFERENCE_SERVER, port = 0, imports = [] } = {}) {
  if (!dataDir) throw new Error('startReferenceServer: dataDir is required');
  dataDir = resolve(dataDir); // the server resolves a relative path against its own cwd
  await mkdir(dataDir, { recursive: true });
  const logFile = join(dataDir, 'reference-server.log');
  const log = createWriteStream(logFile, { flags: 'a' });
  const preloads = [PRELOAD, ...imports].flatMap((url) => ['--import', url]);
  const child = spawn(process.execPath, [...preloads, script, dataDir, '--port', String(port)], {
    cwd: dataDir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NETCAPTURE_SECRET: SECRET, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  const stop = async () => {
    disown();
    await killPid(child.pid);
    await withTimeout(exited, 5000, { fallback: null });
    log.end();
  };
  const disown = own(child.pid, stop);
  try {
    // The preload reports the port the server got (see listen-preload.mjs).
    const listening = await withTimeout(
      new Promise((resolveP, reject) => {
        child.on('message', (msg) => msg?.listening && resolveP(msg.listening));
        child.once('exit', (code, signal) => reject(new Error(`reference server exited (${code ?? signal}); see ${logFile}`)));
        child.once('error', reject);
      }),
      10_000,
      { message: `reference server did not start listening within 10 s; see ${logFile}` },
    );
    const url = `http://${HOST}:${listening}`;
    return { url, port: listening, dataDir, pid: child.pid, logFile, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/**
 * Start the application (`next start`) on a free port of 127.0.0.1 with
 * filesystem storage in `dataDir`. It must have been built (`npm run
 * build`). NETCAPTURE_DIR and NETCAPTURE_SECRET are set here, and override
 * any value Next.js would load from an .env file in the checkout; `env` adds
 * variables, and may be a function of the port, for one that names the
 * server's address. Resolves to { url, port, dataDir, pid, logFile, stop }.
 */
export async function startApp({ dataDir, env = {} } = {}) {
  if (!dataDir) throw new Error('startApp: dataDir is required');
  if (!existsSync(join(REPO, '.next', 'BUILD_ID'))) {
    throw new Error('the application is not built; run `npm run build` first');
  }
  dataDir = resolve(dataDir);
  await mkdir(dataDir, { recursive: true });
  const logFile = join(dataDir, 'app.log');
  const log = createWriteStream(logFile, { flags: 'a' });
  // next start cannot report the port it picked, so it is given one.
  const port = await freePort();
  const next = join(REPO, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(process.execPath, [next, 'start', '--hostname', HOST, '--port', String(port)], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NEXT_TELEMETRY_DISABLED: '1',
      NETCAPTURE_SECRET: SECRET,
      NETCAPTURE_DIR: dataDir,
      ...(typeof env === 'function' ? env(port) : env),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  let exit = null;
  child.once('exit', (code, signal) => (exit = code ?? signal));
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  const stop = async () => {
    disown();
    await killPid(child.pid);
    await withTimeout(exited, 5000, { fallback: null });
    log.end();
  };
  const disown = own(child.pid, stop);
  const url = `http://${HOST}:${port}`;
  try {
    // Ready is when it answers the handshake; it prints no machine-readable line.
    await waitFor(
      async () => {
        if (exit != null) throw Object.assign(new Error(`the application exited (${exit}); see ${logFile}`), { fatal: true });
        const res = await fetch(`${url}/api/ingest`).catch(() => null);
        return res?.ok;
      },
      { timeout: 60_000, interval: 100, what: `the application on ${url}`, stopOn: (err) => err?.fatal },
    );
    return { url, port, dataDir, pid: child.pid, logFile, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/**
 * A capture's index straight from a server's API: the rows `netcapture index`
 * prints, as JSON ({ n, method, url, status, type, size, hasBody, ... }).
 * Resolves to [] while the capture does not exist.
 */
export async function serverIndex({ url, captureId, project = 'default', secret = SECRET }) {
  const res = await fetch(`${url}/api/captures/${encodeURIComponent(captureId)}?project=${encodeURIComponent(project)}&view=index`, {
    headers: { 'x-netcapture-secret': secret },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`index ${res.status}: ${await res.text()}`);
  return (await res.json()).entries;
}

// ---------------------------------------------------------------------------
// Fixture site
// ---------------------------------------------------------------------------

/**
 * The fixture site (test/site/server.mjs) on free ports, stopped by
 * cleanup(). Its pages are reached by name (site.url('/blank'),
 * site.url('/child', 'app')), which only the browsers launchChrome() starts
 * resolve.
 */
export async function startFixtureSite(options = {}) {
  const site = await startSite(options);
  const stop = site.stop;
  const disown = own(null, () => stop());
  site.stop = async () => {
    disown();
    await stop();
  };
  return site;
}

// ---------------------------------------------------------------------------
// Ingest proxy
// ---------------------------------------------------------------------------

const HOP_BY_HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer'];

/** The digest a body refers to when it is a blob reference (a `_blob` and no `text`), or null. */
const referenceOf = (holder) => (holder && typeof holder === 'object' && !('text' in holder) && typeof holder._blob?.digest === 'string' ? holder._blob.digest : null);

/**
 * An HTTP proxy on a free port of 127.0.0.1 in front of `target` (a server
 * URL), which the extension is pointed at instead of the server itself.
 *
 * Every request is logged in `rows`, announced as a 'received' event on
 * arrival and as a 'row' event once answered: { at, method, path, bytes,
 * phase, status, releasedAt, respondedAt }, plus, for an ingest POST whose
 * body it can read, { op, captureId, project, seq, entries, pages, urls, raw
 * (decoded bytes), redacted }, and of the blobs feature `digests` (a have's),
 * `digest` (a blob's), `blobs` (the digest each of a chunk's entries' response
 * bodies refers to, in order, null for a body inline), `references` (the
 * distinct digests its entries refer to, request bodies' included) and
 * `reply` (what the server answered, as JSON). `phase` is whatever proxy.phase held when the request arrived, so a
 * scenario can tell which step sent it.
 *
 * hold(row) may return a number of milliseconds to keep a request before
 * forwarding it, or a promise to keep it until that settles, for a scenario
 * that releases it after a step of its own (releasedAt stays null until
 * then). refuse(row) may return {
 * status, headers, body } to answer without forwarding, as a proxy with its
 * own body-size limit does. rewrite(row, reply) may return another JSON
 * reply for the client than the server's, as a server that answers without
 * a member of the reply does.
 */
export async function startIngestProxy({ target, hold = () => 0, refuse = () => null, rewrite = null } = {}) {
  const upstream = new URL(target);
  const proxy = new EventEmitter();
  proxy.setMaxListeners(50);
  proxy.rows = [];
  proxy.phase = null;
  const timers = new Set();
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    const row = {
      at: Date.now(),
      method: req.method,
      path: req.url,
      bytes: body.length,
      phase: proxy.phase,
      status: null,
      releasedAt: null,
      respondedAt: null,
    };
    if (req.method === 'POST' && req.url.startsWith('/api/ingest')) {
      try {
        const raw = req.headers['x-netcapture-encoding'] === 'gzip' ? gunzipSync(body) : body;
        const payload = JSON.parse(raw.toString('utf8'));
        Object.assign(row, {
          raw: raw.length,
          op: payload.op ?? null,
          captureId: payload.captureId ?? null,
          project: payload.project ?? null,
          seq: payload.seq ?? null,
          entries: Array.isArray(payload.entries) ? payload.entries.length : null,
          pages: Array.isArray(payload.pages) ? payload.pages.length : null,
          events: Array.isArray(payload.events) ? payload.events.length : null,
          urls: Array.isArray(payload.entries) ? payload.entries.map((e) => e?.request?.url) : null,
          redacted: payload.redacted,
          // The payload's top-level fields, to tell what a client sent from what a server kept.
          fields: Object.keys(payload),
          digests: Array.isArray(payload.digests) ? payload.digests : null,
          digest: typeof payload.digest === 'string' ? payload.digest : null,
          blobs: Array.isArray(payload.entries) ? payload.entries.map((e) => referenceOf(e?.response?.content)) : null,
          references: Array.isArray(payload.entries)
            ? [...new Set(payload.entries.flatMap((e) => [referenceOf(e?.response?.content), referenceOf(e?.request?.postData)]).filter(Boolean))]
            : null,
        });
      } catch (err) {
        row.parseError = String(err);
      }
    }
    proxy.rows.push(row);
    proxy.emit('received', row);
    const answer = (status, headers, out) => {
      row.status = status;
      res.writeHead(status, headers);
      res.end(out);
      row.respondedAt = Date.now();
      proxy.emit('row', row);
    };
    const refusal = refuse(row);
    if (refusal) {
      row.releasedAt = Date.now();
      return answer(refusal.status, { 'content-type': 'text/plain', ...refusal.headers }, refusal.body ?? '');
    }
    const delay = hold(row) || 0;
    if (typeof delay?.then === 'function') {
      await Promise.resolve(delay).catch(() => {});
    } else if (delay) {
      await new Promise((resolveP) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          resolveP();
        }, delay);
        timers.add(timer);
      });
    }
    row.releasedAt = Date.now();
    const headers = { ...req.headers, host: upstream.host, 'content-length': String(body.length) };
    for (const name of HOP_BY_HOP) delete headers[name];
    const forward = httpRequest({ host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers }, (up) => {
      const out = [];
      up.on('data', (chunk) => out.push(chunk));
      up.on('end', () => {
        const replyHeaders = { ...up.headers };
        for (const name of HOP_BY_HOP) delete replyHeaders[name];
        let data = Buffer.concat(out);
        if (row.op) {
          try {
            row.reply = JSON.parse(data.toString('utf8'));
          } catch {
            /* not JSON */
          }
          const rewritten = row.reply !== undefined && rewrite ? rewrite(row, row.reply) : null;
          if (rewritten) data = Buffer.from(JSON.stringify(rewritten));
        }
        replyHeaders['content-length'] = String(data.length);
        answer(up.statusCode, replyHeaders, data);
      });
    });
    forward.on('error', (err) => {
      row.error = String(err);
      if (!res.headersSent) answer(502, { 'content-type': 'text/plain' }, `proxy: ${err.message}`);
    });
    forward.end(body);
  });
  await new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen({ port: 0, host: HOST }, resolveP);
  });
  proxy.url = `http://${HOST}:${server.address().port}`;
  /**
   * The first row, past or future, that `predicate` accepts: once answered
   * (event 'row', the default), or on arrival (event 'received').
   */
  proxy.waitFor = (predicate, { timeout = 15_000, what = 'a request at the proxy', event = 'row' } = {}) =>
    new Promise((resolveP, reject) => {
      const seen = proxy.rows.find((r) => (event === 'row' ? r.respondedAt : true) && predicate(r));
      if (seen) return resolveP(seen);
      const on = (row) => {
        if (!predicate(row)) return;
        clearTimeout(timer);
        proxy.off(event, on);
        resolveP(row);
      };
      const timer = setTimeout(() => {
        proxy.off(event, on);
        reject(new Error(`no ${what} within ${timeout} ms`));
      }, timeout);
      proxy.on(event, on);
    });
  const stop = async () => {
    disown();
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise((resolveP) => server.close(() => resolveP()));
  };
  const disown = own(null, stop);
  proxy.stop = stop;
  return proxy;
}
