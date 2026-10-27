// Nothing is attached, and nothing is recorded, once Stop has begun.
//
//   node test/e2e/scenarios/stop-no-reattach.mjs
//   E2E_ITERATIONS=5 node test/e2e/scenarios/stop-no-reattach.mjs   (race rounds, default 2)
//
// An all-tabs capture uploads through a proxy that holds the `finish` request
// for 3 s. Stop answers once the tabs are detached, and the upload it leaves,
// finish last, runs afterwards (the drain), so it stays under way for that
// long after Stop. While Stop or its drain is under way, a new tab is opened
// and a recorded tab navigates to another site. Afterwards the extension must
// hold no debugger session, and the capture must hold nothing requested after
// Stop began.
//
// Idle tabs are parked on chrome://version, which is never attached: a tab at
// about:blank is attached so that it is recorded once it navigates, and
// Chrome's first tab would otherwise be under the debugger in every round.
//
// Rounds, each a Start and a Stop in the same browser:
//   immediate      Stop clicked in the popup; as soon as the worker has begun
//                  Stop, a new tab is opened and the other tab navigated, so
//                  the activity lands before Stop detaches. "After Stop" is
//                  judged by each entry's startedDateTime against the moment
//                  the worker began Stop: a request started before it was in
//                  flight at Stop, which Stop keeps
//   mid-finish     Stop clicked; once the proxy holds `finish`, in the drain
//                  after Stop answered, the same tab activity
//   race-N         a new window is opened and Stop sent in one task of an
//                  extension page, so the new tab's onCreated, and its attach,
//                  reach the worker just ahead of Stop
//   race-solo-N    the same, with no other tab under the debugger at Stop
//   restart-Dms    the worker is stopped for real mid-capture, the offscreen
//                  document starts it again, and Stop is sent D ms after the
//                  new worker appears, while it resumes and takes over the
//                  debugger sessions Chrome kept
//
// The worker is instrumented from outside: chrome.debugger.attach and detach
// and chrome.alarms.clear are wrapped to log calls, and listeners log
// tabs.onCreated and requestWillBeSent. Stop's first act after setting
// `stopping` is chrome.alarms.clear('har-flush'), so the first such call after
// Start answered is "Stop began". (The drain clears the alarm too, when it
// has finished; each round waits for its drain before the next begins.)

import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const FINISH_DELAY_MS = 3000;
const RACE_ROUNDS = h.iterations(2);
const RESTART_DELAYS = [0, 5, 10, 15];
/** Long enough for a re-attach (500 ms after a detach) or an attach in flight at Stop to show. */
const AFTER_STOP_WINDOW_MS = 1500;

/** Wraps chrome.debugger.attach/detach and chrome.alarms.clear in the worker; logs to globalThis.__e2e. */
async function instrument(ext) {
  const result = await ext.evaluate(() => {
    if (globalThis.__e2e) return 'already';
    const rec = { attaches: [], detaches: [], clears: [], created: [], requests: [] };
    globalThis.__e2e = rec;
    const dbg = chrome.debugger;
    const attach = dbg.attach;
    dbg.attach = function (target, version, callback) {
      const row = { at: Date.now(), tabId: target?.tabId ?? null, doneAt: null, error: null };
      rec.attaches.push(row);
      return attach.call(dbg, target, version, function (...args) {
        row.doneAt = Date.now();
        row.error = chrome.runtime.lastError?.message ?? null;
        return callback?.apply(this, args);
      });
    };
    const detach = dbg.detach;
    dbg.detach = function (target, callback) {
      const row = { at: Date.now(), tabId: target?.tabId ?? null, doneAt: null, error: null };
      rec.detaches.push(row);
      return detach.call(dbg, target, function (...args) {
        row.doneAt = Date.now();
        row.error = chrome.runtime.lastError?.message ?? null;
        return callback?.apply(this, args);
      });
    };
    const alarms = chrome.alarms;
    const clear = alarms.clear;
    alarms.clear = function (name, ...rest) {
      rec.clears.push({ at: Date.now(), name });
      if (name === 'har-flush') console.log('__e2e:stop-began');
      return clear.call(alarms, name, ...rest);
    };
    chrome.tabs.onCreated.addListener((tab) => rec.created.push({ at: Date.now(), tabId: tab.id }));
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (method === 'Network.requestWillBeSent') rec.requests.push({ at: Date.now(), tabId: source.tabId, url: params.request?.url });
    });
    return dbg.attach !== attach && dbg.detach !== detach && alarms.clear !== clear ? 'installed' : 'not writable';
  });
  if (result !== 'installed') throw new Error(`worker instrumentation: ${result}`);
}
const resetLog = (ext) => ext.evaluate(() => Object.values(globalThis.__e2e).forEach((list) => (list.length = 0)));
const readLog = (ext) => ext.evaluate(() => JSON.parse(JSON.stringify(globalThis.__e2e)));

