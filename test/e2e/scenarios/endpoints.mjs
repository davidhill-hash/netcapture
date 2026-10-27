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
// Read back, the inventory lists each endpoint once across both captures,
// templates the orders' path by the ids in it, says where those ids came
// from (the list, the order just placed) and the CSRF header (the page's
// meta tag), files each request under the screen it was made from (by the
// pages of the Network-only capture, and by the navigate events of the
// Light one, alike), names the origin that serves no pages, lists the
// socket's and the stream's messages, and exports the shop's origin as an
// OpenAPI 3.1 document, with nothing of the password anywhere.
//
// With ENDPOINTS_FIXTURES=1 the two captures are written to
// cli/tests/fixtures/ as the HAR the server gives, each host's port made
// the site's default (8790 to 8793), for the CLI's own tests, which read
// them without a browser: cli/tests/inventory/har-split.test.mjs,
// digest.test.mjs and merge.test.mjs, cli/tests/reports-command.test.mjs,
// and test/compat/new-cli-old-server.mjs. Those that check what the walk
// holds (its endpoints, counts and evidence) change with it. The fixtures
// are committed, as the CLI's tests are run from a fresh clone.

import { readFile, writeFile } from 'node:fs/promises';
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

  // --- the inventory ----------------------------------------------------------
  const blog = site.origin('blog');
  const cdn = site.origin('cdn');
  const cli = (...args) => h.cli([...args, '--project', PROJECT], { url: ref.url });
  const text = await cli('endpoints');
  const out = text.trimEnd().split('\n');
  const json = JSON.parse(await cli('endpoints', '--format', 'json'));
  const find = (inv, method, path) => inv.endpoints.find((e) => e.method === method && e.origin === blog && e.path === path);
  const lineOf = (method, path) => out.find((l) => new RegExp(`^ {2}${method} +${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ ?]`).test(l));
  t.section('endpoints');
  t.check(
    'endpoints reads both captures and lists the shop\'s API, on two origins',
    new RegExp(`^acme-shop · 2 captures \\(\\w{3} \\d{1,2}(?: – \\w{3} \\d{1,2})?\\) · ${harNetwork.log.entries.length + harLight.log.entries.length} requests · 10 API endpoints on 2 origins$`).test(out[0]) &&
      /^cache: 0 captures cached, 2 read \(\d+ chunks?, [\d.]+[KM]\) · templates: 1 from values$/.test(out[1]) &&
      out[2] === blog &&
      out.includes(`${cdn}  (serves no pages)`),
    out.slice(0, 3).join('\n'),
  );
  t.check(
    'each endpoint once across both walks, its calls and statuses counted, the orders\' path templated by the ids in it',
    /14× {2}200·12 404·2 +json {2}2 captures {2}2 screens$/.test(lineOf('GET', '/shop/api/orders/{orderId}') ?? '') &&
      /4× {2}200·2 422·2 +json {2}2 captures {2}\/shop$/.test(lineOf('PATCH', '/shop/api/cart/customer') ?? '') &&
      /4× {2}201 +json {2}2 captures {2}\/shop$/.test(lineOf('POST', '/shop/api/orders') ?? '') &&
      /2× {2}302 +form {2}2 captures {2}\/shop\/sign-in$/.test(lineOf('POST', '/shop/sign-in') ?? '') &&
      /\/graphql \?token {2}SearchProducts +6× /.test(text) &&
      !out.some((l) => /\/shop\/api\/orders\/\d/.test(l)),
    text,
  );
  const order = await cli('endpoint', 'GET /shop/api/orders/{orderId}');
  const orderLines = order.trimEnd().split('\n');
  t.check(
    'the order\'s id came from the list or from the order just placed, and the CSRF header from the page\'s meta tag',
    orderLines[0] === `GET ${blog}/shop/api/orders/{orderId} · 14 calls in 2 captures · from /shop (12), /shop/orders/{orderId} (2)` &&
      /^ {2}\{orderId\} {2}integer {2}14\/14 .*← GET \/shop\/api\/orders 200 \$\.items\[\]\.id \(8\/14\) · ← POST \/shop\/api\/orders 201 \$\.order\.id \(4\/14\)$/.test(orderLines[2] ?? '') &&
      orderLines.some((l) => /^ {2}x-csrf-token {2}string {2}14\/14 {2}e\.g\. "\[masked:token\]" {2}← GET \/shop 200 html meta csrf-token \(14\/14\)/.test(l)),
    order,
  );
  const byCapture = async (id) => JSON.parse(await cli('endpoints', '--capture', id, '--format', 'json'));
  const [onlyNetwork, onlyLight] = [await byCapture(network), await byCapture(light)];
  const summary = (inv) => inv.endpoints.map((e) => [e.method, e.origin, e.path, e.calls, e.screens]);
  t.check(
    'the Light walk files its requests by its navigate events as the Network-only walk does by its pages',
    JSON.stringify(summary(onlyLight)) === JSON.stringify(summary(onlyNetwork)) && find(onlyLight, 'GET', '/shop/api/orders/{orderId}')?.screens.length === 2,
    JSON.stringify({ network: summary(onlyNetwork), light: summary(onlyLight) }),
  );
  const channels = (await cli('channels')).trimEnd().split('\n');
  t.check(
    'channels: the socket\'s events and its subscribe message, the stream\'s ticks, each opened by the shop',
    channels[0] === 'acme-shop · 2 channels in 2 captures' &&
      channels.includes(`${blog}/sse (SSE)  6 opened in 2 captures  opened by /shop`) &&
      channels.includes('  recv  event=tick                  18×  $.i integer · $.token string') &&
      channels.includes(`ws://${new URL(blog).host}/ws  6 opened in 2 captures  opened by /shop`) &&
      channels.includes('  recv  event=cart.updated           6×  $.cart.id integer · $.cart.total number · $.event string') &&
      channels.includes('  send  type=subscribe               6×  $.channel string · $.type string'),
    channels.join('\n'),
  );

  t.section('OpenAPI');
  const file = join(await h.newDir('openapi'), 'shop.openapi.json');
  const wrote = await cli('export', '--format', 'openapi', '--origin', new URL(blog).host, '--out', file);
  const doc = JSON.parse(await readFile(file, 'utf8'));
  const get = doc.paths['/shop/api/orders/{orderId}']?.get;
  const pathParams = Object.entries(doc.paths).every(([path, item]) =>
    Object.values(item).every((op) => [...path.matchAll(/\{([^}]+)\}/g)].every(([, name]) => op.parameters?.some((p) => p.in === 'path' && p.name === name && p.required === true))),
  );
  const ids = Object.values(doc.paths).flatMap((item) => Object.values(item).map((op) => op.operationId));
  t.check(
    'export writes the shop\'s origin as OpenAPI 3.1.0: its paths, each path parameter declared, unique operations, the flows of the order\'s id',
    wrote.trim() === `wrote ${file} (OpenAPI 3.1.0 · 8 paths · 9 operations · examples: none)` &&
      doc.openapi === '3.1.0' &&
      doc.servers?.[0]?.url === blog &&
      pathParams &&
      new Set(ids).size === ids.length &&
      JSON.stringify(get?.parameters?.find((p) => p.in === 'path')) === JSON.stringify({ name: 'orderId', in: 'path', required: true, schema: { type: 'integer' } }) &&
      JSON.stringify(Object.keys(get?.responses ?? {})) === JSON.stringify(['200', '404']) &&
      get['x-netcapture'].flows.some((f) => f.parameter === 'path:orderId' && f.at === '$.order.id' && f.status === 201) &&
      JSON.stringify(Object.keys(doc.paths['/shop/sign-in']?.post?.requestBody?.content ?? {})) === JSON.stringify(['application/x-www-form-urlencoded']),
    `${wrote}\n${JSON.stringify(Object.keys(doc.paths))}`,
  );
  const everything = [text, order, JSON.stringify(json), channels.join('\n'), JSON.stringify(doc), await cli('export', '--format', 'openapi', '--origin', new URL(blog).host, '--out', '-', '--examples', 'masked')].join('\n');
  t.check('the password typed is nowhere in what the reports print or export', !everything.includes('walk-password-1') && everything.includes('[masked:password]'));

  if (process.env.ENDPOINTS_FIXTURES === '1') {
    await writeFile(join(FIXTURES, 'acme-shop-network.har'), await fixture(network));
    await writeFile(join(FIXTURES, 'acme-shop-light.har'), await fixture(light));
    t.log(`wrote ${FIXTURES}/acme-shop-network.har and acme-shop-light.har`);
  }
});
