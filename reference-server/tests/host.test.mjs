// Where the reference server listens. `--host`, or NETCAPTURE_HOST, names the
// address; with neither it listens on every interface, as it always has, so
// that a server someone runs for a recorder on another machine goes on
// working. The tests of this repository name 127.0.0.1, so that a server they
// start is never reachable from the network.
//
//   node reference-server/tests/host.test.mjs
//
// The default is checked without binding every interface: a preload records
// what the server asked listen() for, and binds 127.0.0.1 in its place. The
// command line is checked here too, since a server that takes `--host`
// wrongly listens where its operator believes it does not, or stores captures
// somewhere else: every way of writing it either does what it says, or stops
// the server before it listens.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const SECRET = 'test-secret';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the requests before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const dir = await mkdtemp(join(tmpdir(), 'netcapture-host-'));

/** Starts the server with `args` and `env`, and resolves once it has said where it listens, to { url, requested, stop }. */
const start = (args, env = {}, preload = null) => startWith([dir, '--port', '0', ...args], env, preload);

/** The same with the whole command line given. */
async function startWith(line, env = {}, preload = null) {
  const child = spawn(process.execPath, [...(preload ? ['--import', preload] : []), SERVER, ...line], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NETCAPTURE_SECRET: SECRET, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (piece) => (stderr += piece));
  child.stdout.setEncoding('utf8');
  const exited = new Promise((done) => child.once('exit', done));
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the server did not say where it listens within 5 s: ${stdout} ${stderr}`));
    }, 5000);
    child.stdout.on('data', (piece) => {
      stdout += piece;
      const said = /^netcapture reference server on (http:\/\/\S+:[1-9]\d*)$/m.exec(stdout);
      // Its last line: what it says of where it stores captures comes before that.
      if (!said || !/^conformance check: /m.test(stdout)) return;
      clearTimeout(timer);
      resolve(said[1]);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the server exited (${code ?? signal}): ${stderr}`));
    });
  });
  return {
    url,
    stdout: () => stdout,
    stderr: () => stderr,
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

/**
 * Runs the server with a command line it must refuse: whether it stopped by
 * itself, with what code, and what it printed. A preload records any listen()
 * and binds 127.0.0.1 in its place, so that a command line that is not
 * refused never reaches every interface; it is stopped after 5 seconds.
 */
async function refused(line, env, preload) {
  const child = spawn(process.execPath, ['--import', preload, SERVER, ...line], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NETCAPTURE_SECRET: SECRET, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (piece) => (out += piece));
  child.stderr.setEncoding('utf8').on('data', (piece) => (out += piece));
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const code = await new Promise((done) => child.once('close', done));
  clearTimeout(timer);
  return { code, out };
}

/** Whether something accepts a connection at this address and port. */
const accepts = (host, port) =>
  new Promise((done) => {
    const socket = connect({ host, port, timeout: 2000 });
    const end = (value) => {
      socket.destroy();
      done(value);
    };
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
    socket.once('timeout', () => end(false));
  });

/** An address of this machine that is not a loopback one, or null when it has none, as in some containers. */
const outward = Object.values(networkInterfaces())
  .flat()
  .find((address) => address && !address.internal && address.family === 'IPv4')?.address ?? null;

try {
  const flagged = await start(['--host', '127.0.0.1']);
  try {
    const port = new URL(flagged.url).port;
    const handshake = await fetch(`${flagged.url}/api/ingest`);
    const fromOutside = outward ? await accepts(outward, port) : false;
    check('--host 127.0.0.1: the server says the address and the port it got, and answers there', () => {
      assert.equal(new URL(flagged.url).hostname, '127.0.0.1');
      assert.equal(handshake.status, 200);
    });
    check(`--host 127.0.0.1: nothing answers on the machine's other addresses${outward ? '' : ' (this machine has none)'}`, () => assert.equal(fromOutside, false));
  } finally {
    await flagged.stop();
  }

  const fromEnv = await start([], { NETCAPTURE_HOST: '127.0.0.1' });
  try {
    const handshake = await fetch(`${fromEnv.url}/api/ingest`);
    check('NETCAPTURE_HOST does the same', () => {
      assert.equal(new URL(fromEnv.url).hostname, '127.0.0.1');
      assert.equal(handshake.status, 200);
    });
  } finally {
    await fromEnv.stop();
  }

  const both = await start(['--host', '127.0.0.1'], { NETCAPTURE_HOST: '192.0.2.1' });
  await both.stop();
  check('--host takes precedence over NETCAPTURE_HOST', () => assert.equal(new URL(both.url).hostname, '127.0.0.1'));

  const preload = join(dir, 'record-listen.mjs');
  await writeFile(
    preload,
    `import net from 'node:net';
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const [first] = args;
  const host = typeof first === 'object' ? first.host : typeof args[1] === 'string' ? args[1] : undefined;
  console.error(\`listen host: \${JSON.stringify(host ?? null)}\`);
  const port = typeof first === 'object' ? first.port : first;
  return listen.call(this, { port, host: '127.0.0.1' }, args.find((arg) => typeof arg === 'function'));
};
`,
  );
  const recording = new URL(`file://${preload}`).href;
  const unset = await start([], {}, recording);
  await unset.stop();
  check('with neither, the server names no host, which is every interface, and says localhost, as it always has', () => {
    assert.match(unset.stderr(), /listen host: null/);
    assert.equal(new URL(unset.url).hostname, 'localhost');
  });

  // The command line, as an operator writes it.
  const stored = join(dir, 'from-environment');
  const bare = await startWith(['--host', '127.0.0.1', '--port', '0'], { NETCAPTURE_DIR: stored });
  await bare.stop();
  check('--host with no directory: the value is the address, and captures stay in NETCAPTURE_DIR', () => {
    assert.equal(new URL(bare.url).hostname, '127.0.0.1');
    assert.match(bare.stdout(), new RegExp(`^storing captures in ${stored}$`, 'm'));
  });
  const portFirst = await startWith(['--port', '0', stored, '--host', '127.0.0.1']);
  await portFirst.stop();
  check('--port before the directory: its value is the port, and the directory is the one named', () =>
    assert.match(portFirst.stdout(), new RegExp(`^storing captures in ${stored}$`, 'm')));
  const joined = await start(['--host=127.0.0.1'], {}, recording);
  await joined.stop();
  check('--host=127.0.0.1 is --host 127.0.0.1', () => assert.match(joined.stderr(), /listen host: "127\.0\.0\.1"/));
  const joinedPort = await startWith([dir, '--port=0', '--host', '127.0.0.1']);
  await joinedPort.stop();
  check('--port=0 is --port 0', () => assert.notEqual(new URL(joinedPort.url).port, '8787'));

  for (const [what, line, env, says] of [
    ['--host as the last argument, with no value', [dir, '--port', '0', '--host'], { NETCAPTURE_HOST: '127.0.0.1' }, /--host/],
    ['--host followed by another flag', [dir, '--host', '--port', '0'], {}, /--host/],
    ['--host= with no value', [dir, '--port', '0', '--host='], {}, /--host/],
    ['a flag this server does not have', [dir, '--port', '0', '--hots', '127.0.0.1'], {}, /--hots/],
  ]) {
    const { code, out } = await refused(line, env, recording);
    check(`${what}: the server says so and exits, and listens nowhere`, () => {
      assert.ok(code !== null && code !== 0, `exit ${code}: ${out}`);
      assert.match(out, says);
      assert.doesNotMatch(out, /listen host/);
    });
  }
} catch (err) {
  results.push(`  FAIL the test ran to the end\n       ${err.stack || err}`);
  process.exitCode = 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('reference server host');
console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
