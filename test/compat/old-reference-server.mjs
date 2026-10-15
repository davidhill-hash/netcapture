// Compatibility: the extension in this checkout records to the reference
// server of release 1.0.0, a server that predates it.
//
//   node test/compat/old-reference-server.mjs
//
// The release's reference server is exported from its git tag (see
// test/e2e/lib/release.mjs) and run as it was. Part of `npm run
// test:browser`, since it needs Chrome.

import { join } from 'node:path';
import * as h from '../e2e/lib/index.mjs';
import { recordAndRead } from './record-and-read.mjs';

await h.scenario('compat-old-reference-server', async (t) => {
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), ['reference-server']);
  const server = await h.startReferenceServer({ dataDir: await h.newDir('server'), script: join(release, 'reference-server', 'server.mjs') });
  const handshake = await (await fetch(`${server.url}/api/ingest`)).json();
  t.log(`${h.PREVIOUS_RELEASE} reference server ${server.url}: ${JSON.stringify(handshake)}`);
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  t.check('the extension in this checkout is loaded', (await ext.manifestVersion()) === h.EXTENSION_VERSION, h.EXTENSION_VERSION);
  const { har } = await recordAndRead(t, { ext, browser, site, server, label: 'new-extension-old-server' });
  t.check(
    `the HAR comes from the ${h.PREVIOUS_RELEASE} server`,
    har.log.creator?.version === h.PREVIOUS_RELEASE.replace(/^v/, ''),
    JSON.stringify(har.log.creator),
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
