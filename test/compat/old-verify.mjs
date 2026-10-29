// Compatibility: the conformance suite of release 1.0.0 passes against the
// servers in this checkout, the reference server and the application.
//
//   npm run build && node test/compat/old-verify.mjs
//
// The release's cli/verify.mjs is exported from its git tag (see
// test/e2e/lib/release.mjs) and run as it was, the way an operator of an
// older client checks a newer server. Within protocol version 1 a server may
// add, but may not break what an earlier client relies on, also with the
// blobs feature listed, whose reads must give every capture of a client that
// uploads no blob, as release 1.0.0's does not, as before. Needs the
// application built; no browser.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as h from '../e2e/lib/index.mjs';

const execFileP = promisify(execFile);

await h.scenario('compat-old-verify', async (t) => {
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), h.RELEASE_CLI_PATHS);
  const verify = join(release, 'cli', 'verify.mjs');
  const withBlobs = { NETCAPTURE_FEATURES: 'policy,events,blobs' };
  const servers = [
    ['reference server', await h.startReferenceServer({ dataDir: await h.newDir('reference') })],
    ['application', await h.startApp({ dataDir: await h.newDir('app') })],
    ['reference server with blobs', await h.startReferenceServer({ dataDir: await h.newDir('reference-blobs'), env: withBlobs })],
    ['application with blobs', await h.startApp({ dataDir: await h.newDir('app-blobs'), env: withBlobs })],
  ];
  for (const [name, server] of servers) {
    const run = await execFileP(process.execPath, [verify, server.url], {
      cwd: release,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NETCAPTURE_SECRET: h.SECRET },
      timeout: 120_000,
    }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (err) => ({ code: err.code ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? err.message}` }),
    );
    const summary = run.out.match(/All (\d+) checks passed/) ?? run.out.match(/(\d+) of (\d+) checks failed/);
    t.check(
      `the ${h.PREVIOUS_RELEASE} conformance suite passes against the ${name}`,
      run.code === 0 && /All \d+ checks passed/.test(run.out),
      summary?.[0] ?? run.out.trim().split('\n').slice(-12).join(' | '),
    );
    if (run.code !== 0) t.log(run.out);
  }
});
