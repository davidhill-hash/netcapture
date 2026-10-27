#!/usr/bin/env node
// Runs the browser tests one after another and prints one summary table.
//
//   npm run test:browser                        everything
//   node test/e2e/run.mjs smoke websocket       only these (names as in the table)
//
//   CHROME_PATH=...          the Chrome to test with (see lib/processes.mjs)
//   E2E_OUT=<dir>            where each run's directory and log go; by default
//                            a new directory under the system's temporary one,
//                            removed again when everything passed
//   E2E_KEEP=1               keep the run directories of passing runs too
//   E2E_ITERATIONS=<n>       repeat the race scenarios' rounds n times
//   E2E_TIMEOUT_MIN=<n>      the limit for one run, default 10 minutes
//   E2E_SHARD=<k>/<n>        only shard k of n, for running the shards side by
//                            side, as CI does: the fixture site's test, and
//                            every n-th of the other runs from the k-th on
//
// First the fixture site's own test, so a broken fixture shows up as itself;
// then every scenario in scenarios/, smoke first; then the compatibility
// scenarios that need a browser, from test/compat/. Each is `node <file>`
// with this process's environment and E2E_OUT set to the output directory,
// in which it makes a directory named after itself.
// It ends with a `RESULT {json}` line (see lib/scenario.mjs), which gives
// the checks and the documented Chrome limitations it reported; the fixture
// test's own "ok"/"FAIL" lines are counted instead, and its "skip" lines,
// for a check that could not run on this machine, are neither.
//
// One at a time, because each starts its own browser and some measure time.
// A run past its limit gets SIGTERM, on which it stops what it started, and
// SIGKILL 20 s later. Only the child this script started is ever signalled.
// Exits 1 if any run did not pass.

import { spawn } from 'node:child_process';
import { createWriteStream, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// Not imported from lib/: importing processes.mjs installs signal handlers
// that exit at once, which would leave the running child behind.
const HERE = realpathSync(dirname(fileURLToPath(import.meta.url)));
const REPO = realpathSync(join(HERE, '..', '..'));
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MIN || 10) * 60_000;
const KILL_AFTER_MS = 20_000;
/** How long a run's output pipes may stay open after it exited, held by something it started. */
const PIPE_GRACE_MS = 5000;

const scenarios = (await readdir(join(HERE, 'scenarios')))
  .filter((f) => f.endsWith('.mjs'))
  .sort((a, b) => (a === 'smoke.mjs' ? -1 : b === 'smoke.mjs' ? 1 : a.localeCompare(b)));
const RUNS = [
  { name: 'fixture-site', file: 'test/site/server.test.mjs' },
  ...scenarios.map((f) => ({ name: f.replace(/\.mjs$/, ''), file: `test/e2e/scenarios/${f}` })),
  { name: 'compat-old-reference-server', file: 'test/compat/old-reference-server.mjs' },
  { name: 'compat-old-extension', file: 'test/compat/old-extension.mjs' },
];

const asked = process.argv.slice(2);
const unknown = asked.filter((n) => !RUNS.some((r) => r.name === n));
if (unknown.length) {
  console.error(`unknown run(s): ${unknown.join(', ')}\nknown: ${RUNS.map((r) => r.name).join(', ')}`);
  process.exit(2);
}
const shard = readShard(process.env.E2E_SHARD);
const named = asked.length ? RUNS.filter((r) => asked.includes(r.name)) : RUNS;
// Dealt by their places in RUNS, whichever are named, so that the shards of
// one list never share a run nor leave one out. The fixture site's test is in
// every shard, so a broken fixture shows up as itself in each.
const dealt = RUNS.filter((r) => r.name !== 'fixture-site');
const inShard = (r) => r.name === 'fixture-site' || dealt.indexOf(r) % shard.n === shard.k - 1;
const selected = shard ? named.filter(inShard) : named;

/** E2E_SHARD as { k, n }, or null when it is not set. */
function readShard(value) {
  if (!value) return null;
  const m = /^(\d+)\/(\d+)$/.exec(value);
  const k = Number(m?.[1]);
  const n = Number(m?.[2]);
  if (!m || k < 1 || k > n) {
    console.error(`E2E_SHARD is <k>/<n>, shard k of n with 1 <= k <= n, such as 1/2: not ${JSON.stringify(value)}`);
    process.exit(2);
  }
  return { k, n };
}

const started = Date.now();
const log = (...args) => console.log(`[browser tests ${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s]`, ...args);

let root;
if (process.env.E2E_OUT) {
  await mkdir(process.env.E2E_OUT, { recursive: true });
  root = realpathSync(process.env.E2E_OUT);
} else {
  await mkdir(join(tmpdir(), 'netcapture-e2e'), { recursive: true });
  root = await mkdtemp(join(realpathSync(tmpdir()), 'netcapture-e2e', 'run-'));
}

let current = null;
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`${signal}: stopping ${current ? `the current run (pid ${current.pid})` : 'after this run'}`);
    stopping = true;
    current?.kill('SIGTERM');
  });
}

