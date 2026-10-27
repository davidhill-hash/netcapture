// Running the netcapture CLI (this checkout's, or a release's) against a
// server, and reading its output.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CLI, SECRET, runDir } from './processes.mjs';

const execFileP = promisify(execFile);

/**
 * Run the CLI with `args` against `url`; resolves to its stdout.
 *
 * The CLI falls back to NETCAPTURE_URL and NETCAPTURE_SECRET in the
 * checkout's .env.local or .env when they are not in the environment. Here
 * both are always set, and --url given, in an environment that holds nothing
 * else but PATH and HOME, so no .env file is ever read and nothing from the
 * caller's shell leaks in. XDG_CACHE_HOME is a directory of the run, so the
 * reports' cache (docs/export.md) is never the user's. `script` runs another
 * copy of the CLI, such as release 1.0.0's. Rejects with stderr on a
 * non-zero exit, unless allowFail, which resolves to { code, stdout, stderr }
 * instead.
 */
export async function cli(args, { url, secret = SECRET, script = CLI, cwd = null, allowFail = false, timeout = 60_000 } = {}) {
  if (!url) throw new Error('cli: url is required');
  if (!secret) throw new Error('cli: secret is required');
  try {
    const { stdout, stderr } = await execFileP(process.execPath, [script, ...args, '--url', url], {
      cwd: cwd ?? (await runDir()),
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CACHE_HOME: join(await runDir(), 'cli-cache'), NETCAPTURE_URL: url, NETCAPTURE_SECRET: secret },
      timeout,
      maxBuffer: 512 * 1024 * 1024,
    });
    return allowFail ? { code: 0, stdout, stderr } : stdout;
  } catch (err) {
    if (allowFail) return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
    throw new Error(`netcapture ${args.join(' ')} failed (${err.code}): ${(err.stderr || err.message).trim()}`);
  }
}

/** `netcapture get <id> --out <file>` into the run directory, parsed. */
export async function cliGetHar(id, { url, project = null, script = CLI, secret = SECRET } = {}) {
  const out = join(await runDir(), `${id}${project ? `.${project}` : ''}.har`);
  await cli(['get', id, '--out', out, ...(project ? ['--project', project] : [])], { url, script, secret });
  return JSON.parse(await readFile(out, 'utf8'));
}

/**
 * What `netcapture list` prints for a capture's policy: its preset, or that
 * it has none. Release 1.0.0's CLI prints none of these.
 */
const PRESETS = ['Network only', 'Light', 'Standard', 'Full site', 'Custom', 'policy not recorded', 'policy without preset'];

/**
 * `netcapture list` output as rows: [{ id, project, requests, events,
 * recording, preset, label }], `preset` null from a CLI that does not print
 * one, and `events` null for a capture whose finish counted none, or from a
 * CLI that does not print them.
 */
export function parseList(stdout) {
  const lines = stdout.split('\n');
  const rows = [];
  const preset = `(?:\\s{2}(${PRESETS.join('|')})(?=\\s{2}|$))?`;
  const pattern = new RegExp(`^\\s+(\\S*\\s\\S*)?\\s+(\\S+) requests(?:\\s+(\\d+) events)?\\s+(\\S+)(\\s+● recording)?${preset}(?:\\s{2}(.*))?$`);
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/^(\S+)\s+\[([^\]]+)\]$/);
    if (!head) continue;
    const detail = lines[i + 1] || '';
    const m = detail.match(pattern);
    rows.push({
      id: head[1],
      project: head[2],
      requests: m ? Number(m[2]) : null,
      events: m?.[3] != null ? Number(m[3]) : null,
      recording: Boolean(m?.[5]),
      preset: m?.[6] ?? null,
      label: m?.[7] ?? '',
    });
  }
  return rows;
}

/** `netcapture index` output as rows: [{ n, status, method, ms, size, url, hasBody, error }]. */
export function parseIndex(stdout) {
  return stdout
    .split('\n')
    .map((line) => line.match(/^\s*(\d+)\s+(\S+)\s+(\S+)\s+(-?\d+)ms\s+(\S+)\s+(\S+)(.*)$/))
    .filter(Boolean)
    .map((m) => ({
      n: Number(m[1]),
      status: m[2],
      method: m[3],
      ms: Number(m[4]),
      size: m[5],
      url: m[6],
      hasBody: !m[7].includes('(no body)'),
      error: m[7].includes('✗') ? m[7].split('✗')[1].trim() : null,
    }));
}