/** Resolves when the instrumented worker begins Stop (see instrument()). */
async function stopBegan(ext) {
  const began = h.deferred();
  (await ext.workerHandle()).on('console', (msg) => msg.text() === '__e2e:stop-began' && began.resolve(Date.now()));
  return h.withTimeout(began.promise, 15_000, { message: 'the worker did not begin Stop within 15 s' });
}

/**
 * A promise awaited later, with other awaits in between: its rejection is
 * seen when it is awaited, and does not end the process as an unhandled one
 * meanwhile.
 */
function settledLater(promise) {
  promise.catch(() => {});
  return promise;
}
const fetchPageUrls = (base, token) => [`${base}/fetch-page?token=${token}`, `${base}/api/items.json?token=${token}`, `${base}/api/echo`];

async function round(t, ctx, { mode, tag, solo = false }) {
  t.section(tag);
  const { browser, ext, proxy, site, ref, other, otherTabId } = ctx;
  await resetLog(ext);
  if (solo) await other.goto('chrome://version');
  const { state: started } = await ext.startCapture({ label: `no-reattach ${tag}`, project: PROJECT });
  const startedAt = Date.now();
  const captureId = started.captureId;

  // --- something recorded before Stop ---------------------------------------
  // solo: the requests come from a scratch tab that is closed again, so that
  // nothing is under the debugger when Stop runs.
  const pre = h.token(`pre-${tag}`);
  let before;
  if (solo) {
    const scratch = await h.openPage(browser, site.url('/blank'));
    await ext.waitForAttached([await ext.tabIdOf(scratch)]);
    await scratch.goto(site.url(`/fetch-page?token=${pre}`));
    await h.pageDone(scratch);
    await ext.waitForAllRecorded(fetchPageUrls(site.origin('blog'), pre), { server: ref });
    await scratch.close();
    await h.waitFor(async () => (await ext.attachedTabs()).length === 0, { what: 'nothing attached once the scratch tab is closed' });
    before = (await ext.status()).entries;
  } else {
    await ext.waitForAttached([otherTabId]);
    await other.goto(site.url(`/fetch-page?token=${pre}`));
    await h.pageDone(other);
    before = (await ext.waitForAllRecorded(fetchPageUrls(site.origin('blog'), pre), { server: ref })).entries;
  }

  const newToken = h.token(`newtab-${tag}`);
  const navToken = h.token(`nav-${tag}`);
  const newTabUrl = site.url(`/fetch-page?token=${newToken}`);
  // The site's address rather than its name: another site, so the tab also
  // changes renderer.
  const navUrl = `http://127.0.0.1:${site.hosts.blog.port}/fetch-page?token=${navToken}`;

  const began = settledLater(stopBegan(ext)); // awaited only in immediate mode
  const probes = [];
  let probing = true;
  const prober = (async () => {
    while (probing) {
      probes.push({
        at: Date.now(),
        tabs: await ext.attachedTabs().then(
          (x) => x.map((y) => y.tabId),
          (err) => String(err),
        ),
      });
      await h.sleep(100);
    }
  })();
  const finishRow = (event) => proxy.waitFor((r) => r.op === 'finish' && r.captureId === captureId, { event, what: 'the finish at the proxy' });

  // --- Stop, and tab activity while it runs ------------------------------------
  let stopReply = null;
  let stopAnsweredAt = null;
  const answered = (reply) => {
    stopAnsweredAt = Date.now();
    return reply;
  };
  let newPage;
  if (mode === 'race') {
    const messenger = await ext.messenger();
    stopReply = settledLater(
      messenger
        .evaluate((u) => {
          chrome.windows.create({ url: u, focused: false, width: 800, height: 600 });
          return chrome.runtime.sendMessage({ type: 'stop' });
        }, newTabUrl)
        .then(answered),
    );
    const target = await browser.waitForTarget((x) => x.url() === newTabUrl, { timeout: 10_000 });
    [newPage] = await Promise.all([target.page(), other.goto(navUrl)]);
  } else {
    stopReply = settledLater(ext.clickToggle().then(answered));
    if (mode === 'immediate') await began;
    if (mode === 'mid-finish') await finishRow('received');
    [newPage] = await Promise.all([h.openPage(browser, newTabUrl), other.goto(navUrl)]);
  }
  await Promise.all([h.pageDone(newPage), h.pageDone(other)]);

  // While the proxy holds finish, the drain is still running, with the tabs
  // detached.
  const finish = await finishRow('received');
  const heldProbe = finish.releasedAt == null ? { at: Date.now(), tabs: (await ext.attachedTabs()).map((x) => x.tabId) } : null;
  if (heldProbe) heldProbe.stillHeld = finish.releasedAt == null;

  await stopReply;
  const stopDoneAt = stopAnsweredAt;
  await finishRow('row');
  const state = await ext.waitForDrain(captureId);
  const rightAfter = (await ext.attachedTabs()).map((x) => x.tabId);
  await h.observationWindow(AFTER_STOP_WINDOW_MS);
  const settledAfter = (await ext.attachedTabs()).map((x) => x.tabId);
  probing = false;
  await prober;

  const newTabId = await ext.tabIdOf(newPage).catch(() => null);
  const rec = await readLog(ext);
  const stopAt = rec.clears.find((c) => c.name === 'har-flush' && c.at >= startedAt)?.at ?? null;
  const rel = (at) => (at == null || stopAt == null ? 'n/a' : `${at - stopAt}ms`);
  const created = rec.created.find((c) => c.tabId === newTabId);
  const attachesAfterStop = rec.attaches.filter((a) => stopAt != null && a.at >= stopAt);
  const attachesNewTab = rec.attaches.filter((a) => a.tabId === newTabId);
  const servedNew = site.requests.filter((r) => r.path.includes(newToken));
  const servedNav = site.requests.filter((r) => r.path.includes(navToken));
  t.log(
    `timeline from Stop began: new tab ${newTabId} created ${rel(created?.at)}, its first request served ${rel(servedNew[0]?.at)}, ` +
      `the navigation's ${rel(servedNav[0]?.at)}, finish received ${rel(finish.at)} released ${rel(finish.releasedAt)}, Stop answered ${rel(stopDoneAt)}; ` +
      `attach calls ${JSON.stringify(rec.attaches.map((a) => ({ tab: a.tabId, at: rel(a.at), error: a.error })))}`,
  );

  t.check(
    'Stop began, answered without waiting for the held finish, and the drain then sent it',
    stopAt != null &&
      stopDoneAt < finish.releasedAt &&
      finish.releasedAt - finish.at >= FINISH_DELAY_MS - 50 &&
      finish.status === 200,
    `Stop began ${stopAt != null ? 'yes' : 'NO alarms.clear seen'}; answered ${rel(stopDoneAt)}; ` +
      `finish received ${rel(finish.at)}, held ${finish.releasedAt - finish.at} ms, status ${finish.status}`,
  );
  const navDuringStop = servedNav.length > 0 && stopAt != null && servedNav[0].at >= stopAt && servedNav[0].at < finish.releasedAt;
  if (mode === 'race') {
    t.check(
      'the race is set up: the new tab reached the worker just before Stop, the other tab navigated during it',
      created && stopAt != null && created.at <= stopAt && navDuringStop && servedNew.length > 0,
      `created ${rel(created?.at)}; its attach ${JSON.stringify(attachesNewTab.map((a) => ({ at: rel(a.at), done: rel(a.doneAt) })))}; ` +
        `navigation served ${rel(servedNav[0]?.at)}`,
    );
  } else {
    t.check(
      'a new tab was opened and the other tab navigated while Stop or its drain was under way',
      created && stopAt != null && created.at >= stopAt && created.at < finish.releasedAt && navDuringStop && servedNew.length > 0,
      `created ${rel(created?.at)}, navigation served ${servedNav.map((r) => rel(r.at)).join(', ') || 'never'}, ` +
        `new tab served ${rel(servedNew[0]?.at)}, finish released ${rel(finish.releasedAt)}`,
    );
  }
  t.check(
    'no chrome.debugger.attach call after Stop began',
    attachesAfterStop.length === 0,
    attachesAfterStop.length ? JSON.stringify(attachesAfterStop) : `${rec.attaches.length} attach call(s), all before`,
  );
  if (mode !== 'race') {
    const seen = probes.filter((p) => Array.isArray(p.tabs) && p.tabs.includes(newTabId));
    t.check(
      'the new tab was never attached',
      attachesNewTab.length === 0 && seen.length === 0,
      `${attachesNewTab.length} attach calls for tab ${newTabId}; seen attached in ${seen.length} of ${probes.length} probes`,
    );
  }
  t.check(
    'nothing was attached while the proxy held finish, in the drain',
    heldProbe?.stillHeld && heldProbe.tabs.length === 0,
    heldProbe ? `probe at ${rel(heldProbe.at)}: ${JSON.stringify(heldProbe.tabs)}` : 'finish was no longer held when probed',
  );
  t.check(
    'no tab is attached after Stop',
    rightAfter.length === 0 && settledAfter.length === 0,
    `right after Stop ${JSON.stringify(rightAfter)}, ${AFTER_STOP_WINDOW_MS} ms later ${JSON.stringify(settledAfter)}`,
  );

  // The server's copy, read from the reference server itself.
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const entries = har.log.entries;
  const postStop = entries.filter(
    (e) => e.request.url.includes(newToken) || e.request.url.includes(navToken) || (newTabId != null && e._tabId === newTabId),
  );
  let expected = before;
  if (mode === 'immediate') {
    // startedDateTime is the request's wall time cut to the millisecond, and
    // Stop began at the worker's Date.now() in the task that set `stopping`;
    // events are ignored from then on. A request in that same millisecond can
    // be on either side, so only a later millisecond counts as after Stop.
    const after = (x) => stopAt == null || Date.parse(x.startedDateTime) > stopAt;
    const late = entries.filter(after);
    const inFlight = postStop.filter((e) => !after(e));
    expected = before + inFlight.length;
    t.check(
      'nothing that started after Stop began is recorded',
      stopAt != null && late.length === 0 && har.log.pages.filter(after).length === 0 && state.entries === expected && entries.length === expected,
      `${before} recorded before Stop, ${state.entries} after, ${entries.length} on the server; ` +
        `started after Stop: ${JSON.stringify(late.map((e) => h.short(e.request.url)))}; ` +
        `in flight at Stop, kept: ${JSON.stringify(inFlight.map((e) => h.short(e.request.url)))}`,
    );
  } else {
    t.check(
      'nothing is recorded after Stop began',
      state.entries === before && state.uploaded === before && entries.length === before && postStop.length === 0,
      `${before} recorded before Stop, ${state.entries} after (uploaded ${state.uploaded}), ${entries.length} on the server; ` +
        `${postStop.length} from after Stop`,
    );
  }
  const popup = await ext.waitForPopup((p) => p.title === 'Not recording', { what: 'the popup idle' });
  const queue = await ext.queueCounts();
  t.check(
    'the capture finished cleanly',
    !state.recording &&
      state.lastError == null &&
      state.pending === 0 &&
      queue.entries === 0 &&
      popup.error == null &&
      har.log._capture.status === 'finished' &&
      har.log._capture.entries === expected,
    `lastError ${state.lastError}, pending ${state.pending}, queue ${queue.entries}, popup error ${popup.error}, ` +
      `server ${har.log._capture.status} with ${har.log._capture.entries} (want ${expected})`,
  );
  // Every tab here is a page Chrome lets an extension debug, so an attach
  // error could only be one Stop caused, by failing an attach still under way.
  t.check(
    'no attach failure is reported after Stop',
    !state.attachErrors?.length && !popup.attach,
    JSON.stringify({ attachErrors: state.attachErrors, popup: popup.attach }),
  );

  await newPage.close().catch(() => {});
  await other.goto(site.url('/blank'));
}

