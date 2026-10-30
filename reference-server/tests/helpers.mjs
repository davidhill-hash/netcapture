// Shared by the tests that start a reference server of their own: start one
// on a free port of 127.0.0.1, in a new temporary directory, and stop it again;
// the same for the application, when it has been built; and make a stored
// file unreadable, for the tests of what a server does then.
//
// The server listens on every interface unless it is told otherwise, for
// those who run it. It is started with `--host 127.0.0.1`, so that a test
// server is never reachable from the network, and `--port 0`, and says the
// port it got, so that no port is guessed.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rename, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Starts this checkout's reference server, or the one at `script`. `env`
 * adds variables, such as NETCAPTURE_FEATURES, and `imports` modules to
 * preload, by URL. Resolves to { base, dir, stop }; stop() ends the process
 * and removes the directory.
 */
export async function startReferenceServer({ secret, env = {}, imports = [], name = 'netcapture-test-', script = SERVER } = {}) {
  const dir = await mkdtemp(join(tmpdir(), name));
  const preloads = imports.flatMap((url) => ['--import', url]);
  const child = spawn(process.execPath, [...preloads, script, dir, '--host', '127.0.0.1', '--port', '0'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NETCAPTURE_SECRET: secret, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (piece) => (stderr += piece));
  child.stdout.setEncoding('utf8');
  const exited = new Promise((done) => child.once('exit', done));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the reference server did not start within 10 s: ${stderr}`)), 10_000);
      child.stdout.on('data', (piece) => {
        stdout += piece;
        const said = /^netcapture reference server on http:\/\/127\.0\.0\.1:(\d+)$/m.exec(stdout);
        if (!said) return;
        clearTimeout(timer);
        resolve(said[1]);
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`the reference server exited (${code ?? signal}): ${stderr}`));
      });
    });
    return { base: `http://127.0.0.1:${port}`, dir, stop, stderr: () => stderr };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** Whether the application has been built (`npm run build`), which startApplication() needs. */
export const applicationBuilt = () => existsSync(join(REPO, '.next', 'BUILD_ID'));

/**
 * Starts the built application (`next start`) on a free port of 127.0.0.1,
 * with filesystem storage in a new temporary directory. `env` adds variables,
 * such as NETCAPTURE_FEATURES, and overrides any that Next.js would load from
 * an .env file in the checkout; `imports` are modules to preload, by URL.
 * Resolves to { base, dir, stop, log }; log() is what it has printed, stop()
 * ends it and removes the directory.
 */
export async function startApplication({ secret, env = {}, imports = [], name = 'netcapture-test-app-' } = {}) {
  if (!applicationBuilt()) throw new Error('the application is not built; run `npm run build` first');
  const dir = await mkdtemp(join(tmpdir(), name));
  // next start cannot report the port it picked, so it is given one.
  const port = await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  const next = join(REPO, 'node_modules', 'next', 'dist', 'bin', 'next');
  const preloads = imports.flatMap((url) => ['--import', url]);
  const child = spawn(process.execPath, [...preloads, next, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NEXT_TELEMETRY_DISABLED: '1',
      NETCAPTURE_SECRET: secret,
      NETCAPTURE_DIR: dir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const output of [child.stdout, child.stderr]) {
    output.setEncoding('utf8');
    output.on('data', (piece) => (log += piece));
  }
  const exited = new Promise((done) => child.once('exit', done));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    }
    await rm(dir, { recursive: true, force: true });
  };
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the application exited: ${log}`);
      if (await fetch(`${base}/api/ingest`).then((r) => r.ok, () => false)) break;
      if (Date.now() > deadline) throw new Error(`the application did not answer within 60 s: ${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    return { base, dir, stop, log: () => log };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** Resolves once `base` answers the handshake, or rejects after 10 s. */
export async function waitUp(base) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const up = await fetch(`${base}/api/ingest`).then((r) => r.ok, () => false);
    if (up) return;
    if (Date.now() > deadline) throw new Error(`no server answered at ${base}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Makes the file at `path` unreadable, as a disk or permission fault would,
 * while it stays listed with a size. Resolves to a function that restores it.
 * Mode 000 does it, except for root, who reads a file whatever its mode: the
 * file is then put aside under a name listings skip (.tmp), and a link to a
 * directory, which a read fails on with EISDIR, takes its place.
 */
export async function makeUnreadable(path) {
  const { mode } = await stat(path);
  await chmod(path, 0o000);
  if (!(await readFile(path).then(() => true, () => false))) return () => chmod(path, mode & 0o777);
  await chmod(path, mode & 0o777);
  const aside = `${path}.${process.pid}.tmp`;
  const target = await mkdtemp(join(tmpdir(), 'netcapture-unreadable-'));
  await rename(path, aside);
  await symlink(target, path);
  return async () => {
    await rm(path);
    await rename(aside, path);
    await rm(target, { recursive: true, force: true });
  };
}
