// Smoke: the extension records a page that fetches JSON, through its popup,
// and the capture reaches the reference server intact, as the CLI reads it.
//
//   node test/e2e/scenarios/smoke.mjs
//
// The page is on blog.example.test, loaded in a tab that exists before Start,
// so Start attaches it and nothing the page does can race the attach.

import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const LABEL = 'smoke';

await h.scenario('smoke', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  t.log(`reference server ${ref.url}, fixture site ${site.origin('blog')}`);

  const chrome = await h.launchChrome();
  const { browser, ext } = chrome;
  const version = await ext.manifestVersion();
  t.log(`${await browser.version()} (pid ${chrome.pid}), extension ${chrome.extensionId} ${version}`);
  t.check('the extension under test is loaded', version === h.EXTENSION_VERSION, `manifest version ${version}`);

  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);

  const before = await ext.readPopup();
  t.check('nothing is attached before Start', (await ext.attachedTabs()).length === 0, JSON.stringify(await ext.attachedTabs()));
  t.check(
    'the popup is idle, set up, on the project',
    before.title === 'Not recording' && before.setup === null && before.project === PROJECT,
    JSON.stringify(before),
  );

  const started = await ext.startCapture({ label: LABEL, project: PROJECT });
  const captureId = started.state.captureId;
  t.check(
    'Start through the popup begins a capture of the page',
    started.popup.title === `Recording: ${LABEL}` &&
      started.popup.toggle === 'Stop recording' &&
      started.popup.error === null &&
      started.state.project === PROJECT &&
      started.state.uploadEnabled === true &&
      /^\d{8}-\d{6}-smoke$/.test(captureId),
    `${captureId}: popup "${started.popup.title}", error ${started.popup.error}`,
  );
  t.check(
    'Start took the page, not the popup, as the active tab',
    started.state.activeTabId === tabId,
    `activeTabId ${started.state.activeTabId}, page ${tabId}`,
  );
  await ext.waitForAttached([tabId]);

  // fetch-page: the document, a GET of /api/items.json and a POST to /api/echo.
  const token = h.token('smoke');
  await page.goto(site.url(`/fetch-page?token=${token}`));
  await h.pageDone(page);
  const recorded = await ext.waitForEntries(3);
  const popupDuring = await ext.waitForPopup((p) => p.entries === recorded.entries, { what: 'the popup request count' });
  t.check('the popup counts the three requests', popupDuring.entries === 3, `popup shows ${popupDuring.entries} requests`);

  const stopped = await ext.stopCapture();
  const queue = await ext.queueCounts();
  t.check(
    'Stop uploads everything and leaves nothing behind',
    stopped.popup.title === 'Not recording' &&
      stopped.popup.toggle === 'Start recording' &&
      stopped.popup.error === null &&
      stopped.state.lastError === null &&
      stopped.state.pending === 0 &&
      stopped.state.uploaded === stopped.state.entries &&
      queue.entries === 0,
    `entries ${stopped.state.entries}, uploaded ${stopped.state.uploaded}, pending ${stopped.state.pending}, ` +
      `lastError ${stopped.state.lastError}, queue ${JSON.stringify(queue)}`,
  );
  t.check('no tab is left under the debugger', (await ext.attachedTabs()).length === 0, JSON.stringify(await ext.attachedTabs()));

  // --- the server's copy, through the CLI ------------------------------------
  const listOut = await h.cli(['list', '--project', PROJECT], { url: ref.url });
  const row = h.parseList(listOut).find((r) => r.id === captureId);
  t.check(
    'cli list shows the capture, finished, with its label and every request',
    row && row.project === PROJECT && !row.recording && row.label === LABEL && row.requests === stopped.state.uploaded,
    JSON.stringify(row ?? listOut),
  );

  const indexOut = await h.cli(['index', captureId], { url: ref.url });
  const rows = h.parseIndex(indexOut);
  const doc = rows.find((r) => r.url.includes(`/fetch-page?token=${token}`));
  const items = rows.find((r) => r.url.includes(`/api/items.json?token=${token}`));
  const echo = rows.find((r) => r.url.endsWith('/api/echo'));
  t.check(
    'cli index lists the document, the GET and the POST, each 200 with a body',
    rows.length === stopped.state.uploaded && [doc, items, echo].every((r) => r?.status === '200' && r.hasBody) && echo.method === 'POST',
    `\n${indexOut.trimEnd()}`,
  );

  if (items && echo && doc) {
    const itemsEntry = JSON.parse(await h.cli(['entry', captureId, String(items.n)], { url: ref.url }));
    const echoEntry = JSON.parse(await h.cli(['entry', captureId, String(echo.n)], { url: ref.url }));
    const docEntry = JSON.parse(await h.cli(['entry', captureId, String(doc.n)], { url: ref.url }));
    t.check(
      'cli entry has the bodies: the JSON response, the POST data and its echo, the document',
      itemsEntry._resourceType === 'Fetch' &&
        /json/.test(itemsEntry.response.content.mimeType) &&
        JSON.parse(itemsEntry.response.content.text).token === token &&
        JSON.parse(echoEntry.request.postData.text).hello === token &&
        JSON.parse(echoEntry.response.content.text).received.hello === token &&
        docEntry._resourceType === 'Document' &&
        docEntry.response.content.text.includes(`/api/items.json?token=${token}`),
      `items ${itemsEntry.response.content.text?.length} chars, echo POST ${echoEntry.request.postData?.text}`,
    );
  }

  const searchOut = await h.cli(['search', captureId, token], { url: ref.url });
  const hits = Number(searchOut.match(/^(\d+) hits/m)?.[1]);
  t.check('cli search finds the token in the document, the GET and the POST', hits >= 3, searchOut.split('\n')[0]);

  const har = await h.cliGetHar(captureId, { url: ref.url });
  t.check(
    'cli get writes the HAR: finished, labelled, every entry from the page',
    har.log.version === '1.2' &&
      har.log.creator.version === h.PACKAGE_VERSION &&
      har.log._capture.project === PROJECT &&
      har.log._capture.label === LABEL &&
      har.log._capture.status === 'finished' &&
      har.log._capture.entries === stopped.state.uploaded &&
      har.log.entries.length === stopped.state.uploaded &&
      har.log.entries.every((e) => e._tabId === tabId),
    `HAR ${har.log.version}, creator ${JSON.stringify(har.log.creator)}, ${har.log.entries.length} entries, ${har.log.pages.length} pages, ` +
      `${har.log._capture.status}`,
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
