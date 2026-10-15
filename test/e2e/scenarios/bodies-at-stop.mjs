// Response bodies at Stop.
//
//   node test/e2e/scenarios/bodies-at-stop.mjs
//   E2E_ITERATIONS=5 node test/e2e/scenarios/bodies-at-stop.mjs   (5 per trigger, default 2)
//
// A page fetches a 5 MB JSON and a slow (1.5 s) JSON at the same time. Stop
// is triggered the moment the large response is complete, while the slow one
// is still on the wire. The large entry must keep its body, the slow one must
// be recorded once and marked unfinished with no response made up for it,
// and Stop must return well inside its 5-second grace period.
//
// Triggers, each fired the moment the large response is complete:
//   popup    the page's fetch().text() resolved: Stop clicked in the popup
//   message  the same, Stop sent as a runtime message
//   lf       the worker received Network.loadingFinished for the large
//            response: Stop sent at once, so it lands while the recorder is
//            still reading the 5 MB body (the grace-period race)
//
// Every iteration gets a browser of its own. The worker is instrumented from
// outside, to time the race: chrome.debugger.sendCommand is wrapped for
// Network.getResponseBody and chrome.debugger.detach is wrapped, and extra
// listeners log the events and the stop message. No extension file changes.

import * as h from '../lib/index.mjs';
import { bigJson } from '../../site/server.mjs';

const PROJECT = 'acme-shop';
const RUNS = h.iterations(2);
const TRIGGERS = ['popup', 'message', 'lf'];
const BIG_BYTES = 5_000_000;
const SLOW_MS = 1500;
const MAX_BODY_BYTES = 10_000_000; // above the 5 MB body; the default (2 MB) would skip it
const STOP_BUDGET_MS = 5000;
const IN_FLIGHT = 'still in flight when the recording stopped';

const fmt = (ms) => (ms == null || Number.isNaN(ms) ? '-' : `${Math.round(ms)}ms`);

/**
 * Timestamps, in the worker, of what decides the race: loadingFinished for
 * the large request, the stop message arriving, each getResponseBody call and
 * its answer, and each detach. Date.now(), the same clock as this process.
 */
function instrument(ext) {
  return ext.evaluate(() => {
    if (globalThis.__bas) return 'already';
    const log = (globalThis.__bas = { events: [], bodies: [], stops: [], detaches: [] });
    const urls = new Map();
    const dbg = chrome.debugger;
    const send = dbg.sendCommand;
    dbg.sendCommand = function (target, method, params, callback) {
      if (method !== 'Network.getResponseBody' || typeof callback !== 'function') return send.apply(this, arguments);
      const row = { url: urls.get(params?.requestId) ?? null, t0: Date.now(), t1: null, ok: null, len: null, err: null };
      log.bodies.push(row);
      return send.call(this, target, method, params, (result) => {
        row.t1 = Date.now();
        row.err = chrome.runtime.lastError?.message ?? null;
        row.ok = !row.err && result != null;
        row.len = result?.body?.length ?? null;
        callback(result); // synchronously, so chrome.runtime.lastError is still set for it
      });
    };
    const detach = dbg.detach;
    dbg.detach = function (target) {
      log.detaches.push({ t: Date.now(), tabId: target?.tabId ?? null });
      return detach.apply(this, arguments);
    };
    dbg.onEvent.addListener((source, method, params) => {
      if (method === 'Network.requestWillBeSent') urls.set(params.requestId, params.request?.url);
      if (method !== 'Network.loadingFinished' && method !== 'Network.loadingFailed') return;
      const url = urls.get(params.requestId);
      if (!url?.includes('/json?') && !url?.includes('/slow?')) return;
      log.events.push({ t: Date.now(), method, url });
      if (method === 'Network.loadingFinished' && url.includes('/json?')) console.log('__bas:lf-big');
    });
    // Returns nothing and never calls sendResponse, so background.js answers.
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'stop') log.stops.push(Date.now());
    });
    return chrome.debugger.sendCommand !== send && chrome.debugger.detach !== detach ? 'installed' : 'not writable';
  });
}