/**
 * restart-Dms: while recording several tabs, the worker is stopped for real;
 * the offscreen document starts it again and the new worker resumes the
 * capture. Stop is sent D ms after the new worker appears. Once Stop has
 * demonstrably begun (finish reaches the proxy) or been answered, a new tab
 * is opened and the other tab navigated.
 */
async function restartRound(t, ctx, delayMs, extraTabs = 4) {
  t.section(`restart-${delayMs}ms`);
  const { browser, ext, site, ref, proxy, other } = ctx;
  const extras = [];
  for (let i = 0; i < extraTabs; i++) extras.push(await h.openPage(browser, site.url(`/blank?extra=${i}`), { width: 400, height: 300 }));
  const { state: started } = await ext.startCapture({ label: `no-reattach restart ${delayMs}`, project: PROJECT });
  const captureId = started.captureId;
  await h.waitFor(async () => (await ext.attachedTabs()).length === extraTabs + 1, { what: `${extraTabs + 1} tabs attached` });
  const pre = h.token('pre-restart');
  await other.goto(site.url(`/fetch-page?token=${pre}`));
  await h.pageDone(other);
  await ext.waitForAllRecorded(fetchPageUrls(site.origin('blog'), pre), { server: ref });
  await ext.waitForPersisted();
  const attachedBefore = (await ext.attachedTabs()).map((x) => x.tabId);

  // The popup's 1 Hz status poll would wake the worker itself; closed so the
  // restart is the offscreen document's doing, as when no popup is open.
  await ext.closePopup();
  const { target, handle } = await ext.currentWorker();
  ext.worker = null;
  const gone = ext.targetGone(target);
  const appeared = browser.waitForTarget((x) => ext.isWorker(x) && x !== target, { timeout: 15_000 });
  const closedAt = Date.now();
  await handle.close();
  await gone;
  await appeared;
  const appearedAt = Date.now();
  if (delayMs) await h.sleep(delayMs); // the variable under test: how far into the resume Stop lands

  const messenger = await ext.messenger();
  const stopSentAt = Date.now();
  const stopReply = settledLater(messenger.evaluate(() => chrome.runtime.sendMessage({ type: 'stop' })));
  const begun = await Promise.race([
    proxy.waitFor((r) => r.op === 'finish' && r.captureId === captureId, { event: 'received' }).then(() => 'finish reached the proxy'),
    stopReply.then((r) => `Stop answered with recording ${r?.recording}`),
  ]);
  const newToken = h.token('newtab-restart');
  const navToken = h.token('nav-restart');
  const [newPage] = await Promise.all([
    h.openPage(browser, site.url(`/fetch-page?token=${newToken}`)),
    other.goto(`http://127.0.0.1:${site.hosts.blog.port}/fetch-page?token=${navToken}`),
  ]);
  await Promise.all([h.pageDone(newPage), h.pageDone(other)]);
  const reply = await stopReply;
  const stopDoneAt = Date.now();
  const rightAfter = (await ext.attachedTabs()).map((x) => x.tabId);
  await h.observationWindow(AFTER_STOP_WINDOW_MS);
  const settledAfter = (await ext.attachedTabs()).map((x) => x.tabId);
  const state = (await ext.status()).recording ? await ext.status() : await ext.waitForDrain(captureId);
  // The drain clears the alarm once it has finished, a moment after the capture is.
  await h.waitFor(async () => !(await ext.flushAlarm()), { timeout: 5000, what: 'the flush alarm cleared' }).catch(() => {});
  const alarm = await ext.flushAlarm();
  const newTabId = await ext.tabIdOf(newPage).catch(() => null);
  t.log(
    `the worker came back ${appearedAt - closedAt} ms after it was stopped; ` +
      `Stop sent ${stopSentAt - appearedAt} ms after that (${begun}), answered after ${stopDoneAt - stopSentAt} ms`,
  );

  const dropped = state.recording;
  if (dropped) await ext.sendMessage({ type: 'stop' }); // so the next round starts clean
  t.check(
    'a Stop sent to a resuming worker is honoured',
    reply?.recording === false && !dropped,
    `reply recording ${reply?.recording}, still recording afterwards ${dropped}; Stop took ${stopDoneAt - stopSentAt} ms (finish held ${FINISH_DELAY_MS} ms)`,
  );
  t.check(
    'no tab is attached after Stop',
    !dropped && rightAfter.length === 0 && settledAfter.length === 0,
    `right after Stop ${JSON.stringify(rightAfter)}, ` +
      `${AFTER_STOP_WINDOW_MS} ms later ${JSON.stringify(settledAfter)} (attached before the restart ${JSON.stringify(attachedBefore)})`,
  );
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const post = har.log.entries.filter(
    (e) => e.request.url.includes(newToken) || e.request.url.includes(navToken) || (newTabId != null && e._tabId === newTabId),
  );
  t.check(
    'nothing is recorded after Stop began',
    post.length === 0,
    `${har.log.entries.length} entries on the server, ` +
      `${post.length} from after Stop${post.length ? `: ${JSON.stringify(post.map((e) => h.short(e.request.url)))}` : ''}`,
  );
  t.check(
    'Stop and its drain leave no flush alarm behind',
    dropped || !alarm,
    alarm ? `har-flush still set (every ${alarm.periodInMinutes} min)` : 'cleared',
  );

  await newPage.close().catch(() => {});
  for (const page of extras) await page.close().catch(() => {});
  await other.goto(site.url('/blank'));
  await instrument(ext); // the instrumentation went with the old worker
}

