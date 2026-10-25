// What the page agent's listeners cost on the page's main thread
// (design risk 3, docs/extension.md#what-the-agent-costs): with Actions on,
// a person's clicks, keys, scrolls and typing on two heavy fixture pages, a
// server-rendered admin table of 500 posts on blog.example.test and a
// client-rendered app of 2,000 cards with shadow DOM on app.example.test,
// and the time each listener of the agent took, as the agent measures it
// around its own work (performance.now()). The numbers are printed as notes
// and written to agent-cost.json in the run directory; the checks only
// guard against a cost far above what docs/extension.md gives.
//
//   node test/e2e/scenarios/agent-cost.mjs
//
//   AGENT_COST_ROUNDS=<n>   clicks per page (default 150); keys, scrolls and typing follow it

import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const ROUNDS = Number(process.env.AGENT_COST_ROUNDS) || 150;
/** The bounds the checks hold the 95th percentile and the largest call to, in milliseconds. */
const P95_MS = 8;
const MAX_MS = 100;

await h.scenario('agent-cost', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('cost');
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 30_000 });
  const pages = {
    admin: await h.openPage(browser, site.url(`/admin/posts?token=${token}&rows=500`)),
    app: await h.openPage(browser, site.url(`/app?token=${token}&rows=2000`, 'app')),
  };
  for (const p of Object.values(pages)) await ready(p);
  const nodes = {};
  for (const [name, p] of Object.entries(pages)) nodes[name] = await p.evaluate(() => document.getElementsByTagName('*').length);

  await ext.chooseRecording({ actions: true });
  await ext.choosePages('all');
  const started = await ext.startCapture({ label: 'agent cost', project: PROJECT });
  t.check('the capture records page activity on every site', started.state.policy?.pages === 'all', JSON.stringify(started.state.policy?.pages));
  const tabs = {};
  for (const [name, p] of Object.entries(pages)) tabs[name] = await ext.tabIdOf(p);
  await ext.waitForAttached(Object.values(tabs));
  const agentOf = (tabId, { reset = false } = {}) =>
    ext.evaluate(
      async (id, again) => {
        const [top] = await chrome.scripting.executeScript({
          target: { tabId: id },
          args: [again],
          func: (clear) => ({ state: globalThis.__netcapture?.state?.() ?? null, stats: globalThis.__netcapture?.stats?.({ reset: clear }) ?? null }),
        });
        return top.result;
      },
      tabId,
      reset,
    );
  /**
   * describe() alone, timed over many elements at once, in the agent's
   * world: performance.now() is too coarse for one call, not for a few
   * hundred. Resolves to microseconds per call.
   */
  const bench = (tabId, selector) =>
    ext.evaluate(
      async (id, sel) => {
        const [top] = await chrome.scripting.executeScript({
          target: { tabId: id },
          args: [sel],
          func: (s) => {
            const D = globalThis.netcaptureDescribe;
            const els = [...document.querySelectorAll(s)].slice(0, 600);
            for (const el of els.slice(0, 50)) D.describe(el);
            const started = performance.now();
            for (const el of els) D.describe(el, { maskUrl: globalThis.netcaptureMask.maskUrl });
            return { n: els.length, us: ((performance.now() - started) * 1000) / els.length };
          },
        });
        return top.result;
      },
      tabId,
      selector,
    );
  for (const [name, tabId] of Object.entries(tabs)) {
    await h.waitFor(async () => (await agentOf(tabId))?.state?.ready, { what: `the agent armed on the ${name} page`, timeout: 20_000 });
  }

  // Deterministic choices, so that two runs click the same things.
  let seed = 7;
  const pick = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const targets = {
    admin: (i) => [`tbody tr:nth-child(${i + 1}) button.edit`, `tbody tr:nth-child(${i + 1}) input[type=checkbox]`, `tbody tr:nth-child(${i + 1}) .badge`, `tbody tr:nth-child(${i + 1}) .author`][i % 4],
    app: (i) => [`.card:nth-child(${i + 1}) app-button`, `.card:nth-child(${i + 1}) h3`, `.card:nth-child(${i + 1}) p b`][i % 3],
  };
  const rows = { admin: 500, app: 2000 };
  const search = { admin: '#q', app: '#filter' };

  /** A person's clicks, keys, scrolls and typing on a page, `rounds` of each kind, more or less. */
  const walk = async (name, p, rounds) => {
    await p.bringToFront();
    for (let round = 0; round < rounds; round++) {
      const selector = targets[name](pick(rows[name]));
      await p.$eval(selector, (el) => el.scrollIntoView({ block: 'center' }));
      await p.click(selector);
    }
    // Keys: Tab through the page, and the arrows.
    for (let round = 0; round < rounds / 2; round++) await p.keyboard.press(round % 3 === 2 ? 'ArrowDown' : 'Tab');
    // Scrolls, of the page and of the app's list.
    await p.mouse.move(640, 400);
    for (let round = 0; round < rounds / 5; round++) {
      await p.mouse.wheel({ deltaY: round % 2 ? -700 : 900 });
      await h.sleep(120);
    }
    // Typing into a search field, a character at a time, now and then
    // leaving it, which commits what it holds.
    await p.$eval(search[name], (el) => el.scrollIntoView({ block: 'center' }));
    for (let round = 0; round < rounds / 3; round++) {
      if (round % 25 === 0) await p.click(search[name], { count: 3 });
      await p.keyboard.type(String.fromCharCode(97 + (round % 26)));
      if (round % 25 === 24) await p.keyboard.press('Tab');
    }
    await p.keyboard.press('Tab');
  };

  const measured = {};
  const benched = {};
  for (const [name, p] of Object.entries(pages)) {
    await walk(name, p, ROUNDS);
    measured[name] = (await agentOf(tabs[name], { reset: true })).stats;
    benched[name] = await bench(tabs[name], name === 'admin' ? 'tbody button.edit, tbody input[type=checkbox], tbody .badge, tbody .author' : '.card h3, .card p b, .card app-button');
  }
  // Again on a main thread slowed 4 times, as Chrome's DevTools emulate a
  // slower machine: an estimate for mid-range hardware, not a measurement of it.
  const slowed = {};
  for (const [name, p] of Object.entries(pages)) {
    await p.emulateCPUThrottling(4);
    await walk(name, p, Math.ceil(ROUNDS / 3));
    slowed[name] = (await agentOf(tabs[name], { reset: true })).stats;
    await p.emulateCPUThrottling(null);
  }
  const stopped = await ext.stopCapture();
  const events = (await ext.capturedEvents({ server: ref, project: PROJECT, captureId: stopped.state.captureId })).filter((e) => ['click', 'key', 'scroll', 'input'].includes(e.kind));

  const chrome = await browser.version();
  const report = { chrome, platform: process.platform, arch: process.arch, cpus: os.cpus()[0]?.model, rounds: ROUNDS, nodes, measured, describe: benched, slowed4x: slowed, events: events.length };
  await writeFile(join(t.dir, 'agent-cost.json'), JSON.stringify(report, null, 2));
  const ms = (v) => (typeof v === 'number' ? v.toFixed(3) : String(v));
  for (const [label, all] of [['', measured], [' at 4x slowdown', slowed]]) {
    for (const [name, stats] of Object.entries(all)) {
      for (const [listener, s] of Object.entries(stats ?? {})) {
        t.note(`${name} (${nodes[name]} elements)${label} ${listener}: ${s.n} calls, mean ${ms(s.mean)} ms, median ${ms(s.p50)} ms, p95 ${ms(s.p95)} ms, max ${ms(s.max)} ms`);
      }
    }
  }
  for (const [name, b] of Object.entries(benched)) t.note(`${name}: describe() ${b.us.toFixed(1)} µs a call, over ${b.n} elements`);
  t.note(`${chrome}, ${process.platform} ${process.arch}, ${report.cpus}`);

  const calls = (name, listener) => measured[name]?.[listener]?.n ?? 0;
  t.check(
    'every click, key, scroll and character typed went through the agent on both pages, and was recorded',
    Object.keys(pages).every((name) => calls(name, 'pointerdown') >= ROUNDS && calls(name, 'click') >= ROUNDS && calls(name, 'keydown') >= ROUNDS / 2 && calls(name, 'input') >= ROUNDS / 3) &&
      events.length >= 2 * ROUNDS &&
      events.some((e) => e.kind === 'input' && e.state === 'commit'),
    JSON.stringify({ calls: Object.fromEntries(Object.entries(measured).map(([k, v]) => [k, Object.fromEntries(Object.entries(v ?? {}).map(([l, s]) => [l, s.n]))])), events: events.length }),
  );
  const worst = Object.entries(measured).flatMap(([name, stats]) => Object.entries(stats ?? {}).map(([listener, s]) => ({ name, listener, ...s })));
  t.check(
    `no listener's 95th percentile is over ${P95_MS} ms, and no call over ${MAX_MS} ms`,
    worst.every((s) => s.p95 <= P95_MS && s.max <= MAX_MS),
    worst.map((s) => `${s.name} ${s.listener} p95 ${ms(s.p95)} max ${ms(s.max)}`).join('; '),
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