async function iteration(t, { n, trigger, ref, site }) {
  t.section(`#${n} ${trigger}`);
  const token = h.token(`bas${n}-${trigger}`);
  const expectedBig = bigJson(BIG_BYTES, token);
  const expectedSlow = bigJson(200, `${token}-slow`);
  const bigPath = `/json?bytes=${BIG_BYTES}&token=${token}`;
  const slowPath = `/slow?ms=${SLOW_MS}&bytes=200&token=${token}-slow`;

  const chrome = await h.launchChrome();
  const { browser, ext } = chrome;
  try {
    await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, bodies: 'text', maxBodyBytes: MAX_BODY_BYTES });
    const page = await h.openPage(browser, site.url('/blank'));
    const tabId = await ext.tabIdOf(page);

    // The page signals 'big-done' and 'slow-done' as each body arrives.
    const fired = {};
    const pageBig = h.deferred();
    const pageSlow = h.deferred();
    const fire = h.deferred();
    await page.exposeFunction('e2eSignal', (name, detail) => {
      if (name === 'big-done') {
        fired.pageBigDone = Date.now();
        pageBig.resolve(detail);
        if (trigger !== 'lf') fire.resolve('the page has the large body');
      }
      if (name === 'slow-done') {
        fired.pageSlowDone = Date.now();
        pageSlow.resolve(detail);
      }
    });

    const started = await ext.startCapture({ label: `bodies at stop ${n}`, project: PROJECT });
    const captureId = started.state.captureId;
    t.check(
      'the capture pins bodies=text and a 10 MB body limit',
      started.state.settings?.bodies === 'text' && started.state.settings?.maxBodyBytes === MAX_BODY_BYTES,
      JSON.stringify({ bodies: started.state.settings?.bodies, maxBodyBytes: started.state.settings?.maxBodyBytes }),
    );
    await ext.waitForAttached([tabId]);
    const installed = await instrument(ext);
    if (installed !== 'installed') throw new Error(`worker instrumentation: ${installed}`);
    if (trigger === 'lf') {
      (await ext.workerHandle()).on('console', (msg) => {
        if (msg.text() !== '__bas:lf-big') return;
        fired.workerLf = Date.now();
        fire.resolve('the worker got loadingFinished');
      });
    }

    // --- the race ----------------------------------------------------------------
    const navigation = page.goto(site.url(`/bodies-page?token=${token}&bytes=${BIG_BYTES}&slowMs=${SLOW_MS}`)).then(
      () => null,
      (err) => err,
    );
    await h.withTimeout(fire.promise, 30_000, { message: 'the large response never finished' });
    const triggeredAt = Date.now();
    let stopped = null;
    let stopError = null;
    try {
      stopped = await ext.stopCapture({ via: trigger === 'popup' ? 'popup' : 'message', timeout: 30_000 });
    } catch (err) {
      stopError = err;
    }
    const stopMs = Date.now() - triggeredAt;
    const slowRow = site.requests.find((r) => r.path === slowPath);
    t.check('Stop answers without error', !stopError, stopError?.message ?? `via ${trigger === 'popup' ? 'the popup' : 'a message'}`);
    t.check(`Stop takes under ${STOP_BUDGET_MS} ms`, !stopError && stopMs < STOP_BUDGET_MS, fmt(stopMs));
    t.check(
      'the slow response was still on the wire when Stop was triggered',
      slowRow && slowRow.at < triggeredAt && (slowRow.finishedAt == null || slowRow.finishedAt > triggeredAt),
      `requested ${fmt(triggeredAt - slowRow?.at)} before the trigger, ` +
        `${slowRow?.finishedAt == null ? 'still unanswered when Stop returned' : `answered ${fmt(slowRow.finishedAt - triggeredAt)} after it`}`,
    );
    t.check('the page navigation did not fail', !(await navigation), (await navigation)?.message ?? 'ok');

    // --- what the worker saw ---------------------------------------------------------
    const w = await ext.evaluate(() => globalThis.__bas);
    const lfBig = w.events.find((e) => e.method === 'Network.loadingFinished' && e.url.includes(bigPath));
    const readBig = w.bodies.find((b) => b.url?.includes(bigPath));
    const stopMsgAt = w.stops[0];
    const detachedAt = w.detaches.find((d) => d.tabId === tabId)?.t;
    const order =
      !lfBig || lfBig.t > stopMsgAt
        ? 'Stop before loadingFinished'
        : !readBig
          ? 'Stop after loadingFinished, no body read'
          : readBig.t1 == null || readBig.t1 > stopMsgAt
            ? 'Stop during the body read'
            : 'Stop after the body read';
    t.log(
      `order: ${order}; body read ${fmt(readBig?.t1 - readBig?.t0)}; loadingFinished ${fmt(stopMsgAt - lfBig?.t)} before the stop message; ` +
        `detach ${fmt(detachedAt - readBig?.t1)} after the read`,
    );
    t.check(
      'the worker got loadingFinished for the large response before Stop',
      lfBig && stopMsgAt && lfBig.t <= stopMsgAt,
      lfBig ? `${fmt(stopMsgAt - lfBig.t)} before the stop message` : 'no loadingFinished seen',
    );
    t.check(
      'the recorder read the large body, successfully',
      readBig?.ok && readBig.len === expectedBig.length,
      readBig ? `${readBig.len} chars in ${fmt(readBig.t1 - readBig.t0)}${readBig.err ? `, error ${readBig.err}` : ''}` : 'no getResponseBody call',
    );
    t.check(
      'the debugger was detached only after the large body was read',
      readBig?.t1 != null && detachedAt != null && detachedAt >= readBig.t1,
      `${order}; detach ${fmt(detachedAt - readBig?.t1)} after the read`,
    );

    // --- the recorder after Stop -------------------------------------------------------
    const st = stopped?.state ?? (await ext.status());
    t.check(
      'after Stop: nothing waiting, no error, everything recorded uploaded',
      !st.recording && st.pending === 0 && st.lastError == null && st.uploaded === st.entries,
      JSON.stringify({ entries: st.entries, uploaded: st.uploaded, pending: st.pending, lastError: st.lastError }),
    );
    // Stop answers before its upload is done, and the popup repaints once a
    // second, so it may first show the requests still waiting.
    const popup = await ext.waitForPopup((p) => !p.recording && p.pending === 0, { what: 'the popup idle, nothing waiting' }).catch(
      () => ext.readPopup(),
    );
    t.check(
      'the popup after Stop: not recording, no error, nothing waiting',
      popup.error == null && popup.pending === 0 && popup.toggle === 'Start recording',
      JSON.stringify({ title: popup.title, error: popup.error, pending: popup.pending }),
    );
    const queue = await ext.queueCounts();
    t.check(
      'the queue is empty and no tab is attached',
      queue.entries === 0 && queue.pages === 0 && (await ext.attachedTabs()).length === 0,
      JSON.stringify(queue),
    );

    // The page still gets its slow response after the debugger let go, and
    // nothing of it reaches the stopped capture.
    const slowLength = await h.withTimeout(pageSlow.promise, 10_000, { fallback: null });
    t.check(
      'the page gets the slow response after Stop (the detach did not cancel it)',
      slowLength === expectedSlow.length,
      slowLength == null ? 'never arrived' : `${slowLength} chars`,
    );
    const bigLength = await h.withTimeout(pageBig.promise, 10_000, { fallback: null });
    t.check('the page gets the whole large body', bigLength === expectedBig.length, `${bigLength} chars`);
    // The late response's events would reach a session left behind within this.
    await h.observationWindow(300);
    const later = await ext.status();
    t.check(
      'nothing is recorded after Stop',
      later.entries === st.entries && later.uploaded === st.uploaded && !later.recording && (await ext.queueCounts()).entries === 0,
      `entries ${st.entries} -> ${later.entries}, uploaded ${st.uploaded} -> ${later.uploaded}`,
    );
    t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');

    // --- the server's copy ------------------------------------------------------------
    const har = await h.cliGetHar(captureId, { url: ref.url });
    const entries = har.log.entries;
    const of = (path) => entries.filter((e) => e.request.url.endsWith(path));
    t.check(
      'the capture is finished, with the document, the large and the slow request once each',
      har.log._capture?.status === 'finished' &&
        entries.length === st.uploaded &&
        of(bigPath).length === 1 &&
        of(slowPath).length === 1 &&
        entries.every((e) => e._tabId === tabId),
      `${har.log._capture?.status}, ${entries.length} entries: ${entries.map((e) => h.short(e.request.url)).join(', ')}`,
    );
    const big = of(bigPath)[0];
    const content = big?.response?.content ?? {};
    t.check(
      'the large entry keeps its body, exactly',
      big && content.text === expectedBig,
      big ? `${content.text?.length ?? 'no'} chars of ${expectedBig.length}` : 'missing',
    );
    t.check(
      'the large entry has no _bodyUnavailable, _bodySkipped or _error, and is a 200 JSON fetch',
      big &&
        !content._bodyUnavailable &&
        !content._bodySkipped &&
        !big._error &&
        big.response.status === 200 &&
        /json/.test(content.mimeType) &&
        big._resourceType === 'Fetch',
      big
        ? JSON.stringify({ status: big.response.status, mimeType: content.mimeType, size: content.size, type: big._resourceType, _error: big._error })
        : 'missing',
    );
    const slow = of(slowPath)[0];
    const slowContent = slow?.response?.content ?? {};
    const finishedOk = slow && !slow._error && slow.response.status === 200 && slowContent.text === expectedSlow;
    const unfinishedOk =
      slow &&
      slow._error === IN_FLIGHT &&
      slow.response.status === 0 &&
      slowContent.text == null &&
      !slowContent._bodyUnavailable &&
      !slowContent._bodySkipped &&
      slow.time >= 0;
    t.check(
      'the slow entry is marked in flight at Stop, with no response or body made up',
      finishedOk || unfinishedOk,
      slow
        ? `status ${slow.response.status}, _error ${JSON.stringify(slow._error)}, ` +
            `text ${slowContent.text == null ? 'none' : slowContent.text.length}, time ${slow.time}`
        : 'missing',
    );
    const slowStart = Date.parse(slow?.startedDateTime ?? '');
    t.check(
      'the slow entry is a GET fetch that started after Start and before the trigger',
      slow &&
        slow.request.method === 'GET' &&
        slow._resourceType === 'Fetch' &&
        slowStart >= started.state.startedAt - 1000 &&
        slowStart <= triggeredAt + 1,
      slow ? `${slow.request.method} ${slow._resourceType} started ${slow.startedDateTime}` : 'missing',
    );
    return { stopMs, order };
  } finally {
    await chrome.close();
  }
}

await h.scenario('bodies-at-stop', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  t.log(`${RUNS} iteration(s) of each trigger: ${TRIGGERS.join(', ')}`);
  const results = [];
  let n = 0;
  for (let i = 0; i < RUNS; i++) {
    for (const trigger of TRIGGERS) {
      n += 1;
      try {
        results.push({ trigger, ...(await iteration(t, { n, trigger, ref, site })) });
      } catch (err) {
        t.check('the iteration ran to the end', false, err?.stack || err);
      }
    }
  }
  const orders = {};
  for (const r of results) orders[`${r.trigger}: ${r.order}`] = (orders[`${r.trigger}: ${r.order}`] ?? 0) + 1;
  t.note(`race orderings: ${JSON.stringify(orders)}`);
  t.note(`Stop took ${fmt(Math.min(...results.map((r) => r.stopMs)))} to ${fmt(Math.max(...results.map((r) => r.stopMs)))}`);
});
