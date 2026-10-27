// netcapture never records its own server, nor the server's secret, during
// an all-tabs capture.
//
//   node test/e2e/scenarios/self-record.mjs
//
// The server's web UI (/captures) sends the secret in x-netcapture-secret
// with every API call, and the application's front page shows it in the body
// of POST /api/reveal, where header redaction cannot reach. The capture
// leaves out the origin of the server it uploads to. Run against the
// reference server, and against the application too when it is built (`npm
// run build`, as CI does before the browser tests), each with a browser of
// its own:
//
//   1. A tab showing the web UI, unlocked with the secret, is open before
//      Start, and another is opened at it during the capture, as a bookmark
//      opens one. Neither is ever attached, and both call the API with the
//      secret while recording; on the application the first also reveals
//      the secret.
//   2. Two recorded pages of the fixture site embed the web UI in a frame:
//      one on the site's address, 127.0.0.1 like the server, so the frame is
//      same-site and in the page's own process; one on blog.example.test, so
//      the frame is out of process, a child target the recorder stays
//      attached to. Each frame of the reference server is unlocked; the
//      application refuses to be framed (frame-ancestors 'none'), so its
//      frames show Chrome's error page, their document requests made all the
//      same. Each page sends the secret to an API of its own site, which
//      echoes it in response headers, and to the server's API, which the
//      browser refuses (CORS).
//   3. A recorded tab goes to the web UI and unlocks it: it is let go, and
//      attached again once it comes back to the site.
//   4. Push now while recording, then Stop, which must upload everything.
//      The uploads come from the extension's service worker, which the
//      recorder never attaches to, so they are no way into the HAR and are
//      not looked for there.
//
// The HAR the CLI downloads must hold the secret nowhere, no request to the
// server's origin, nothing from the tabs showing the server and no page of
// the server; and still hold the site's own requests, with the secret's
// headers [redacted].
//
// The worker is instrumented from outside, as in stop-no-reattach:
// chrome.debugger.attach is wrapped to log every call, and a listener logs
// the requests to the server that the extension's sessions report, which
// shows that leaving them out is the capture's doing.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const LABEL = 'self-record';
/** The application's NETCAPTURE_REVEAL_PASSWORD: with it, POST /api/reveal answers with the secret. */
const REVEAL_PASSWORD = 'reveal-password-e2e';

/** Logs chrome.debugger.attach calls and the server's requests seen by the extension's sessions in globalThis.__e2e. */
async function instrument(ext, serverOrigin) {
  const result = await ext.evaluate((origin) => {
    if (globalThis.__e2e) return 'already';
    const rec = { attaches: [], serverRequests: [] };
    globalThis.__e2e = rec;
    const dbg = chrome.debugger;
    const attach = dbg.attach;
    dbg.attach = function (target, ...rest) {
      rec.attaches.push({ at: Date.now(), tabId: target?.tabId ?? null });
      return attach.call(dbg, target, ...rest);
    };
    dbg.onEvent.addListener((source, method, params) => {
      const url = params?.request?.url;
      if (method === 'Network.requestWillBeSent' && url?.startsWith(`${origin}/`)) {
        rec.serverRequests.push({ at: Date.now(), tabId: source.tabId, child: Boolean(source.sessionId), url });
      }
    });
    return dbg.attach !== attach ? 'installed' : 'not writable';
  }, serverOrigin);
  if (result !== 'installed') throw new Error(`worker instrumentation: ${result}`);
}
const readLog = (ext) => ext.evaluate(() => (globalThis.__e2e ? JSON.parse(JSON.stringify(globalThis.__e2e)) : null));

/** A response of the server's API to a request that carried the secret. */
const secretCall = (server) => (res) =>
  res.url().startsWith(`${server.url}/api/`) && res.request().headers()['x-netcapture-secret'] === h.SECRET;

/**
 * Unlock the web UI in `frame` (a page's main frame or a frame in it) with
 * the secret, as a person does, and wait for its first API call with it.
 * `page` is the tab: its response events cover its frames.
 */
async function unlock(page, frame, server) {
  await frame.waitForSelector('form input[type=password]', { timeout: 15_000 });
  await frame.type('form input[type=password]', h.SECRET);
  await Promise.all([page.waitForResponse(secretCall(server), { timeout: 15_000 }), frame.click('form button')]);
}