function runOne(run, logFile) {
  return new Promise((resolve) => {
    const out = createWriteStream(logFile);
    const lines = [];
    let partial = '';
    let timedOut = false;
    let exited = null;
    let done = false;
    let killTimer = null;
    let graceTimer = null;
    const t0 = Date.now();
    const child = spawn(process.execPath, [run.file], {
      cwd: REPO,
      env: { ...process.env, E2E_OUT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    current = child;
    const take = (chunk) => {
      out.write(chunk);
      const parts = (partial + chunk.toString('utf8')).split('\n');
      partial = parts.pop();
      lines.push(...parts);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const limit = setTimeout(() => {
      timedOut = true;
      log(`${run.name}: still running after ${TIMEOUT_MS / 60_000} min, sending SIGTERM to pid ${child.pid}`);
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    }, TIMEOUT_MS);
    const finish = (pipesHeld) => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      clearTimeout(killTimer);
      clearTimeout(graceTimer);
      current = null;
      if (partial) lines.push(partial);
      if (pipesHeld) {
        child.stdout.unref?.();
        child.stderr.unref?.();
      }
      out.end(() => resolve({ ...exited, timedOut, pipesHeld, ms: Date.now() - t0, lines }));
    };
    child.on('error', (err) => {
      exited = { code: null, signal: null, error: String(err) };
      finish(false);
    });
    // The exit, not the closing of the output pipes: a process the run
    // started and left behind would hold those open.
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      graceTimer = setTimeout(() => finish(true), PIPE_GRACE_MS);
    });
    child.on('close', () => finish(false));
  });
}

/** Checks and limitations from a run's output. */
function readOutput(lines) {
  const resultLine = lines.filter((l) => l.startsWith('RESULT {')).at(-1);
  if (resultLine) {
    try {
      const result = JSON.parse(resultLine.slice('RESULT '.length));
      return {
        passed: result.checks.filter((c) => c.pass).length,
        total: result.checks.length,
        failed: result.checks.filter((c) => !c.pass).map((c) => c.name),
        limitations: result.limitations ?? [],
      };
    } catch {
      /* cut short: read as text below */
    }
  }
  const rows = lines.map((l) => l.match(/^\s+(ok|FAIL)\s+(.+)$/)).filter(Boolean);
  return {
    passed: rows.filter((m) => m[1] === 'ok').length,
    total: rows.length || null,
    failed: rows.filter((m) => m[1] === 'FAIL').map((m) => m[2]),
    limitations: [],
  };
}

log(`${selected.length} run(s)${shard ? `, shard ${shard.k} of ${shard.n}` : ''}; output under ${root}`);
const results = [];
for (const run of selected) {
  if (stopping) {
    results.push({ name: run.name, status: 'SKIPPED', ms: 0, total: null, failed: [], limitations: [] });
    continue;
  }
  const logFile = join(root, `${run.name}.log`);
  log(`${run.name}: node ${run.file}`);
  const r = await runOne(run, logFile);
  const parsed = readOutput(r.lines);
  const status = r.error ? 'ERROR' : r.timedOut ? 'TIMEOUT' : r.code === 0 && (parsed.total === null || parsed.failed.length === 0) ? 'PASS' : 'FAIL';
  const notes = [];
  if (r.pipesHeld) notes.push(`its output was still held open ${PIPE_GRACE_MS / 1000} s after it exited`);
  if (status === 'FAIL' && !parsed.failed.length) notes.push(`exit ${r.signal ?? r.code}${r.error ? `: ${r.error}` : ''}; see the log`);
  results.push({ name: run.name, status, ms: r.ms, ...parsed, log: relative(process.cwd(), logFile), notes });
  log(`${run.name}: ${status} in ${(r.ms / 1000).toFixed(1)} s${parsed.total != null ? `, ${parsed.passed}/${parsed.total} checks` : ''}`);
}

const fmt = (ms) =>
  ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s` : `${(ms / 1000).toFixed(1)}s`;
const table = [
  ['Run', 'Result', 'Checks', 'Limitations', 'Time'],
  ...results.map((r) => [
    r.name,
    r.status,
    r.total != null ? `${r.passed}/${r.total}` : '-',
    r.limitations.length ? `${r.limitations.length} (${r.limitations.filter((l) => l.showed).length} showed)` : '-',
    fmt(r.ms),
  ]),
];
const widths = table[0].map((_, i) => Math.max(...table.map((row) => String(row[i]).length)));
const line = (row) =>
  row
    .map((cell, i) => String(cell).padEnd(widths[i]))
    .join('  ')
    .trimEnd();
const bad = results.filter((r) => r.status !== 'PASS');
const text = [line(table[0]), widths.map((w) => '-'.repeat(w)).join('  '), ...table.slice(1).map(line), ''];
text.push(`${results.length - bad.length}/${results.length} passed in ${fmt(Date.now() - started)}`);
for (const r of results) {
  for (const name of r.failed) text.push(`  ${r.name} failed: ${name.split('\n')[0]}`);
  for (const note of r.notes ?? []) text.push(`  ${r.name}: ${note}`);
  for (const l of r.limitations) text.push(`  ${r.name}, expected Chrome limitation, ${l.showed ? 'showed' : 'did not show'}: ${l.name}`);
}
for (const r of bad.filter((x) => x.log)) text.push(`  log: ${r.log}`);
console.log(`\n${text.join('\n')}`);
await writeFile(join(root, 'summary.txt'), `${text.join('\n')}\n`);
await writeFile(join(root, 'summary.json'), JSON.stringify({ at: new Date().toISOString(), ms: Date.now() - started, results }, null, 2));

if (!bad.length && !process.env.E2E_OUT && !process.env.E2E_KEEP) await rm(root, { recursive: true, force: true });
else console.log(`output kept in ${root}`);
process.exitCode = bad.length ? 1 : 0;
