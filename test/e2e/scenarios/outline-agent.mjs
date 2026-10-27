// The outline side of the page agent (extension/page/agent.js) in real
// Chrome, across the captures one page lives through: what each new capture
// finds of the one before in a page that stayed open.
//
//   node test/e2e/scenarios/outline-agent.mjs
//
// A Standard capture is stopped and another started over a page still open,
// a large one whose outlines reach a budget: the second capture outlines it
// at once, as a load, and the agent's outlines are as far apart as in a
// fresh document, not as far as the first capture left them. What the
// agent's world holds (`__netcapture.state()`) is read with
// chrome.scripting, in that world.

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
});