/**
 * The application's front page in `frame`: reveal the secret with the
 * password, as a person does. Resolves to the secret in the body of the
 * answer to POST /api/reveal.
 */
async function reveal(page, frame, server) {
  await frame.goto(`${server.url}/`);
  await frame.waitForSelector('form input[type=password]', { timeout: 15_000 });
  await frame.type('form input[type=password]', REVEAL_PASSWORD);
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${server.url}/api/reveal` && r.request().method() === 'POST', { timeout: 15_000 }),
    frame.click('form button[type=submit]'),
  ]);
  return (await res.json()).secret;
}

await h.scenario('self-record', async (t) => {
  const site = await h.startFixtureSite();
  const servers = [['reference server', async () => h.startReferenceServer({ dataDir: await h.newDir('reference') })]];
  if (existsSync(join(h.REPO, '.next', 'BUILD_ID'))) {
    const env = { NETCAPTURE_REVEAL_PASSWORD: REVEAL_PASSWORD };
    servers.push(['application', async () => h.startApp({ dataDir: await h.newDir('app'), env })]);
  } else {
    t.note('the application is not built, so only the reference server is tried; `npm run build` adds it');
  }

  for (const [name, start] of servers) {
    t.section(name);
    const sectionStart = Date.now();
    const server = await start();
    const isApp = name === 'application';
    const onServer = (url) => url.startsWith(`${server.url}/`) || url.startsWith(`ws://${h.HOST}:${server.port}/`);
    t.log(`${name} ${server.url}, fixture site ${site.origin('blog')}`);

    const { browser, ext, close } = await h.launchChrome();
    await ext.setSettings({ serverBase: server.url, ingestSecret: h.SECRET, project: PROJECT, scope: 'all-tabs', redactSecrets: false });
    await instrument(ext, server.url);

    // --- before Start ---------------------------------------------------------
    // The web UI, unlocked: it keeps the secret in sessionStorage and sends it
    // with every API call, also after a reload.
    const serverTab = await h.openPage(browser, `${server.url}/captures`);
    await unlock(serverTab, serverTab.mainFrame(), server);
    const serverTabId = await ext.tabIdOf(serverTab);
    // The site's address is 127.0.0.1 too, so a frame of the server there is
    // same-site with the page; on blog.example.test it is cross-site.
    const sameSiteOrigin = `http://${h.HOST}:${site.hosts.blog.port}`;
    const sameSite = await h.openPage(browser, `${sameSiteOrigin}/blank`);
    const crossSite = await h.openPage(browser, site.url('/blank'));
    const roaming = await h.openPage(browser, site.url('/blank', 'app'));
    const ids = { sameSite: await ext.tabIdOf(sameSite), crossSite: await ext.tabIdOf(crossSite), roaming: await ext.tabIdOf(roaming) };

    const { state: started } = await ext.startCapture({ label: LABEL, project: PROJECT });
    const captureId = started.captureId;
    await ext.waitForAttached(Object.values(ids));
    const atStart = (await ext.attachedTabs()).map((x) => x.tabId);
    t.check(
      'the tab showing the server is not attached at Start, and not reported as refused',
      !atStart.includes(serverTabId) && (started.attachErrors ?? []).length === 0,
      `server tab ${serverTabId}, attached ${JSON.stringify(atStart)}, attach errors ${JSON.stringify(started.attachErrors)}`,
    );

    // --- 1. tabs showing the server -------------------------------------------
    await Promise.all([serverTab.waitForResponse(secretCall(server), { timeout: 15_000 }), serverTab.reload()]);
    if (isApp) {
      const shown = await reveal(serverTab, serverTab.mainFrame(), server);
      t.check('the tab showing the application reveals the secret, in a response body', shown === h.SECRET, `revealed ${JSON.stringify(shown)}`);
    }
    const newTabUrl = `${server.url}/captures`;
    const newTabId = await ext.evaluate(
      (url) => chrome.windows.create({ url, focused: false, width: 1000, height: 700 }).then((w) => w.tabs[0].id),
      newTabUrl,
    );
    const newTarget = await browser.waitForTarget((x) => x.type() === 'page' && x.url() === newTabUrl && x !== serverTab.target(), {
      timeout: 15_000,
    });
    const newTab = await newTarget.page();
    await unlock(newTab, newTab.mainFrame(), server);

    // --- 2. frames of the server in recorded pages ----------------------------
    const framePages = [
      { label: 'same-site', page: sameSite, tabId: ids.sameSite, url: `${sameSiteOrigin}/server-frame?port=${server.port}` },
      { label: 'cross-site', page: crossSite, tabId: ids.crossSite, url: site.url(`/server-frame?port=${server.port}`) },
    ];
    for (const f of framePages) {
      await f.page.goto(f.url);
      await h.pageDone(f.page);
      f.frame = f.page.frames().find((x) => x.parentFrame() === f.page.mainFrame());
      if (!f.frame) throw new Error(`no frame in ${f.url}: ${f.page.frames().map((x) => x.url())}`);
    }
    if (isApp) {
      const shown = await Promise.all(framePages.map((f) => f.frame.$('form input[type=password]').then(Boolean, () => false)));
      t.check(
        'the application refuses to be framed: neither frame shows its web UI',
        shown.every((ui) => !ui) && framePages.every((f) => f.frame.url() !== `${server.url}/captures`),
        JSON.stringify(framePages.map((f, i) => [f.label, f.frame.url(), shown[i]])),
      );
    } else {
      // Chrome reports an out-of-process frame as a target of its own, which
      // the recorder's auto-attach picks up; a same-site frame is not one.
      const frameTargets = browser.targets().filter((x) => x.type() !== 'page' && x.url().startsWith(`${server.url}/`));
      t.check(
        'the cross-site frame of the server is out of process, and the same-site one is not',
        frameTargets.length === 1,
        JSON.stringify(frameTargets.map((x) => [x.type(), x.url()])),
      );
    }
    for (const f of framePages) {
      if (!isApp) await unlock(f.page, f.frame, server);
      const calls = await f.page.evaluate((secret) => window.callApis(secret), h.SECRET);
      t.check(`the ${f.label} page sends the secret to its own site`, calls.site === 200, `site ${calls.site}, server ${calls.server}`);
    }
    await ext.waitForAllRecorded(
      framePages.flatMap((f) => [f.url, `${new URL(f.url).origin}/api/secret-echo`]),
      { server, project: PROJECT },
    );

    // --- 3. a recorded tab goes to the server, and comes back -----------------
    const leftAt = Date.now();
    await roaming.goto(`${server.url}/captures`);
    const letGo = await h
      .waitFor(async () => !(await ext.isAttached(ids.roaming)), { timeout: 5000, what: 'the tab at the server let go' })
      .then(
        () => true,
        () => false,
      );
    t.check('a recorded tab that goes to the server is let go', letGo);
    await unlock(roaming, roaming.mainFrame(), server);
    await Promise.all([roaming.waitForResponse(secretCall(server), { timeout: 15_000 }), roaming.reload()]);
    const whileThere = (await readLog(ext)).attaches.filter((a) => a.tabId === ids.roaming && a.at >= leftAt);
    t.check(
      'and is not attached again while it shows the server and calls its API',
      whileThere.length === 0 && !(await ext.isAttached(ids.roaming)),
      JSON.stringify(whileThere),
    );
    const back = h.token('back');
    await roaming.goto(site.url(`/fetch-page?token=${back}`, 'app'));
    await h.pageDone(roaming);
    await ext.waitForAttached([ids.roaming]);
    // Its first load can race the attach (docs/extension.md, Limitations), so
    // a reload makes sure of a load recorded after it.
    await roaming.reload();
    await h.pageDone(roaming);
    await ext.waitForRecorded(`/api/items.json?token=${back}`, { server, project: PROJECT });
    t.check('and attached again once it comes back to the site', await ext.isAttached(ids.roaming));

    // --- 4. uploads during the capture, and Stop ------------------------------
    const pushed = await ext.pushNow();
    t.check(
      'Push now uploaded to the server during the capture',
      pushed.uploaded > 0 && pushed.lastError == null,
      `uploaded ${pushed.uploaded}, error ${pushed.lastError}`,
    );
    const { state: stopped } = await ext.stopCapture();
    t.check(
      'Stop uploads everything',
      stopped.lastError == null && stopped.pending === 0 && stopped.uploaded === stopped.entries,
      `entries ${stopped.entries}, uploaded ${stopped.uploaded}, pending ${stopped.pending}, error ${stopped.lastError}`,
    );
    t.check('nothing is left attached', (await ext.attachedTabs()).length === 0, JSON.stringify(await ext.attachedTabs()));

    const log = await readLog(ext);
    t.check('the worker ran throughout, so its log covers the capture', log != null);
    const attachedServerTabs = (log?.attaches ?? []).filter((a) => a.tabId === serverTabId || a.tabId === newTabId);
    t.check(
      'neither tab showing the server was ever attached',
      attachedServerTabs.length === 0,
      `server tabs ${serverTabId} and ${newTabId}; attach calls ${JSON.stringify((log?.attaches ?? []).map((a) => a.tabId))}`,
    );
    const seen = log?.serverRequests ?? [];
    // A frame the application refused has only its document request, which
    // Chrome reports on whichever session holds the frame then; one of the
    // reference server is out of process by the time it calls the API.
    const seenIn = (tabId, child) => seen.filter((r) => r.tabId === tabId && (child === null || r.child === child)).length;
    const inCrossSite = seenIn(ids.crossSite, isApp ? null : true);
    t.check(
      "the recorder's sessions saw the server's requests in both frames, so leaving them out is the capture's doing",
      seenIn(ids.sameSite, false) > 0 && inCrossSite > 0,
      `same-site page ${seenIn(ids.sameSite, false)}, cross-site frame ${inCrossSite}, all ${seen.length}`,
    );
    const echoed = site.requests.filter((r) => r.at >= sectionStart && r.path === '/api/secret-echo');
    t.check(
      'both pages sent the secret to the site in a header',
      echoed.length === 2 && echoed.every((r) => r.headers['x-netcapture-secret'] === h.SECRET),
      `${echoed.length} requests`,
    );

    // --- the HAR ----------------------------------------------------------------
    const file = join(t.dir, `${isApp ? 'application' : 'reference'}-${captureId}.har`);
    await h.cli(['get', captureId, '--out', file, '--project', PROJECT], { url: server.url });
    const text = await readFile(file, 'utf8');
    const har = JSON.parse(text);
    const entries = har.log.entries;
    const urls = entries.map((e) => e.request.url);
    t.log(`HAR: ${entries.length} entries, ${har.log.pages.length} pages, ${text.length} bytes`);
    for (const url of urls) t.log(`   ${h.short(url)}  ${new URL(url).host}`);

    t.check('the secret appears nowhere in the HAR', !text.includes(h.SECRET), `found at offset ${text.indexOf(h.SECRET)}`);
    if (isApp) t.check('nor does the reveal password', !text.includes(REVEAL_PASSWORD), `found at offset ${text.indexOf(REVEAL_PASSWORD)}`);
    // The extension's uploads go to this origin too, so a check of its own for
    // them could only fail along with this one; and they come from the
    // service worker, which no session of the recorder sees (step 4).
    const toServer = urls.filter(onServer);
    t.check("no request to the server's origin is recorded", toServer.length === 0, JSON.stringify(toServer));
    t.check('nothing from the tabs showing the server', !entries.some((e) => e._tabId === serverTabId || e._tabId === newTabId));
    const serverPages = har.log.pages.filter((p) => onServer(String(p.title)));
    t.check('no page of the server', serverPages.length === 0, JSON.stringify(serverPages.map((p) => p.title)));

    t.check(
      'the pages around the frames are recorded',
      framePages.every((f) => entries.some((e) => e.request.url === f.url && e._tabId === f.tabId)),
      JSON.stringify(framePages.map((f) => f.url)),
    );
    const echoes = entries.filter((e) => new URL(e.request.url).pathname === '/api/secret-echo');
    const secretHeaders = echoes
      .flatMap((e) => [...e.request.headers, ...e.response.headers])
      .filter((x) => x.name.toLowerCase().includes('x-netcapture-secret'));
    t.check(
      "the site's own calls with the secret are recorded, from both pages",
      echoes.length === 2 && echoes.every((e) => e.response.status === 200 && e.response.content.text?.includes('x-netcapture-secret-previous')),
      `${echoes.length} entries`,
    );
    t.check(
      'with every header named after the secret [redacted], in requests and responses',
      secretHeaders.length >= 8 && secretHeaders.every((x) => x.value === '[redacted]'),
      `${secretHeaders.length} headers: ${JSON.stringify(secretHeaders.slice(0, 4))}`,
    );
    t.check('and the page of the tab that came back from the server', urls.some((u) => u.includes(`/api/items.json?token=${back}`)));
    t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');

    await close();
    await server.stop();
  }
});
