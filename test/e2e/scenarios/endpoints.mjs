// The endpoint inventory in real Chrome: the fixture site's shop recorded
// with Network only and with Light, and read back with `netcapture
// endpoints`, `endpoint`, `channels` and `export --format openapi`
// (cli/inventory/).
//
//   node test/e2e/scenarios/endpoints.mjs
//   ENDPOINTS_FIXTURES=1 node test/e2e/scenarios/endpoints.mjs
//
// The shop (/shop on blog.example.test) carries a CSRF token in a <meta>
// tag, which its script sends back in X-CSRF-Token. As it loads it reads
// its cart, its orders and the first of them by the id the list gave, asks
// GraphQL for products, sends a beacon to cdn.example.test, which serves no
// pages, and reads a WebSocket's two events and three messages of an event
// stream. A person then searches (a typeahead), finds and saves a customer,
// the second time without an email (422), places an order and the page
// reads it by its new id, asks for an order there is not (404), opens an
// order's page, goes back, and signs in with a form, POSTed and redirected.
//
// With ENDPOINTS_FIXTURES=1 the two captures are written to
// cli/tests/fixtures/ as the HAR the server gives, each host's port made
// the site's default (8790 to 8793), for the CLI's own tests, which read
// them without a browser (cli/tests/inventory/fixtures.test.mjs).

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HOSTS } from '../../site/server.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
/** The token every page of the walk carries: fixed, so that the fixtures are the same from one recording to the next. */
const TOKEN = 'walk';
const FIXTURES = join(h.REPO, 'cli', 'tests', 'fixtures');

await h.scenario('endpoints', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const counted = (p, name, n = 1) => p.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 15_000 }, name, n);

  /** The walk through the shop, recorded with `preset`; resolves to the capture's id. */
  async function walk(preset, label) {
    const page = await h.openPage(browser, site.url('/blank'));
    const tabId = await ext.tabIdOf(page);
    await ext.chooseRecording({ preset });
    const started = await ext.startCapture({ label, project: PROJECT });
    await ext.waitForAttached([tabId]);
    await page.goto(site.url(`/shop?token=${TOKEN}`));
    await ready(page);
    await page.click('#q');
    await page.keyboard.type('tea');
    await counted(page, 'looked');
    await page.click('#find');
    await counted(page, 'found');
    await page.click('#customer');
    await counted(page, 'saved');
    await page.click('#email', { count: 3 });
    await page.keyboard.press('Backspace');
    await page.click('#customer');
    await counted(page, 'saved', 2);
    await page.click('#order');
    await counted(page, 'ordered');
    await page.click('#order');
    await counted(page, 'ordered', 2);
    await page.click('#missing');
    await counted(page, 'missed');
    await Promise.all([page.waitForNavigation(), page.click('#open')]);
    await ready(page);
    await Promise.all([page.waitForNavigation(), page.click('#back')]);
    await ready(page);
    await Promise.all([page.waitForNavigation(), page.click('#sign-in')]);
    await ready(page);
    await page.click('#user');
    await page.keyboard.type('ada@example.com');
    await page.click('#password');
    await page.keyboard.type('walk-password-1');
    await Promise.all([page.waitForNavigation(), page.click('#go')]);
    await ready(page);
    await ext.waitForAllRecorded(['/shop/sign-in?token=walk', '/shop?token=walk&signed=1', '/sse?n=3', '/ws?quiet=1&feed=shop', '/v2/collect'], {
      server: ref,
      project: PROJECT,
      timeout: 20_000,
    });
    await ext.stopCapture();
    await page.close();
    return started.state.captureId;
  }

  const network = await walk('network', 'shop network');
  const light = await walk('light', 'shop light');

  /** The HAR the server gives, each host's port the site's default, as the fixtures hold it. */
  const fixture = async (id) => {
    let text = JSON.stringify(await h.cliGetHar(id, { url: ref.url, project: PROJECT }), null, 1);
    for (const [i, host] of HOSTS.entries()) text = text.replaceAll(`${host}.example.test:${site.hosts[host].port}`, `${host}.example.test:${8790 + i}`);
    return `${text}\n`;
  };
  const harNetwork = JSON.parse(await fixture(network));
  const harLight = JSON.parse(await fixture(light));
  t.check(
    'both walks reach the server, the Light one with its page activity',
    harNetwork.log.entries.length > 30 && !harNetwork.log._events?.length && harLight.log.entries.length > 30 && harLight.log._events?.some((e) => e.kind === 'click'),
    `${harNetwork.log.entries.length} and ${harLight.log.entries.length} entries, ${harLight.log._events?.length} events`,
  );
  t.check(
    'the password typed is nowhere in either',
    !JSON.stringify(harNetwork).includes('walk-password-1') && !JSON.stringify(harLight).includes('walk-password-1'),
  );
  if (process.env.ENDPOINTS_FIXTURES === '1') {
    await writeFile(join(FIXTURES, 'acme-shop-network.har'), await fixture(network));
    await writeFile(join(FIXTURES, 'acme-shop-light.har'), await fixture(light));
    t.log(`wrote ${FIXTURES}/acme-shop-network.har and acme-shop-light.har`);
  }
});
