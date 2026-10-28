// Compatibility: the extension of release 1.0.0 records to the servers in
// this checkout, as an installed extension does when its server is updated
// first, and this checkout's CLI reads what it recorded, its screens too.
//
//   node test/compat/old-extension.mjs
//
// The release's extension is exported from its git tag (see
// test/e2e/lib/release.mjs). Both servers offer the events feature, and
// count events in every chunk reply, which this extension does not read. It records to this checkout's reference server,
// and to the application too when it has been built (`npm run build`), as CI
// does before the browser tests. Part of `npm run test:browser`, since it
// needs Chrome.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as h from '../e2e/lib/index.mjs';
import { recordAndRead } from './record-and-read.mjs';

await h.scenario('compat-old-extension', async (t) => {
  const extension = await h.exportReleaseExtension(await h.newDir(h.PREVIOUS_RELEASE));
  const site = await h.startFixtureSite();
  const servers = [['reference server', await h.startReferenceServer({ dataDir: await h.newDir('reference') })]];
  if (existsSync(join(h.REPO, '.next', 'BUILD_ID'))) servers.push(['application', await h.startApp({ dataDir: await h.newDir('app') })]);
  else t.note('the application is not built, so only the reference server is tried; `npm run build` adds it');

  for (const [name, server] of servers) {
    t.section(name);
    const { browser, ext, close } = await h.launchChrome({ extension });
    t.check(
      `the ${h.PREVIOUS_RELEASE} extension is loaded`,
      (await ext.manifestVersion()) === h.PREVIOUS_RELEASE.replace(/^v/, ''),
      await ext.manifestVersion(),
    );
    const { har } = await recordAndRead(t, { ext, browser, site, server, label: 'old-extension-new-server' });
    // Release 1.0.0 filed a document under the page before it, the first
    // under none: this checkout's reports find each page's screen all the same.
    const screens = JSON.parse(await h.cli(['screens', '--format', 'json', '--project', 'acme-shop'], { url: server.url })).screens;
    t.check(
      "this checkout's CLI reads the capture's screens: the two pages walked, by their documents",
      JSON.stringify(screens.map((s) => [s.path, s.visits, s.loads])) === JSON.stringify([['/fetch-page', 1, 1], ['/ws-timed', 1, 1]]),
      JSON.stringify(screens.map((s) => [s.origin, s.path, s.visits, s.loads])),
    );
    t.check('the HAR comes from the server in this checkout', har.log.creator?.version === h.PACKAGE_VERSION, JSON.stringify(har.log.creator));
    // The server counts events in every chunk reply, which an extension of
    // 1.0 never sends and does not read.
    const caps = await (await fetch(`${server.url}/api/ingest`)).json();
    t.check(
      'the server offers the events feature, and the capture downloads without _events, as from a server without it',
      caps.features?.includes('events') && !('_events' in har.log),
      `features ${JSON.stringify(caps.features)}; log keys ${Object.keys(har.log).join(', ')}`,
    );
    t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
    await close();
  }
});
