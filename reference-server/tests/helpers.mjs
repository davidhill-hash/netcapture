// Shared by the tests that start a reference server of their own: start one
// on a free port of 127.0.0.1, in a new temporary directory, and stop it again;
// and make a stored file unreadable, for the tests of what a server does then.
//
// The server calls listen(port) with no host, which binds every interface.
// It is started with the browser tests' preload (test/e2e/lib/listen-preload.mjs),
// which binds it to 127.0.0.1 instead and reports the port it got over the IPC
// channel, so a test server is never reachable from the network and no port
// is guessed.

import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rename, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const PRELOAD = new URL('../../test/e2e/lib/listen-preload.mjs', import.meta.url).href;

/**
 * Starts this checkout's reference server. `env` adds variables, such as
 * NETCAPTURE_FEATURES. Resolves to { base, dir, stop }; stop() ends the
 * process and removes the directory.
 */
export async function startReferenceServer({ secret, env = {}, name = 'netcapture-test-' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), name));
  const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, dir, '--port', '0'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NETCAPTURE_SECRET: secret, ...env },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (piece) => (stderr += piece));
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
      child.on('message', (msg) => {
        if (!msg?.listening) return;
        clearTimeout(timer);
        resolve(msg.listening);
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
