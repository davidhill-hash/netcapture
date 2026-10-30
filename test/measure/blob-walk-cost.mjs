// What a walk and a sweep of a large project cost a server, request by
// request, on real files: the numbers docs/self-hosting.md gives for the
// bound on `view=blobs` and on a sweep's removals (design, principle 8: every
// server operation answers well within 20 seconds).
//
//   node test/measure/blob-walk-cost.mjs [--refs 100000] [--blobs 20000] [--digests 2] [--old <server.mjs>]
//
// Not part of `npm test`: it makes a few hundred thousand small files in a
// temporary directory, which it removes, and writes no live data. It starts
// the reference server on a free port of 127.0.0.1, and when it has been built
// (`npm run build`) the application, on the same files, and prints each one's
// requests: how many of each, and the median and the longest. `--digests` is
// how many digests each refs file lists: 140 makes the 10 KB files with which
// 200 of them reach the 2 MB a page reads, the most a page can be asked to
// read. `--old` names another reference server to run against the same files,
// as the release before a change: its one `view=blobs` request is timed, for
// comparison.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applicationBuilt, startApplication } from '../../reference-server/tests/helpers.mjs';

const SECRET = 'test-secret';
const args = process.argv.slice(2);
const flag = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const REFS = Number(flag('refs', 100_000));
const BLOBS = Number(flag('blobs', 20_000));
const DIGESTS = Number(flag('digests', 2));
const OLD = flag('old', null);
/** How many captures the refs files are spread over: fifty seqs each. */
const CAPTURES = Math.ceil(REFS / 50);
const hex = (text) => createHash('sha256').update(text).digest('hex');
const pad = (n) => String(n).padStart(6, '0');
const PROJECT = 'acme-shop';
const FEATURES = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
const ms = (n) => `${n.toFixed(n < 10 ? 1 : 0)} ms`;

/** What one kind of request took. */
function times(rows) {
  const sorted = [...rows].sort((a, b) => a - b);
  return { requests: rows.length, median: sorted[Math.floor(rows.length / 2)] ?? 0, longest: sorted.at(-1) ?? 0, total: rows.reduce((sum, n) => sum + n, 0) };
}

/** Runs `tasks`, functions that return promises, `limit` at a time. */
async function inParallel(tasks, limit = 64) {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) await tasks[next++]();
  };
  await Promise.all(Array.from({ length: limit }, worker));
}

/** Writes the project straight into `dir`, as uploads leave it: every refs file with its chunk, and BLOBS blobs, two days old. */
async function makeProject(dir) {
  const started = Date.now();
  const old = new Date(Date.now() - 2 * 86_400_000);
  const referred = (n) => `sha256:${hex(`blob ${n % BLOBS}`)}`;
  const tasks = [];
  for (let refs = 0; refs < REFS; refs++) {
    tasks.push(async () => {
      const id = `20261028T${String(Math.floor(refs / 50)).padStart(7, '0')}Z-cost`;
      const seq = refs % 50 + 1;
      const capture = join(dir, 'captures', PROJECT, id);
      await mkdir(join(capture, 'refs', pad(seq)), { recursive: true });
      await mkdir(join(capture, 'chunks'), { recursive: true });
      await writeFile(join(capture, 'refs', pad(seq), `${hex(`refs ${refs}`)}.json`), JSON.stringify(Array.from({ length: DIGESTS }, (_, n) => referred(refs + n))));
      await writeFile(join(capture, 'chunks', `${pad(seq)}.json`), '[]');
      if (seq === 1) await writeFile(join(capture, 'meta.json'), JSON.stringify({ id, project: PROJECT, label: 'cost', startedAt: new Date(0).toISOString(), status: 'finished' }));
    });
  }
  for (let n = 0; n < BLOBS; n++) {
    tasks.push(async () => {
      const name = hex(`blob ${n}`);
      const path = join(dir, 'blobs', PROJECT, 'sha256', name.slice(0, 2), name);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, `blob ${n}`);
      await utimes(path, old, old);
    });
  }
  // 1,500 blobs no capture refers to, which take a sweep two removals.
  for (let n = 0; n < 1500; n++) {
    tasks.push(async () => {
      const name = hex(`unreferenced ${n}`);
      const path = join(dir, 'blobs', PROJECT, 'sha256', name.slice(0, 2), name);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, `unreferenced ${n}`);
      await utimes(path, old, old);
    });
  }
  await inParallel(tasks);
  console.log(`made ${REFS.toLocaleString('en-US')} refs files of ${DIGESTS} digests each in ${CAPTURES.toLocaleString('en-US')} captures and ${(BLOBS + 1500).toLocaleString('en-US')} blobs in ${((Date.now() - started) / 1000).toFixed(0)} s`);
}

const headers = { 'x-netcapture-secret': SECRET };

/** One timed request of view=blobs: [milliseconds, status, body]. */
async function timed(base, query, init = {}) {
  const from = performance.now();
  const res = await fetch(`${base}/api/captures?${query}`, { headers, ...init });
  const body = await res.json();
  return [performance.now() - from, res.status, body];
}

