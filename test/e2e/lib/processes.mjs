// Locations, the run directory, and the processes and servers a run starts.
//
// Everything started through this harness is registered here with the PID it
// has, and stopped by that PID only: cleanup() (also run on SIGINT and
// SIGTERM, and a last SIGKILL on exit) never signals a process it did not
// start. Browsers and servers that were already running on the machine are
// left alone whatever happens.

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from './util.mjs';

/** The repository root. */
export const REPO = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
export const EXTENSION = join(REPO, 'extension');
export const REFERENCE_SERVER = join(REPO, 'reference-server', 'server.mjs');
export const CLI = join(REPO, 'cli', 'netcapture.mjs');
/** The ingest secret every server in a run is started with. */
export const SECRET = 'ci-secret-0123456789abcdef';
/** Every server the harness starts binds this address only. */
export const HOST = '127.0.0.1';

/** The version in package.json, which the servers write into a HAR's log.creator. */
export const PACKAGE_VERSION = JSON.parse(await readFile(join(REPO, 'package.json'), 'utf8')).version;
/** The version of the extension in extension/, the one under test. */
export const EXTENSION_VERSION = JSON.parse(await readFile(join(EXTENSION, 'manifest.json'), 'utf8')).version;

/**
 * The Chrome binary: CHROME_PATH, or else Google Chrome or Chrome for Testing
 * where they are usually installed. Any Chrome from 137 on works, since the
 * extension is installed over the DevTools protocol rather than with
 * --load-extension.
 */
export function chromePath() {
  if (process.env.CHROME_PATH) {
    if (!existsSync(process.env.CHROME_PATH)) throw new Error(`CHROME_PATH does not exist: ${process.env.CHROME_PATH}`);
    return process.env.CHROME_PATH;
  }
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        ]
      : process.platform === 'win32'
        ? [join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')]
        : (process.env.PATH || '')
            .split(delimiter)
            .flatMap((dir) => ['google-chrome-stable', 'google-chrome', 'chrome', 'chromium', 'chromium-browser'].map((name) => join(dir, name)));
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error('no Chrome found; set CHROME_PATH to a Chrome or Chrome for Testing binary');
  return found;
}

// ---------------------------------------------------------------------------
// The run directory
// ---------------------------------------------------------------------------

let currentRunDir = null;

/**
 * Create the directory a scenario writes to (server data, logs, downloads,
 * browser profiles) and make it the current one: <E2E_OUT>/<name> when
 * E2E_OUT is set, as the runner and CI set it, otherwise a new directory
 * under the system's temporary directory.
 */
export async function createRunDir(name) {
  let dir;
  if (process.env.E2E_OUT) {
    dir = join(process.env.E2E_OUT, name);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    dir = realpathSync(dir);
  } else {
    const root = join(realpathSync(tmpdir()), 'netcapture-e2e');
    await mkdir(root, { recursive: true });
    dir = await mkdtemp(join(root, `${name}-`));
  }
  currentRunDir = dir;
  return dir;
}

/** The current run directory; created on first use when no scenario made one. */
export async function runDir() {
  return currentRunDir ?? createRunDir('run');
}

/** A new, empty directory inside the run directory. */
export async function newDir(name) {
  const dir = join(await runDir(), name);
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * A new, empty Chrome profile directory under <run directory>/profiles. It is
 * removed by cleanup(), so a profile kept across a browser restart (see
 * launchChrome's keepProfile) does not outlive the run.
 */
export async function newProfileDir(tag = 'chrome') {
  const root = join(await runDir(), 'profiles');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, `${tag}-`));
  own(null, () => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

/** Whether `dir` is a profile directory this harness made. */
export function isHarnessProfile(dir) {
  return currentRunDir != null && resolve(dir).startsWith(join(currentRunDir, 'profiles') + sep);
}

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

const owned = new Map(); // key -> { pid, stop }
let ownedSeq = 0;

/**
 * Register something started here. `stop` is called by cleanup(); `pid`, if
 * any, is killed on exit should cleanup() not have run. Returns a function
 * that unregisters it (call it from `stop`).
 */
export function own(pid, stop) {
  const key = ++ownedSeq;
  owned.set(key, { pid, stop });
  return () => owned.delete(key);
}

/** Stop everything this process started, newest first. */
export async function cleanup() {
  for (const [key, item] of [...owned.entries()].reverse()) {
    owned.delete(key);
    await Promise.resolve()
      .then(item.stop)
      .catch(() => {});
  }
}

process.on('exit', () => {
  for (const { pid } of owned.values()) {
    if (!pid) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
});
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.once(signal, () => {
    console.log(`${signal}: stopping everything this run started`);
    cleanup().finally(() => process.exit(code));
  });
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** SIGTERM `pid`, then SIGKILL if it is still there after `graceMs`. */
export async function killPid(pid, { graceMs = 3000 } = {}) {
  if (!pid || !alive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (alive(pid) && Date.now() < deadline) await sleep(25);
  if (alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/**
 * A port nothing listens on at this moment, on 127.0.0.1. For a port that
 * must stay closed (a socket refused before its handshake) or one handed to a
 * program that cannot be told to pick its own.
 */
export function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** True when nothing accepts a TCP connection on `host`:`port`. */
export function portClosed(port, host = HOST) {
  return new Promise((resolveClosed) => {
    const socket = connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolveClosed(false);
    });
    socket.once('error', () => resolveClosed(true));
  });
}