await h.scenario('stop-no-reattach', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const proxy = await h.startIngestProxy({ target: ref.url, hold: (row) => (row.op === 'finish' ? FINISH_DELAY_MS : 0) });
  const site = await h.startFixtureSite();
  t.log(`reference server ${ref.url} behind ${proxy.url} (finish held ${FINISH_DELAY_MS} ms), fixture site ${site.origin('blog')}`);

  const { browser, ext } = await h.launchChrome();
  await instrument(ext);
  await ext.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: PROJECT, scope: 'all-tabs' });
  for (const page of await browser.pages()) if (page.url() === 'about:blank') await page.goto('chrome://version').catch(() => {});
  const other = await h.openPage(browser, site.url('/blank'));
  const ctx = { browser, ext, proxy, site, ref, other, otherTabId: await ext.tabIdOf(other) };

  const rounds = [
    ['immediate', () => round(t, ctx, { mode: 'immediate', tag: 'immediate' })],
    ['mid-finish', () => round(t, ctx, { mode: 'mid-finish', tag: 'mid-finish' })],
    ...Array.from({ length: RACE_ROUNDS }, (_, i) => [`race-${i + 1}`, () => round(t, ctx, { mode: 'race', tag: `race-${i + 1}` })]),
    ...Array.from({ length: RACE_ROUNDS }, (_, i) => [
      `race-solo-${i + 1}`,
      () => round(t, ctx, { mode: 'race', tag: `race-solo-${i + 1}`, solo: true }),
    ]),
    ...RESTART_DELAYS.map((delay) => [`restart-${delay}ms`, () => restartRound(t, ctx, delay)]),
  ];
  for (const [name, run] of rounds) {
    try {
      await run();
    } catch (err) {
      t.check(`${name} ran to the end`, false, err?.stack || err);
      if ((await ext.status().catch(() => null))?.recording) await ext.stopCapture({ via: 'message' }).catch(() => {});
    }
  }
});