/** A whole sweep, timed request by request. */
async function measure(label, base) {
  const walk = { blobs: [], refs: [] };
  const [beginMs, , begun] = await timed(base, `view=blobs&project=${PROJECT}`, { method: 'DELETE' });
  const blobs = new Map();
  const referred = new Set();
  let cursor;
  let files = 0;
  let walked;
  do {
    const [took, status, page] = await timed(base, `view=blobs&project=${PROJECT}&sweep=${begun.sweep}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    if (status !== 200) throw new Error(`a page answered ${status}: ${JSON.stringify(page)}`);
    (page.blobs.length ? walk.blobs : walk.refs).push(took);
    for (const blob of page.blobs) blobs.set(blob.digest, blob);
    for (const digest of page.refs) referred.add(digest);
    files += page.refs.length;
    cursor = page.cursor;
    walked = page.walked;
  } while (cursor);
  const chosen = [...blobs.values()].filter((blob) => !referred.has(blob.digest)).map((blob) => blob.digest);
  const removals = [];
  for (let at = 0; at === 0 || at < chosen.length; at += 1000) {
    const last = at + 1000 >= chosen.length;
    const [took, status, body] = await timed(base, `view=blobs&project=${PROJECT}&sweep=${begun.sweep}`, { method: 'DELETE', body: JSON.stringify({ digests: chosen.slice(at, at + 1000), last, walked }) });
    if (status !== 200) throw new Error(`a removal answered ${status}: ${JSON.stringify(body)}`);
    removals.push(took);
  }
  console.log(`${label}: ${blobs.size.toLocaleString('en-US')} blobs, ${referred.size.toLocaleString('en-US')} digests referred to, ${chosen.length.toLocaleString('en-US')} removed`);
  console.log(`  begin                1 request   ${ms(beginMs)}`);
  for (const [what, rows] of [['pages of blobs', walk.blobs], ['pages of refs', walk.refs], ['removals', removals]]) {
    const { requests, median, longest, total } = times(rows);
    console.log(`  ${what.padEnd(20)} ${String(requests).padStart(4)} requests  median ${ms(median)}  longest ${ms(longest)}  in all ${(total / 1000).toFixed(1)} s`);
  }
  return { files };
}

async function startOld(dir) {
  const child = spawn(process.execPath, ['--import', new URL('../e2e/lib/listen-preload.mjs', import.meta.url).href, OLD, dir, '--port', '0'], {
    env: { PATH: process.env.PATH, NETCAPTURE_SECRET: SECRET, ...FEATURES },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const port = await new Promise((resolve, reject) => {
    child.on('message', (msg) => msg?.listening && resolve(msg.listening));
    child.once('exit', (code) => reject(new Error(`the old server exited: ${code}`)));
  });
  return {
    base: `http://127.0.0.1:${port}`,
    stop: () => {
      child.removeAllListeners('exit');
      child.kill('SIGTERM');
    },
  };
}

const dir = await mkdtemp(join(tmpdir(), 'netcapture-walk-cost-'));
try {
  await makeProject(dir);
  if (OLD) {
    const old = await startOld(dir);
    try {
      const [took, status, body] = await timed(old.base, `view=blobs&project=${PROJECT}`);
      console.log(`before, one request of view=blobs: ${ms(took)} (${status}, ${body.blobs?.toLocaleString?.('en-US')} blobs)`);
    } finally {
      old.stop();
    }
  }
  // On the same files, one server after the other: a sweep removes what the
  // first could, so the blobs it removes are made again for the second.
  for (const [label, start] of [
    ['reference server', () => startOnFiles()],
    ...(applicationBuilt() ? [['application', () => startAppOnFiles()]] : []),
  ]) {
    await restoreUnreferenced();
    const running = await start();
    try {
      await measure(label, running.base);
    } finally {
      await running.stop();
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

async function restoreUnreferenced() {
  const old = new Date(Date.now() - 2 * 86_400_000);
  const tasks = [];
  for (let n = 0; n < 1500; n++) {
    tasks.push(async () => {
      const name = hex(`unreferenced ${n}`);
      const path = join(dir, 'blobs', PROJECT, 'sha256', name.slice(0, 2), name);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, `unreferenced ${n}`);
      await utimes(path, old, old);
    });
  }
  await inParallel(tasks);
}

/** The reference server on the files made above. */
async function startOnFiles() {
  const SERVER = new URL('../../reference-server/server.mjs', import.meta.url).pathname;
  const child = spawn(process.execPath, [SERVER, dir, '--host', '127.0.0.1', '--port', '0'], {
    env: { PATH: process.env.PATH, NETCAPTURE_SECRET: SECRET, ...FEATURES },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = new Promise((done) => child.once('exit', done));
  const port = await new Promise((resolve) => {
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (piece) => {
      out += piece;
      const said = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if (said) resolve(said[1]);
    });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

/** The application on the files made above, which it is told to keep. */
async function startAppOnFiles() {
  const app = await startApplication({ secret: SECRET, env: { ...FEATURES, NETCAPTURE_DIR: dir }, name: 'netcapture-walk-cost-app-' });
  return app;
}
