// The outline side of the page agent (extension/page/agent.js) in real
// Chrome, across the captures one page lives through: what each new capture
// finds of the one before in a page that stayed open.
//
//   node test/e2e/scenarios/outline-agent.mjs
//
// A Standard capture is stopped and another started over a page still open,
// a large one whose outlines reach a budget: the second capture outlines it
// at once, as a load, and the agent's outlines are as far apart as in a
// fresh document, not as far as the first capture left them. An agent whose
// port does not answer after a worker restart takes an outline after a
// click, which it holds for the port, and Stop comes first: the next
// capture records none of it. Stop comes while Snapshot now's outline
// waits for an idle callback whose id is that of a timer of the agent's
// world, which still fires. A page left under Outlines alone, which
// listens for no action, is shown again from the back/forward cache under
// Light, and its clicks are recorded; one left under Light, which takes no
// outlines, is shown again under Standard, and is outlined as a load. What
// the agent's world holds (`__netcapture.state()`) is read with
// chrome.scripting, in that world, where the port is made one that does
// not answer.

import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';

await h.scenario('outline-agent', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('oa');
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 30_000 });
  /** What the agent of a tab's top frame says of itself (state()), and what its listeners cost (stats()). */
  const agentOf = (tabId) =>
    ext.evaluate(
      async (id) =>
        (
          await chrome.scripting.executeScript({
            target: { tabId: id },
            func: () => ({ state: globalThis.__netcapture?.state?.() ?? null, stats: globalThis.__netcapture?.stats?.() ?? null }),
          })
        )[0]?.result,
      tabId,
    );
  /** The current capture's event `match` accepts, on the server or still queued, or null after `timeout`. */
  const eventOf = (match, what, timeout = 20_000) => ext.waitForEvent(match, { server: ref, project: PROJECT, what, timeout }).catch(() => null);

  // --- a second capture on a tab still open ---------------------------------------
  t.section('a second capture on a tab still open');
  // Rows of text and a button, more than an outline keeps: each outline of
  // it reaches a budget, which doubles the time before the next.
  const big = await h.openPage(browser, site.url(`/outline/storm?token=${token}-b&rows=1500&layout=divs`));
  await ready(big);
  const bigTab = await ext.tabIdOf(big);
  await ext.chooseRecording({ preset: 'standard' });
  await ext.startCapture({ label: 'first', project: PROJECT });
  await ext.waitForAttached([bigTab]);
  const firstLoad = await eventOf((e) => e.kind === 'outline' && e.tab === bigTab && e.reason === 'load', 'the load outline of the first capture');
  const left = (await agentOf(bigTab))?.state;
  await ext.stopCapture();
  await ext.startCapture({ label: 'second', project: PROJECT });
  await ext.waitForAttached([bigTab]);
  // As soon as it is armed again, before its next outline doubles the time again.
  const armed = await h.waitFor(async () => {
    const s = (await agentOf(bigTab))?.state;
    return s?.state === 'armed' && s.outlines ? s : null;
  }, { what: 'the agent armed by the second capture', timeout: 20_000 });
  const secondLoad = await eventOf((e) => e.kind === 'outline' && e.tab === bigTab && e.reason === 'load', 'the load outline of the second capture');
  await ext.stopCapture();
  await big.close();
  t.check(
    "the first capture's load outline reached a budget, and the agent then waited longer between outlines",
    Boolean(firstLoad?.truncated) && left?.gap > 1000,
    JSON.stringify({ truncated: firstLoad?.truncated, gap: left?.gap }),
  );
  t.check('a capture started over a page still open outlines it at once, as a load', secondLoad !== null, JSON.stringify(secondLoad));
  t.check(
    "and its agent's outlines are as far apart as in a fresh document, not as the capture before left them",
    armed.gap === 1000,
    JSON.stringify({ before: left?.gap, now: armed.gap }),
  );

  // --- an outline held for a port when Stop came ----------------------------------
  t.section('an outline held for a port when Stop came');
  const shop = await h.openPage(browser, site.url(`/outline/shop?token=${token}`));
  await ready(shop);
  const shopTab = await ext.tabIdOf(shop);
  await ext.startCapture({ label: 'held', project: PROJECT });
  await ext.waitForAttached([shopTab]);
  await eventOf((e) => e.kind === 'outline' && e.tab === shopTab && e.reason === 'load', 'the load outline of the shop');
  // The agent's next port never answers, as a worker on its way back does
  // not yet: what it takes meanwhile is held for it.
  await ext.evaluate(
    async (id) =>
      chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => {
          globalThis.__e2eConnect = chrome.runtime.connect;
          chrome.runtime.connect = () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} });
        },
      }),
    shopTab,
  );
  await ext.restartWorker();
  const unanswered = await h.waitFor(async () => {
    const s = (await agentOf(shopTab))?.state;
    return s?.state === 'armed' && s.port && !s.ready ? s : null;
  }, { what: 'the agent on a port that does not answer', timeout: 20_000 });
  await shop.click('#nothing');
  // The outline after it: the page settles half a second after the click, and is then idle.
  await h.observationWindow(2000);
  await ext.stopCapture();
  await ext.evaluate(
    async (id) =>
      chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => {
          chrome.runtime.connect = globalThis.__e2eConnect;
          delete globalThis.__e2eConnect;
        },
      }),
    shopTab,
  );
  const after = await ext.startCapture({ label: 'after held', project: PROJECT });
  await ext.waitForAttached([shopTab]);
  const session = await eventOf((e) => e.kind === 'session', 'the session of the next capture');
  await eventOf((e) => e.kind === 'outline' && e.tab === shopTab && e.reason === 'load', "the next capture's load outline of the shop");
  // Time for an outline held from before to come after it.
  await h.observationWindow(1000);
  const outlinesAfter = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'outline' && e.tab === shopTab);
  t.check(
    'the next capture records no outline the agent took in the capture before, while its port did not answer',
    unanswered && session && outlinesAfter.length > 0 && outlinesAfter.every((e) => e.t >= session.t && e.reason !== 'action'),
    JSON.stringify({ session: session?.t, outlines: outlinesAfter.map((e) => [e.reason, e.t]) }),
  );
  await ext.stopCapture();

  // --- Stop while an outline waits for the page to be idle -----------------------
  t.section('Stop while an outline waits for the page to be idle');
  await ext.startCapture({ label: 'idle', project: PROJECT });
  await ext.waitForAttached([shopTab]);
  await eventOf((e) => e.kind === 'outline' && e.tab === shopTab && e.reason === 'load', 'the load outline of the shop');
  // A timer of the agent's world, and an idle callback that never comes,
  // given that timer's id: the two kinds of id are numbered apart, and can meet.
  await ext.evaluate(
    async (id) =>
      chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => {
          globalThis.__e2eFired = false;
          const timer = setTimeout(() => (globalThis.__e2eFired = true), 3000);
          globalThis.__e2eIdle = globalThis.requestIdleCallback;
          globalThis.requestIdleCallback = () => timer;
        },
      }),
    shopTab,
  );
  // Its pace: a second after the load outline, Snapshot now's goes to wait for the page to be idle.
  await h.observationWindow(1200);
  await ext.snapshotNow('', { page: shop });
  await h.observationWindow(300);
  await ext.stopCapture();
  // Past the timer's 3 seconds.
  await h.observationWindow(3200);
  const fired = await ext.evaluate(
    async (id) =>
      (
        await chrome.scripting.executeScript({
          target: { tabId: id },
          func: () => {
            globalThis.requestIdleCallback = globalThis.__e2eIdle;
            return globalThis.__e2eFired;
          },
        })
      )[0]?.result,
    shopTab,
  );
  t.check('Stop drops the outline waiting for an idle callback without cancelling a timer of the same number', fired === true, String(fired));
  await shop.close();

  // --- a page shown again from the back/forward cache in a later capture ----------
  t.section('a page shown again from the back/forward cache in a later capture');
  const act = await h.openPage(browser, site.url(`/activity?token=${token}`));
  await ready(act);
  const actTab = await ext.tabIdOf(act);
  /** Leave the page for the next, which Chrome may keep in its back/forward cache, under the capture recording, then stop it. */
  const leaveAndStop = async () => {
    await Promise.all([act.waitForNavigation(), act.click('#next')]);
    await ready(act);
    await ext.stopCapture();
  };
  /** Back to the page, in the capture recording: the navigate of the way back. */
  const back = async (what) => {
    await act.goBack();
    return eventOf((e) => e.kind === 'navigate' && e.tab === actTab && e.how !== 'existing', what);
  };
  // Left under Outlines alone, which listens for no action, and shown again under Light.
  await ext.chooseRecording({ preset: 'custom', actions: false, outlines: true });
  await ext.startCapture({ label: 'outlines alone', project: PROJECT });
  await ext.waitForAttached([actTab]);
  await eventOf((e) => e.kind === 'outline' && e.tab === actTab && e.reason === 'load', 'the load outline under Outlines alone');
  await leaveAndStop();
  await ext.chooseRecording({ preset: 'light' });
  await ext.startCapture({ label: 'light', project: PROJECT });
  await ext.waitForAttached([actTab]);
  const toLight = await back('the way back under Light');
  if (toLight?.how === 'back-forward') {
    await act.click('#hash');
    const click = await eventOf((e) => e.kind === 'click' && e.tab === actTab && e.t > toLight.t, 'the click on the page shown again');
    t.check(
      'a page left under Outlines alone and shown again under Light from the back/forward cache has its clicks recorded',
      click?.name === 'fragment',
      JSON.stringify(click),
    );
  } else {
    t.note(`Chrome did not restore the page from its back/forward cache (navigate how ${toLight?.how}): nothing to check of Light after Outlines alone`);
  }
  // Left under Light, which takes no outlines, and shown again under Standard.
  await leaveAndStop();
  await ext.chooseRecording({ preset: 'standard' });
  await ext.startCapture({ label: 'standard', project: PROJECT });
  await ext.waitForAttached([actTab]);
  const toStandard = await back('the way back under Standard');
  if (toStandard?.how === 'back-forward') {
    const load = await eventOf((e) => e.kind === 'outline' && e.tab === actTab && e.reason === 'load' && e.t > toStandard.t, 'the outline of the page shown again');
    t.check(
      'a page left under Light and shown again under Standard from the back/forward cache is outlined as a load, naming the way back',
      load?.of === toStandard.id,
      JSON.stringify(load && { reason: load.reason, of: load.of, url: load.url }),
    );
  } else {
    t.note(`Chrome did not restore the page from its back/forward cache (navigate how ${toStandard?.how}): nothing to check of Standard after Light`);
  }
  await ext.stopCapture();
});
