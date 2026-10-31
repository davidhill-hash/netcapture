// What a snapshot costs on the page's main thread (design risk 3,
// docs/extension.md#what-a-snapshot-costs): the serializer's synchronous
// walk (take() of page/snapshot.js), timed in the agent's own world over
// many calls on the fixture site's large pages, as is and with the CPU
// slowed four times, the first call of a capture, which reads every sheet,
// apart from the next ones, which the sheet cache spares; the canvas
// encoding after it (finish()), which runs off the walk; and the snapshots
// the recorder takes while recording, as the agent measures them itself.
// The pages are a server-rendered admin table of 500 posts, a
// client-rendered app of 2,000 and of 20,000 cards with shadow DOM, a table
// of 3,000 rows that changes every animation frame (the storm), the same
// rows as bare nested elements, which no long run collapses, and the
// snapshot cases page with its frames, sheets and canvases. The numbers
// are printed as notes and written to snapshot-cost.json in the run
// directory. The checks guard against a cost far above what
// docs/extension.md gives, on the median call only, and say whether a walk
// was cut short by what most calls did, since a shared machine can pause
// any one call for tens of milliseconds or more; the first call and the
// largest are notes, as is the longest step between two looks at the clock,
// which says what the budget could not stop. The walk stops by the clock
// however slow the thread, so its limit slowed does not grow with the
// slowdown: SNAPSHOT_COST_SLOWDOWN raised on a fast machine shows what a
// slow runner would. That the time budget stops a walk at all is checked
// exactly with a clock that jumps, among a long run's rows here and in the
// snapshot scenario otherwise.
//
//   node test/e2e/scenarios/snapshot-cost.mjs
//
//   SNAPSHOT_COST_RUNS=<n>       take() calls per page (default 20)
//   SNAPSHOT_COST_SLOWDOWN=<n>   how many times the CPU is slowed (default 4)

import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const RUNS = Number(process.env.SNAPSHOT_COST_RUNS) || 20;
/** The walk's time budget, and how far past it the median walk may go as is and slowed. */
const BUDGET_MS = 250;
const OVER_MS = 60;
const SLOWED_OVER_MS = 240;
const SLOWDOWN = Number(process.env.SNAPSHOT_COST_SLOWDOWN) || 4;
const FILES = ['mask.js', 'page/describe.js', 'page/snapshot.js'];

