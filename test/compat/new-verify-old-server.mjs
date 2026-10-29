// Compatibility: this checkout's conformance suite against release 1.0.0's
// reference server, as an operator of a server written for 1.0 runs a newer
// suite.
//
//   node test/compat/new-verify-old-server.mjs
//
// A server that passed the 1.0 suite passes this one too, except for checks
// the 1.0 suite did not make, each group under its own heading: the
// "v1 clarifications" (names made only of dots, which 1.0.0 took as path
// segments, a security bug) and the "unrecognised fields" (which 1.0.0 does
// ignore). The sections for what was added since, a feature or an optional
// view the server does not list, are skipped. The release's reference server
// is exported from its git tag (see test/e2e/lib/release.mjs) and holds a
// capture before the run, which must be there, unchanged, after it: the
// suite's requests are chosen to be safe against a server that still accepts
// dot-only names. No browser; does not need the application built.

import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { verify } from '../../cli/verify.mjs';
import * as h from '../e2e/lib/index.mjs';

/** The headings of the sections the run printed, each with its lines. */
function sections(lines) {
  const out = new Map();
  let current = null;
  for (const line of lines) {
    if (!line) continue;
    if (!line.startsWith(' ')) out.set((current = line), []);
    else if (current) out.get(current).push(line);
  }
  return out;
}

/** Every file under `dir`, relative to it, with what it holds. */
async function tree(dir) {
  const files = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((item) => item.isFile() && !item.name.endsWith('.log'))
    .map((item) => relative(dir, join(item.parentPath, item.name)))
    .sort();
  const out = {};
  for (const file of files) out[file] = await readFile(join(dir, file), 'utf8');
  return out;
}

await h.scenario('compat-new-verify-old-server', async (t) => {
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), ['reference-server']);
  const dataDir = await h.newDir('reference');
  // A small limit, so that the oversized-chunk check builds a small body.
  const server = await h.startReferenceServer({
    dataDir,
    script: join(release, 'reference-server', 'server.mjs'),
    env: { NETCAPTURE_MAX_CHUNK_BYTES: '1000000' },
  });

  // A capture the server holds before the run.
  const ingest = (payload) =>
    fetch(`${server.url}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': h.SECRET, 'x-netcapture-encoding': 'gzip' },
      body: gzipSync(JSON.stringify(payload)),
    }).then((res) => res.status);
  const held = { captureId: '20261015-120000-held', project: 'acme-shop' };
  const statuses = [
    await ingest({ op: 'start', ...held, label: 'held' }),
    await ingest({ op: 'chunk', ...held, seq: 1, entries: [{ request: { url: 'https://shop.example.com/' } }], pages: [] }),
    await ingest({ op: 'finish', ...held, entries: 1, chunks: 1 }),
  ];
  t.check('the release\'s server holds a capture before the run', statuses.every((s) => s === 200), statuses.join(', '));
  const before = await tree(join(dataDir, 'captures'));

  const lines = [];
  const result = await verify({ base: server.url, secret: h.SECRET, log: (text) => lines.push(...String(text).split('\n')) });
  // The suite's own output, marked so that its expected failures are not
  // taken for this scenario's.
  t.log(`the suite's output:\n${lines.map((line) => `  | ${line}`).join('\n')}`);
  const bySection = sections(lines);
  const failedIn = [...bySection].filter(([, rows]) => rows.some((row) => row.startsWith('  FAIL'))).map(([title]) => title);

  t.check(
    'the only checks that fail are the v1 clarifications, which 1.0.0 does not meet',
    failedIn.length === 1 && failedIn[0] === 'v1 clarifications' && result.failures.length > 0,
    `sections with failures: ${failedIn.join(', ') || 'none'}; ${result.failures.length} failed`,
  );
  const unrecognised = bySection.get('unrecognised fields') ?? [];
  t.check(
    'the unrecognised fields section runs and passes: 1.0.0 ignores fields it does not recognise',
    unrecognised.length === 3 && unrecognised.every((row) => row.startsWith('  ok')),
    unrecognised.join(' | '),
  );
  t.check(
    'the sections for the policy, events and blobs features and the chunk views are skipped, as not advertised',
    lines.includes('skip  policy: not advertised') &&
      lines.includes('skip  events: not advertised') &&
      lines.includes('skip  blobs: not advertised') &&
      lines.includes('skip  chunk views: not advertised'),
    lines.filter((line) => line.startsWith('skip')).join(' | ') || 'no section skipped',
  );
  t.check(
    'the run exercised no feature and no view added since 1.0',
    result.exercised.features.length === 0 && result.exercised.views.length === 0,
    JSON.stringify(result.exercised),
  );
  const after = await tree(join(dataDir, 'captures'));
  t.check(
    'the capture the server held is there after the run, unchanged, and nothing else is left',
    JSON.stringify(after) === JSON.stringify(before),
    `before: ${Object.keys(before).join(', ')}; after: ${Object.keys(after).join(', ')}`,
  );
});
