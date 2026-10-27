// What an outline costs on the page's main thread (design risk 3,
// docs/extension.md#what-an-outline-costs): with Standard on, on the fixture
// site's large pages, the time outline() takes, measured in the agent's own
// world over many calls, as is and with the CPU slowed four times, and the
// outlines the agent takes while recording, as it measures them itself
// (performance.now() around its walk). The pages are a table of 3,000 rows
// that changes every animation frame (the storm), the same rows as elements
// with no role, with text and a button each, and as bare nested elements, a
// server-rendered admin table of 500 posts, and a client-rendered app of
// 2,000 and of 20,000 cards with shadow DOM. It also checks what the budgets
// promise there: no walk past its 30 ms by more than a step, an outline on
// the storm, which never settles, taken 3 seconds after its click, and the
// next outline of a frame whose outline reached a budget twice as long
// after. The numbers are printed as notes and written to outline-cost.json
// in the run directory; the checks guard against a cost far above what
// docs/extension.md gives. Which budget a walk reaches first, its nodes or
// its time, depends on how fast the machine is, so what the walk keeps and
// how far it goes is checked on an outline taken with a clock that never
// runs out, the same on any machine, and a step past the time budget is
// allowed four times as long with the CPU slowed four times.
//
//   node test/e2e/scenarios/outline-cost.mjs
//
//   OUTLINE_COST_RUNS=<n>   outline() calls per page (default 30)

import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const RUNS = Number(process.env.OUTLINE_COST_RUNS) || 30;
/** The time budget of a walk, and how far past it a walk may go: it is checked every 32 elements, and a slow name read can fall between. */
const BUDGET_MS = 30;
const OVER_MS = 15;
/** How many times slower the slowed calls run: a step past the budget takes that much longer too. */
const SLOWDOWN = 4;