await h.scenario('snapshot-cost', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server'), env: { NETCAPTURE_FEATURES: 'policy,events,blobs' } });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('sc');
  const PAGES = {
    admin: site.url(`/admin/posts?token=${token}&rows=500`),
    app: site.url(`/app?token=${token}&rows=2000`, 'app'),
    appHuge: site.url(`/app?token=${token}-h&rows=20000`, 'app'),
    storm: site.url(`/outline/storm?token=${token}&rows=3000`),
    stormBare: site.url(`/outline/storm?token=${token}-b&rows=6000&layout=bare`),
    cases: site.url(`/snapshot/cases?token=${token}`),
  };
  const pages = {};
  for (const [name, url] of Object.entries(PAGES)) {
    pages[name] = await h.openPage(browser, url);
    await pages[name].waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 60_000 });
  }
  const tabs = {};
  const elements = {};
  for (const [name, p] of Object.entries(pages)) {
    tabs[name] = await ext.tabIdOf(p);
    elements[name] = await p.evaluate(() => document.getElementsByTagName('*').length);
    await ext.evaluate((id, files) => chrome.scripting.executeScript({ target: { tabId: id }, files }), tabs[name], FILES);
  }

  /**
   * take() in the agent's world of a tab's top frame: the first call of a
   * capture, then `runs` more of the same capture, each timed by Chrome's
   * clock, and finish() of the last, which encodes its canvases; with what
   * the last wrote.
   */
  const timeSnapshots = (tabId, runs, key) =>
    ext.evaluate(
      async (id, count, cacheKey) =>
        (
          await chrome.scripting.executeScript({
            target: { tabId: id },
            args: [count, cacheKey],
            func: async (n, capture) => {
              const S = globalThis.netcaptureSnapshot;
              /** The longest a walk went without a look at the clock, what no budget could stop. */
              const steps = [];
              const take = (nonce) => {
                let last = performance.now();
                let step = 0;
                const clock = () => {
                  const now = performance.now();
                  step = Math.max(step, now - last);
                  last = now;
                  return now;
                };
                const taken = S.take({ ignore: [], maskUrl: globalThis.netcaptureMask.maskUrl, mask: true, nonce, cacheKey: capture, clock });
                steps.push(step);
                return taken;
              };
              S.forget();
              const firstStarted = performance.now();
              const first = take('Nonce0000');
              const firstMs = performance.now() - firstStarted;
              // The sheets hoisted are named by their digests from now on, as the worker answers.
              const finishedFirst = await S.finish(first);
              const digests = {};
              finishedFirst.parts.forEach((p, i) => (digests[p.part] = { digest: `sha256:${String(i + 1).padStart(64, 'a')}`, bytes: 10 }));
              S.done('Nonce0000', digests);
              const times = [];
              let last = null;
              let cut = 0;
              for (let i = 0; i < n; i++) {
                const started = performance.now();
                last = take(`Nonce${String(i + 1).padStart(4, '0')}`);
                times.push(performance.now() - started);
                if (last.truncated) cut += 1;
              }
              const encodeStarted = performance.now();
              const finished = await S.finish(last);
              const encodeMs = performance.now() - encodeStarted;
              times.sort((a, b) => a - b);
              steps.sort((a, b) => a - b);
              const at = (q) => times[Math.min(times.length - 1, Math.floor(q * times.length))];
              return {
                n,
                firstMs,
                mean: times.reduce((a, b) => a + b, 0) / n,
                p50: at(0.5),
                p95: at(0.95),
                max: times.at(-1),
                step: steps[Math.floor(steps.length / 2)],
                nodes: last.nodes,
                chars: finished.chars,
                truncated: last.truncated ?? null,
                // How many of the calls were cut short, which one paused call cannot decide.
                cut,
                parts: finished.parts.length,
                canvases: finished.parts.filter((p) => p.mimeType === 'image/webp').length,
                encodeMs,
              };
            },
          })
        )[0]?.result,
      tabId,
      runs,
      key,
    );

  t.section('take() alone');
  const alone = {};
  const slowed = {};
  for (const [name, tabId] of Object.entries(tabs)) {
    await pages[name].bringToFront();
    alone[name] = await timeSnapshots(tabId, RUNS, `cost-${name}`);
  }
  for (const [name, tabId] of Object.entries(tabs)) {
    await pages[name].bringToFront();
    await pages[name].emulateCPUThrottling(SLOWDOWN);
    slowed[name] = await timeSnapshots(tabId, Math.ceil(RUNS / 4), `cost-${name}-slow`);
    await pages[name].emulateCPUThrottling(null);
  }

  // A clock that jumps a millisecond a reading runs out among the 19,900 rows of the run, wherever a machine would.
  const counted = await ext.evaluate(
    async (id) =>
      (
        await chrome.scripting.executeScript({
          target: { tabId: id },
          func: () => {
            const S = globalThis.netcaptureSnapshot;
            let now = 0;
            const taken = S.take({ ignore: [], maskUrl: globalThis.netcaptureMask.maskUrl, mask: true, nonce: 'NonceCut', cacheKey: 'cost-cut', limits: { ...S.LIMITS, ms: 120 }, clock: () => (now += 1) });
            return {
              rows: ['Order 99<', 'Order 100<'].map((text) => taken.html.includes(text)),
              truncated: taken.truncated ?? null,
              said: Number(/ data-nc-collapsed="(\d+)"/.exec(taken.html)?.[1]),
              comment: Number(/<!-- nc-collapsed: ([\d,]+) more div -->/.exec(taken.html)?.[1].replaceAll(',', '')),
              closed: taken.html.endsWith('</html>') && / data-nc-truncated="time"/.test(taken.html),
            };
          },
        })
      )[0]?.result,
    tabs.appHuge,
  );
  t.check(
    "a budget reached among a long run's rows ends the walk there, its first 100 written: the count is of those it passed, and the document says it was cut",
    counted.truncated === 'time' && counted.rows[0] && !counted.rows[1] && counted.said > 0 && counted.said < 19_900 && counted.comment === counted.said && counted.closed,
    JSON.stringify(counted),
  );

  // --- while recording: the snapshots the recorder takes, as the agent measured them --------
  t.section('recording');
  await ext.chooseRecording({ bodies: 'all', cap: null, actions: true, snapshots: true });
  await ext.choosePages('all');
  const started = await ext.startCapture({ label: 'snapshot cost', project: PROJECT });
  t.check('the capture records snapshots on every site', started.state.policy?.snapshots === true && started.state.policy.pages === 'all', JSON.stringify(started.state.policy));
  await ext.waitForAttached(Object.values(tabs));
  const recorded = {};
  for (const [name, tabId] of Object.entries(tabs)) {
    await pages[name].bringToFront();
    // The page open at Start is snapshotted as its load once its agent is armed.
    const load = await ext.waitForEvent((e) => e.kind === 'snapshot' && e.tab === tabId && !e.skipped, { server: ref, project: PROJECT, what: `the snapshot of ${name}`, timeout: 30_000 });
    recorded[name] = { ms: load.ms, nodes: load.nodes, bytes: load.bytes, truncated: load.truncated ?? null, missing: load.missing ?? 0 };
  }
  await ext.stopCapture();

  const chromeVersion = await browser.version();
  const report = { chrome: chromeVersion, platform: process.platform, arch: process.arch, cpus: os.cpus()[0]?.model, runs: RUNS, slowdown: SLOWDOWN, elements, alone, slowed, recorded };
  await writeFile(join(t.dir, 'snapshot-cost.json'), JSON.stringify(report, null, 2));
  const ms = (v) => (typeof v === 'number' ? v.toFixed(1) : String(v));
  for (const [label, all] of [['', alone], [` at ${SLOWDOWN}x slowdown`, slowed]]) {
    for (const [name, s] of Object.entries(all)) {
      t.note(`${name} (${elements[name]} elements)${label}: first ${ms(s.firstMs)} ms, then mean ${ms(s.mean)} ms, median ${ms(s.p50)} ms, p95 ${ms(s.p95)} ms, max ${ms(s.max)} ms; ${s.nodes} elements written, ${s.chars} characters${s.truncated ? `, cut at ${s.truncated}` : ''}, ${s.cut} of ${s.n} calls cut short, longest step between looks at the clock ${ms(s.step)} ms; ${s.canvases} canvases encoded in ${ms(s.encodeMs)} ms`);
    }
  }
  for (const [name, r] of Object.entries(recorded)) t.note(`${name} while recording: ${ms(r.ms)} ms, ${r.nodes} elements, ${r.bytes} bytes${r.truncated ? `, cut at ${r.truncated}` : ''}`);
  t.note(`${chromeVersion}, ${process.platform} ${process.arch}, ${report.cpus}`);

  t.check(
    `the median walk stops within ${OVER_MS} ms of its ${BUDGET_MS} ms as is, and within ${SLOWED_OVER_MS} ms of it slowed ${SLOWDOWN} times`,
    Object.values(alone).every((s) => s.p50 <= BUDGET_MS + OVER_MS) && Object.values(slowed).every((s) => s.p50 <= BUDGET_MS + SLOWED_OVER_MS),
    Object.entries(alone)
      .map(([name, s]) => `${name} median/max ${ms(s.p50)}/${ms(s.max)}, slowed ${ms(slowed[name].p50)}/${ms(slowed[name].max)}`)
      .join('; '),
  );
  // Cut short by what most calls did: one call a loaded machine paused past the budget is not the page's cost.
  const mostlyCut = (s) => s.cut * 2 > s.n;
  t.check(
    "a long run's rows and items past their first 100 are counted, not walked, so the largest app costs about what the smaller does, and most walks of neither are cut short",
    alone.appHuge.nodes < 2 * alone.app.nodes && !mostlyCut(alone.appHuge) && !mostlyCut(alone.admin) && alone.admin.nodes < elements.admin,
    JSON.stringify({ app: [alone.app.nodes, alone.app.p50], appHuge: [alone.appHuge.nodes, alone.appHuge.p50, alone.appHuge.cut], admin: [alone.admin.nodes, elements.admin, alone.admin.cut] }),
  );
  t.check(
    'the canvases of the cases page are encoded after the walk, not in it',
    alone.cases.canvases >= 1 && typeof alone.cases.encodeMs === 'number',
    JSON.stringify({ canvases: alone.cases.canvases, encodeMs: alone.cases.encodeMs }),
  );
  t.check(
    'the recorder took a snapshot of each page while recording, each within the budget as the agent measured it',
    Object.values(recorded).every((r) => typeof r.ms === 'number' && r.ms <= BUDGET_MS + SLOWED_OVER_MS),
    JSON.stringify(recorded),
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
