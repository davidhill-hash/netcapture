// Shared by the tests that start a reference server of their own: start one
// on a free port of 127.0.0.1, in a new temporary directory, and stop it again.
//
// The server calls listen(port) with no host, which binds every interface.
// It is started with the browser tests' preload (test/e2e/lib/listen-preload.mjs),
// which binds it to 127.0.0.1 instead and reports the port it got over the IPC
// channel, so a test server is never reachable from the network and no port
// is guessed.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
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
