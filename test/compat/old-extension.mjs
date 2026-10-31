// Compatibility: the extension of release 1.0.0 records to the servers in
// this checkout, as an installed extension does when its server is updated
// first, and this checkout's CLI reads what it recorded, its screens and
// its WebSocket in a WACZ too.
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
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCdx, readWacz, recordAt } from '../../cli/tests/wacz-read.mjs';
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
    const { har, captureId } = await recordAndRead(t, { ext, browser, site, server, label: 'old-extension-new-server' });
    // Release 1.0.0 filed a document under the page before it, the first
    // under none: this checkout's reports find each page's screen all the same.
    const screens = JSON.parse(await h.cli(['screens', '--format', 'json', '--project', 'acme-shop'], { url: server.url })).screens;
    t.check(
      "this checkout's CLI reads the capture's screens: the two pages walked, by their documents",
      JSON.stringify(screens.map((s) => [s.path, s.visits, s.loads])) === JSON.stringify([['/fetch-page', 1, 1], ['/ws-timed', 1, 1]]),
      JSON.stringify(screens.map((s) => [s.origin, s.path, s.visits, s.loads])),
    );
    t.check('the HAR comes from the server in this checkout', har.log.creator?.version === h.PACKAGE_VERSION, JSON.stringify(har.log.creator));
    // Release 1.0.0 recorded the socket as one entry, at its close: this
    // checkout's WACZ writes its handshake and its frames, their times,
    // Chrome's monotonic clock, given as none.
    const wacz = join(await h.newDir(`wacz-${name.replace(/\W+/g, '-')}`), 'old.wacz');
    const exported = await h.cli(['export', captureId, '--format', 'wacz', '--project', 'acme-shop', '--out', wacz], { url: server.url });
    const read = readWacz(await readFile(wacz));
    const socket = read.index.map(parseCdx).find((l) => /^ws:\/\//.test(l.json.url));
    const frames = socket ? recordAt(read.warc, socket).block.toString('utf8').trimEnd().split('\n').map((l) => JSON.parse(l)) : [];
    t.check(
      "this checkout's WACZ writes the socket the release recorded as one entry: its handshake, and its 6 frames with no time of day",
      /1 WebSocket channel \(provisional records\)/.test(exported) &&
        frames.length === 6 &&
        frames.every((f) => f.ts === null && (f.type === 'send' || f.type === 'receive')) &&
        !(read.files.get('netcapture/skipped.jsonl')?.toString() ?? '').includes('"websocket"'),
      `${exported.trim().split('\n').slice(0, 3).join(' | ')} | ${JSON.stringify(frames.slice(0, 2))}`,
    );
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
