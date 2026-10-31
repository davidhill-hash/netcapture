// Compatibility: this checkout's reports against release 1.0.0's reference
// server, which has no chunk views, as a person who upgrades the CLI and
// not the server runs them.
//
//   node test/compat/new-cli-old-server.mjs
//
// `endpoints`, `channels`, `screens`, `coverage` and `export --format
// openapi` read each capture through its HAR download, a piece at a time
// (cli/inventory/har-split.mjs), and say the same of it as of the same HAR
// read from a file. The release's
// server stores what it is sent, the shop walk the browser tests record
// (cli/tests/fixtures/), and gives it back whole. Run again, the reports
// read only the listing. `export --format wacz` reads the capture through
// the same download, and writes what it writes of the HAR read from a file,
// and `export --format bundle` the reports, scripts and stylesheets. `gc`,
// which needs the blobs feature, says the release has none. The
// release's reference server is exported from its git tag (see
// test/e2e/lib/release.mjs). No browser; does not need the application
// built.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import * as h from '../e2e/lib/index.mjs';
import { parseCdx, readWacz } from '../../cli/tests/wacz-read.mjs';

await h.scenario('compat-new-cli-old-server', async (t) => {
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), ['reference-server']);
  const server = await h.startReferenceServer({ dataDir: await h.newDir('reference'), script: join(release, 'reference-server', 'server.mjs') });
  const caps = await (await fetch(`${server.url}/api/ingest`)).json();
  t.check('the release\'s server lists no chunk views', !caps.views?.includes('chunks') && !caps.views?.includes('chunk'), JSON.stringify(caps.views));

  const fixture = join(h.REPO, 'cli', 'tests', 'fixtures', 'acme-shop-network.har');
  const imported = await h.cli(['import', fixture, '--project', 'acme-shop'], { url: server.url });
  t.check('the shop walk is imported into it', /^20261027-141752-imported-acme-shop-network {2}\[acme-shop\] {2}52 requests$/m.test(imported), imported);

  const cli = (...args) => h.cli([...args, '--project', 'acme-shop'], { url: server.url });
  const first = await cli('endpoints');
  const again = await cli('endpoints');
  const json = JSON.parse(await cli('endpoints', '--format', 'json'));
  const fromFile = JSON.parse(await h.cli(['endpoints', '--file', fixture, '--format', 'json'], { url: server.url }));
  t.check(
    'endpoints reads the capture through its HAR download, and lists the shop\'s API',
    /^acme-shop · 1 capture \(Oct 27\) · 52 requests · 10 API endpoints on 2 origins\ncache: 0 captures cached, 1 read \(1 chunk, [\d.]+K\) · templates: 1 from values\n/.test(first) && first.includes('/shop/api/orders/{orderId}'),
    first,
  );
  t.check('run again, it reads only the listing', again.split('\n')[1] === 'cache: 1 capture cached, 0 read · templates: 1 from values', again.split('\n')[1]);
  t.check(
    'what it says of the capture is what it says of the same HAR read from a file',
    JSON.stringify(json.endpoints.map((e) => ({ ...e, evidence: null }))) === JSON.stringify(fromFile.endpoints.map((e) => ({ ...e, evidence: null }))) &&
      JSON.stringify(json.channels.map((c) => ({ ...c, evidence: null }))) === JSON.stringify(fromFile.channels.map((c) => ({ ...c, evidence: null }))),
    `${json.endpoints.length} and ${fromFile.endpoints.length} endpoints`,
  );
  const channels = await cli('channels');
  t.check('channels reads the socket and the stream from the download', channels.startsWith('acme-shop · 2 channels in 1 capture\n') && channels.includes('recv  event=cart.updated'), channels);
  const screens = JSON.parse(await cli('screens', '--format', 'json')).screens;
  const screensFromFile = JSON.parse(await h.cli(['screens', '--file', fixture, '--format', 'json'], { url: server.url })).screens;
  const coverage = await cli('coverage');
  t.check(
    'screens reads the pages\' HTML from the download, as from the file, and coverage says what was clicked is not known',
    JSON.stringify(screens.map(({ evidence, ...s }) => s)) === JSON.stringify(screensFromFile.map(({ evidence, ...s }) => s)) &&
      screens.some((s) => s.path === '/shop' && s.visits === 3) &&
      coverage.includes('\nnever clicked    not known: no capture recorded page activity'),
    `${JSON.stringify(screens.map((s) => [s.path, s.visits]))}\n${coverage}`,
  );
  const openapi = JSON.parse(await cli('export', '--format', 'openapi', '--origin', 'blog.example.test', '--out', '-'));
  t.check('export --format openapi writes the shop\'s origin', openapi.openapi === '3.1.0' && Object.hasOwn(openapi.paths, '/shop/api/orders/{orderId}'), Object.keys(openapi.paths ?? {}).join(', '));

  const out = join(await h.newDir('wacz'), 'old.wacz');
  const fileOut = join(await h.newDir('wacz-file'), 'file.wacz');
  const wrote = await cli('export', '20261027-141752-imported-acme-shop-network', '--format', 'wacz', '--out', out);
  await h.cli(['export', '--format', 'wacz', '--file', fixture, '--out', fileOut], { url: server.url });
  const [old, file] = [readWacz(await readFile(out)), readWacz(await readFile(fileOut))];
  // Record ids, and so offsets, derive from the capture's id, which the import changed.
  const facts = (w) => w.index.map(parseCdx).map(({ urlkey, timestamp, json: { offset, length, ...rest } }) => JSON.stringify([urlkey, timestamp, rest])).sort();
  t.check(
    'export --format wacz reads the capture through its HAR download, and writes the records, pages and list of the HAR read from a file',
    wrote.startsWith('reading 52 requests through the HAR download\n') &&
      JSON.stringify(facts(old)) === JSON.stringify(facts(file)) &&
      JSON.stringify(old.pages) === JSON.stringify(file.pages) &&
      old.files.get('netcapture/skipped.jsonl').equals(file.files.get('netcapture/skipped.jsonl')) &&
      // 34 entries' response and request, and 3 WebSockets' handshake pair and frames.
      old.records.length === 77 &&
      file.records.length === 77,
    wrote,
  );

  // The rebuild bundle: the reports through the download, the scripts and stylesheets with view=entry, and nothing the release cannot give.
  const bundleDir = join(await h.newDir('bundle'), 'shop');
  const bundled = await cli('export', '--format', 'bundle', '--out', bundleDir);
  const bundleFiles = await readdir(bundleDir, { recursive: true }).catch(() => []);
  t.check(
    'export --format bundle reads the reports through the download and the stylesheets and scripts with view=entry, and says the release keeps no page activity',
    /^wrote .* · \d+ screens? · 2 OpenAPI documents · \d+ channels? · 0 assets \(0B?\) · coverage\.json$/m.test(bundled) &&
      bundled.includes('note       the server keeps no page activity (no "events" feature): no outline, snapshot or screenshot') &&
      bundleFiles.some((f) => /^styles[\\/]/.test(f)) && bundleFiles.some((f) => /^scripts[\\/]/.test(f)) && bundleFiles.includes('coverage.json'),
    `${bundled.trim()} | ${bundleFiles.filter((f) => !f.startsWith('screens')).join(', ')}`,
  );

  // The release keeps no blob, and its handshake says so: gc asks nothing of it.
  const gc = await h.cli(['gc', '--project', 'acme-shop'], { url: server.url, allowFail: true });
  const gcList = await h.cli(['gc', '--list'], { url: server.url, allowFail: true });
  t.check(
    'gc and gc --list say the release keeps no blobs, and exit 1',
    [gc, gcList].every((r) => r.code === 1 && r.stdout === '' && r.stderr.trim() === 'this server does not keep blobs (no "blobs" feature)'),
    JSON.stringify([gc, gcList]),
  );
});
