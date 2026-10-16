// Files from an earlier release, for the compatibility checks: the release's
// extension, CLI, conformance suite or reference server, exported from its
// git tag. Read-only towards the repository: `git archive` reads the tag and
// writes nothing to .git, unlike `git worktree add`.

import { execFile, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { REPO } from './processes.mjs';

const execFileP = promisify(execFile);

/** The release the compatibility checks run against. */
export const PREVIOUS_RELEASE = 'v1.0.0';

/**
 * What to export to run a release's CLI or conformance suite. Since 1.1 the
 * CLI imports the extension's policy.js, which defines the policy it prints,
 * so cli/ exported alone cannot start once PREVIOUS_RELEASE is such a
 * release. The whole of extension/ is taken, as the CLI may import more of it.
 */
export const RELEASE_CLI_PATHS = Object.freeze(['cli', 'extension']);

/**
 * Export `paths` (directories or files, relative to the repository root) as
 * they were at `ref` into `dir`, keeping their relative paths. Resolves to
 * `dir`. A clone made without tags (actions/checkout's default) does not have
 * the tag; `git fetch --tags` brings it in.
 */
export async function exportRelease(dir, paths, { ref = PREVIOUS_RELEASE } = {}) {
  try {
    await execFileP('git', ['-C', REPO, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch {
    throw new Error(`${ref} is not in this clone; fetch it with \`git fetch --tags\` (in CI, check out with fetch-depth: 0)`);
  }
  await mkdir(dir, { recursive: true });
  await new Promise((resolve, reject) => {
    const archive = spawn('git', ['-C', REPO, 'archive', '--format=tar', ref, '--', ...paths], { stdio: ['ignore', 'pipe', 'pipe'] });
    const tar = spawn('tar', ['-x', '-f', '-', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] });
    archive.stdout.pipe(tar.stdin);
    let errors = '';
    archive.stderr.on('data', (d) => (errors += d));
    tar.stderr.on('data', (d) => (errors += d));
    let open = 2;
    const done = (code) => {
      if (code) reject(new Error(`git archive ${ref} | tar failed (${code}): ${errors.trim()}`));
      else if (--open === 0) resolve();
    };
    archive.on('close', done);
    tar.on('close', done);
  });
  return dir;
}

/** Release `ref`'s extension/ exported into `dir`; resolves to the extension directory. */
export async function exportReleaseExtension(dir, { ref = PREVIOUS_RELEASE } = {}) {
  await exportRelease(dir, ['extension'], { ref });
  return join(dir, 'extension');
}