await h.scenario('outline-cost', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('oc');
  const PAGES = {
    storm: { url: site.url(`/outline/storm?token=${token}&rows=3000`), poke: '#poke' },
    stormDivs: { url: site.url(`/outline/storm?token=${token}-d&rows=3000&layout=divs`), poke: '#poke' },
    stormBare: { url: site.url(`/outline/storm?token=${token}-b&rows=6000&layout=bare`), poke: '#poke' },
    admin: { url: site.url(`/admin/posts?token=${token}&rows=500`), poke: 'tbody tr:nth-child(3) button.edit' },
    app: { url: site.url(`/app?token=${token}&rows=2000`, 'app'), poke: '.card:nth-child(3) app-button' },
    appHuge: { url: site.url(`/app?token=${token}-h&rows=20000`, 'app'), poke: '.card:nth-child(3) app-button' },
  };
  const pages = {};
  for (const [name, { url }] of Object.entries(PAGES)) {
    pages[name] = await h.openPage(browser, url);
    await pages[name].waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 60_000 });
  }
  const elements = {};
  for (const [name, p] of Object.entries(pages)) elements[name] = await p.evaluate(() => document.getElementsByTagName('*').length);

  await ext.chooseRecording({ preset: 'standard' });
  await ext.choosePages('all');
  const started = await ext.startCapture({ label: 'outline cost', project: PROJECT });
  t.check('the capture records outlines on every site', started.state.policy?.outlines === true && started.state.policy.pages === 'all', JSON.stringify(started.state.policy));
  const tabs = {};
  for (const [name, p] of Object.entries(pages)) tabs[name] = await ext.tabIdOf(p);
  await ext.waitForAttached(Object.values(tabs));
  /** What the agent of a tab's top frame says of itself, and what its listeners and outlines cost (stats()), with `reset` counted afresh after. */
  const agentOf = (tabId, { reset = false } = {}) =>
    ext.evaluate(
      async (id, again) =>
        (
          await chrome.scripting.executeScript({
            target: { tabId: id },
            args: [again],
            func: (clear) => ({ state: globalThis.__netcapture?.state?.() ?? null, stats: globalThis.__netcapture?.stats?.({ reset: clear }) ?? null }),
          })
        )[0]?.result,
      tabId,
      reset,
    );
  for (const [name, tabId] of Object.entries(tabs)) {
    await h.waitFor(async () => (await agentOf(tabId))?.state?.outlines, { what: `the agent armed for outlines on ${name}`, timeout: 30_000 });
  }

  /**
   * outline() in the agent's world, `runs` times after a first: its times in
   * ms, and what the last gave; and `shape`, what one taken with a clock that
   * never runs out gives, which no machine's speed changes.
   */
  const timeOutlines = (tabId, runs) =>
    ext.evaluate(
      async (id, count) =>
        (
          await chrome.scripting.executeScript({
            target: { tabId: id },
            args: [count],
            func: (n) => {
              const O = globalThis.netcaptureOutline;
              const take = () => O.outline({ ignore: [], maskUrl: globalThis.netcaptureMask.maskUrl, mask: true });
              take();
              const times = [];
              let last = null;
              for (let i = 0; i < n; i++) {
                const started = performance.now();
                last = take();
                times.push(performance.now() - started);
              }
              times.sort((a, b) => a - b);
              const at = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))];
              const untimed = O.outline({ ignore: [], maskUrl: globalThis.netcaptureMask.maskUrl, mask: true, clock: () => 0 });
              return {
                n,
                mean: times.reduce((a, b) => a + b, 0) / n,
                p50: at(0.5),
                p95: at(0.95),
                max: times.at(-1),
                nodes: last.nodes.length,
                walked: last.walked,
                total: last.total,
                truncated: last.truncated ?? null,
                bytes: new TextEncoder().encode(JSON.stringify(last.nodes)).length,
                shape: { nodes: untimed.nodes.length, walked: untimed.walked, truncated: untimed.truncated ?? null },
              };
            },
          })
        )[0]?.result,
      tabId,
      runs,
    );

  t.section('outline() alone');
  const alone = {};
  for (const [name, tabId] of Object.entries(tabs)) {
    await pages[name].bringToFront();
    alone[name] = await timeOutlines(tabId, RUNS);
  }
  const slowed = {};
  for (const [name, tabId] of Object.entries(tabs)) {
    await pages[name].bringToFront();
    await pages[name].emulateCPUThrottling(SLOWDOWN);
    slowed[name] = await timeOutlines(tabId, Math.ceil(RUNS / 3));
    await pages[name].emulateCPUThrottling(null);
  }

  // --- while recording: the outlines the agent takes, after a person's clicks ----------
  t.section('recording');
  const outlineAfter = (tabId, since, what) =>
    ext.waitForEvent((e) => e.kind === 'outline' && e.tab === tabId && e.reason === 'action' && e.t > since, { server: ref, project: PROJECT, what, timeout: 20_000 });
  const clickAt = async (name) => {
    await pages[name].bringToFront();
    const before = Date.now();
    await pages[name].click(PAGES[name].poke);
    const click = await ext.waitForEvent((e) => e.kind === 'click' && e.tab === tabs[name] && e.t >= before - 50, { server: ref, project: PROJECT, what: `the click on ${name}` });
    return click;
  };
  const settles = {};
  const gaps = {};
  for (const name of Object.keys(PAGES)) {
    await agentOf(tabs[name], { reset: true });
    // Two clicks a second apart: the second outline waits for the first's
    // gap, twice as long after one that reached a budget.
    const first = await clickAt(name);
    const firstOutline = await outlineAfter(tabs[name], first.t, `the outline after the first click on ${name}`);
    const second = await clickAt(name);
    const secondOutline = await outlineAfter(tabs[name], firstOutline.t, `the outline after the second click on ${name}`);
    settles[name] = { first: firstOutline.t - first.t, second: secondOutline.t - second.t, truncated: firstOutline.truncated ?? null };
    gaps[name] = secondOutline.t - firstOutline.t;
  }
  const taken = {};
  for (const [name, tabId] of Object.entries(tabs)) taken[name] = (await agentOf(tabId))?.stats?.outline ?? null;
  const stopped = await ext.stopCapture();
  const rows = (await (await fetch(`${ref.url}/api/captures/${encodeURIComponent(stopped.state.captureId)}?project=${PROJECT}&view=events`, { headers: { 'x-netcapture-secret': h.SECRET } })).json()).events;
  const outlines = rows.filter((r) => r.kind === 'outline');

  const chromeVersion = await browser.version();
  const report = { chrome: chromeVersion, platform: process.platform, arch: process.arch, cpus: os.cpus()[0]?.model, runs: RUNS, elements, alone, slowed4x: slowed, taken, settles, gaps };
  await writeFile(join(t.dir, 'outline-cost.json'), JSON.stringify(report, null, 2));
  const ms = (v) => (typeof v === 'number' ? v.toFixed(2) : String(v));
  for (const [label, all] of [['', alone], [` at ${SLOWDOWN}x slowdown`, slowed]]) {
    for (const [name, s] of Object.entries(all)) {
      t.note(`${name} (${elements[name]} elements)${label}: mean ${ms(s.mean)} ms, median ${ms(s.p50)} ms, p95 ${ms(s.p95)} ms, max ${ms(s.max)} ms; ${s.nodes} nodes, ${s.walked} walked, ${s.bytes} bytes${s.truncated ? `, cut at ${s.truncated}` : ''}`);
    }
  }
  for (const [name, s] of Object.entries(taken)) t.note(`${name} while recording: ${s?.n} outlines, mean ${ms(s?.mean)} ms, max ${ms(s?.max)} ms; settled ${settles[name].first} ms after the click, next ${gaps[name]} ms later`);
  t.note(`${chromeVersion}, ${process.platform} ${process.arch}, ${report.cpus}`);

  t.check(
    `no walk went past its ${BUDGET_MS} ms by more than ${OVER_MS} ms as is, or by ${SLOWDOWN} times that slowed ${SLOWDOWN} times`,
    Object.values(alone).every((s) => s.max <= BUDGET_MS + OVER_MS) && Object.values(slowed).every((s) => s.max <= BUDGET_MS + SLOWDOWN * OVER_MS),
    Object.entries({ ...alone }).map(([name, s]) => `${name} ${ms(s.max)} / ${ms(slowed[name].max)}`).join('; '),
  );
  t.check(
    'every outline is within its budgets of nodes and bytes, on every page',
    [...Object.values(alone), ...Object.values(slowed)].every((s) => s.nodes <= 2000 && s.bytes <= 262_144) && outlines.every((r) => r.nodes <= 2000),
    JSON.stringify(Object.fromEntries(Object.entries(alone).map(([name, s]) => [name, [s.nodes, s.bytes]]))),
  );
  const shape = Object.fromEntries(Object.entries(alone).map(([name, s]) => [name, s.shape]));
  t.check(
    "a table's rows and a list's items are cut to their first ones, so the largest pages cost the least to walk",
    shape.storm.walked < 1000 && shape.app.walked < 2000 && shape.appHuge.walked < 2000 && !shape.storm.truncated && !shape.appHuge.truncated,
    JSON.stringify({ storm: shape.storm, app: shape.app, appHuge: shape.appHuge }),
  );
  t.check(
    'a page of elements with no role is walked to a budget, its nodes, or its elements or its time, whichever comes first, and says so',
    shape.stormDivs.truncated === 'nodes' &&
      shape.stormDivs.nodes === 2000 &&
      shape.stormBare.truncated === 'elements' &&
      shape.stormBare.walked <= 20_001 &&
      ['nodes', 'time'].includes(alone.stormDivs.truncated) &&
      ['elements', 'time'].includes(alone.stormBare.truncated),
    JSON.stringify({ untimed: { divs: shape.stormDivs, bare: shape.stormBare }, timed: { divs: [alone.stormDivs.truncated, alone.stormDivs.nodes], bare: [alone.stormBare.truncated, alone.stormBare.walked] } }),
  );
  t.check(
    'the storm, which never settles, is outlined 3 seconds after its click, and a page that does a second after',
    settles.storm.first >= 3000 && settles.storm.first < 5000 && settles.admin.first >= 500 && settles.admin.first < 2500,
    JSON.stringify(settles),
  );
  t.check(
    "after an outline that reached a budget, that frame's next waits twice as long",
    settles.stormDivs.truncated !== null && gaps.stormDivs >= 2000 && gaps.admin < gaps.stormDivs,
    JSON.stringify({ gaps, divs: settles.stormDivs }),
  );
  t.check(
    'the agent took each outline it was asked for, within its budget, and no frame more than one a second',
    Object.values(taken).every((s) => s?.n >= 2 && s.max <= BUDGET_MS + OVER_MS) && perSecondOk(outlines),
    JSON.stringify(taken),
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});

/** Whether no frame of a tab has two outlines less than a second apart, but one of Stop's, which waits for nothing. */
function perSecondOk(outlines) {
  const byFrame = new Map();
  for (const row of outlines) {
    if (row.reason === 'stop' || row.reason === 'manual') continue;
    const key = `${row.tab}:${row.frame ?? row.url}`;
    byFrame.set(key, [...(byFrame.get(key) ?? []), row.t]);
  }
  return [...byFrame.values()].every((times) => times.sort((a, b) => a - b).every((time, i) => i === 0 || time - times[i - 1] >= 990));
}
