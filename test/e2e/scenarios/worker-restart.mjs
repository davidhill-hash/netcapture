// The service worker is restarted in the middle of a capture.
//
//   node test/e2e/scenarios/worker-restart.mjs
//
// Runs twice, each in a browser of its own:
//
//   all-tabs    two tabs, both recorded
//   active-tab  the same, but only the tab active at Start is recorded; a
//               third tab opened after the restart must not be recorded
//               either
//
// Each run starts with "Redact cookies and auth headers" on, records pages
// that set a cookie and send Authorization and X-Api-Key headers in both
// tabs, pushes one chunk, records more that stays queued, then turns
// redaction off in chrome.storage (and, in active-tab, sets Tabs to every
// tab), stops the worker as Chrome's idle eviction does, records more in
// both tabs, pushes, records again and stops. The capture must carry on under
// the same id with the settings it started with, chunk numbers must continue
// without one being sent twice, and nothing may be lost or duplicated.
//
// The extension uploads through a pass-through proxy that logs every ingest
// request, so a chunk sent twice is seen even though the server would just
// replace it.
//
// In all-tabs, the worker also has a second puppeteer session on it when it
// is stopped, auto-attached through the messenger page, which the harness's
// restartWorker() must detach as well.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { headerSecrets } from '../../site/server.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';
const SENSITIVE = ['cookie', 'set-cookie', 'authorization', 'proxy-authorization', 'x-api-key', 'x-auth-token', 'x-csrf-token'];
const PRIVATE_CALLS = 2; // /api/private calls per page load while it loads, besides the late one

/**
 * The requests one load of /headers-page makes, document first. The page
 * calls /set-cookie and /api/private while it loads, and both again after its
 * load event with the body held back 300 ms, so that Network.loadingFinished
 * comes after the ExtraInfo events that carry Cookie and Set-Cookie.
 */
function pageUrls(site, run, tab, phase) {
  const q = `tab=${tab}&phase=${phase}&run=${run}`;
  return {
    doc: site.url(`/headers-page?${q}&n=${PRIVATE_CALLS}`),
    setCookie: site.url(`/set-cookie?${q}`),
    privates: Array.from({ length: PRIVATE_CALLS }, (_, i) => site.url(`/api/private?${q}&i=${i}`)),
    lateSetCookie: site.url(`/set-cookie?${q}&late=1`),
    latePrivate: site.url(`/api/private?${q}&i=late`),
  };
}
const allOf = (u) => [u.doc, u.setCookie, ...u.privates, u.lateSetCookie, u.latePrivate];
const fetchesOf = (u) => [u.setCookie, ...u.privates, u.lateSetCookie, u.latePrivate];
const tagOf = (id) => String(id ?? '').match(/^page_([^_]+)_(\d+)$/)?.[1] ?? null;

async function runMode(t, mode, { ref, site, proxy }) {
  t.section(mode);
  const activeOnly = mode === 'active-tab';
  const run = h.token(mode);
  const secrets = new Set();
  const short = (u) => u.replace(site.origin('blog'), '');

  const chrome = await h.launchChrome();
  const { browser, ext } = chrome;
  try {
    await ext.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: PROJECT, redactSecrets: true, scope: mode });

    // B first, A last: in headless the most recently created window is the
    // current one, so A is the active tab Start sees.
    const pageB = await h.openPage(browser, site.url('/blank?tab=B'));
    const pageA = await h.openPage(browser, site.url('/blank?tab=A'));
    const tabA = await ext.tabIdOf(pageA);
    const tabB = await ext.tabIdOf(pageB);
    let tabC = null;
    const recordedTabs = activeOnly ? ['A'] : ['A', 'B'];
    const tabIds = activeOnly ? [tabA] : [tabA, tabB];
    t.check('A is the active tab before Start', (await ext.activeTab())?.id === tabA, `active ${(await ext.activeTab())?.id}, A ${tabA}, B ${tabB}`);

    /**
     * Whether the right tabs are attached: every recorded tab, and in
     * active-tab nothing else. In all-tabs other tabs, such as Chrome's first
     * about:blank tab, are attached too and only reported.
     */
    const judgeAttached = async () => {
      const ids = (await ext.attachedTabs()).map((x) => x.tabId);
      const missing = tabIds.filter((id) => !ids.includes(id));
      const others = ids.filter((id) => !tabIds.includes(id));
      const names = new Map([
        [tabA, 'A'],
        [tabB, 'B'],
        [tabC, 'C'],
      ]);
      const pass = missing.length === 0 && (!activeOnly || others.length === 0);
      const detail =
        `attached ${JSON.stringify(ids)}; A ${tabA}, B ${tabB}${tabC != null ? `, C ${tabC}` : ''}` +
        (missing.length ? `; NOT attached: ${missing.map((id) => `${names.get(id)} ${id}`).join(', ')}` : '') +
        (others.length
          ? `; also attached: ${others.map((id) => `${names.get(id) ?? 'tab'} ${id}`).join(', ')}${activeOnly ? '' : ' (not judged)'}`
          : '');
      return { pass, detail };
    };

    // --- Start -----------------------------------------------------------------
    const started = await ext.startCapture({ label: `restart ${mode}`, project: PROJECT });
    const captureId = started.state.captureId;
    t.check(
      'Start pins redaction on and the Tabs setting',
      started.state.settings?.redactSecrets === true && started.state.settings?.scope === mode,
      JSON.stringify({ redactSecrets: started.state.settings?.redactSecrets, scope: started.state.settings?.scope }),
    );
    t.check('Start took A as the active tab', started.state.activeTabId === tabA, `activeTabId ${started.state.activeTabId}, A ${tabA}`);
    // Start answers once its attach is through, so what is attached now is
    // what Start attached.
    await ext.waitForAttached(tabIds);
    const before = await judgeAttached();
    t.check(`attached before the restart: ${activeOnly ? 'A only' : 'A and B'}`, before.pass, before.detail);
    const popupStart = await ext.waitForPopup((p) => p.recording, { what: 'the popup recording' });
    t.check(
      'the popup shows no attach error and no error after Start',
      !popupStart.attach && !popupStart.error,
      JSON.stringify({ attach: popupStart.attach, error: popupStart.error }),
    );

    const pages = { A: pageA, B: pageB };
    const loads = []; // { tab, phase, urls, when: 'before' | 'after' }
    const recorded = async (urls, what) =>
      h.waitFor(
        async () => {
          const have = [
            ...(await ext.queuedEntries()).map((e) => e.url),
            ...(await h.serverIndex({ url: ref.url, captureId, project: PROJECT })).map((r) => r.url),
          ];
          return urls.every((u) => have.includes(u)) ? have : null;
        },
        { timeout: 20_000, what },
      );
    const phase = async (name, when, tabs) => {
      await Promise.all(
        tabs.map(async (tab) => {
          const urls = pageUrls(site, run, tab, name);
          for (const value of Object.values(headerSecrets({ tab, phase: name, run }))) secrets.add(value);
          await pages[tab].goto(urls.doc);
          await h.pageDone(pages[tab]);
          loads.push({ tab, phase: name, urls, when });
        }),
      );
      const wanted = loads.filter((l) => l.phase === name && recordedTabs.includes(l.tab)).flatMap((l) => allOf(l.urls));
      await recorded(wanted, `${name} recorded (${wanted.length} requests)`);
      t.log(`${name}: loaded in ${tabs.join(', ')}; ${wanted.length} requests recorded`);
    };

    // --- before the restart: one chunk pushed, more left queued -----------------
    await phase('p1', 'before', ['A', 'B']);
    const pushed1 = await ext.pushNow();
    t.check(
      'Push now before the restart uploads everything',
      pushed1.pending === 0 && pushed1.uploaded === pushed1.entries,
      `uploaded ${pushed1.uploaded} of ${pushed1.entries}, pending ${pushed1.pending}, seq ${pushed1.seq}`,
    );
    // The 30-second flush alarm must not upload what the next phase leaves queued.
    await ext.alarmClearOf(15_000);
    await phase('p1b', 'before', ['A', 'B']);
    const { live: preState } = await ext.waitForPersisted();
    t.check(
      'entries are still queued at the restart',
      preState.pending > 0,
      `entries ${preState.entries}, uploaded ${preState.uploaded}, pending ${preState.pending}, seq ${preState.seq}`,
    );

    // --- settings changed in storage, then the worker restarted -------------------
    const flip = activeOnly ? { redactSecrets: false, scope: 'all-tabs' } : { redactSecrets: false };
    const stored = await ext.setSettings(flip);
    t.check(
      `storage now says ${JSON.stringify(flip)}`,
      Object.entries(flip).every(([k, v]) => stored[k] === v),
      JSON.stringify(stored),
    );

    await ext.closePopup(); // its 1 Hz status poll would wake the worker itself
    // A second puppeteer session on the worker, auto-attached through an
    // extension page, as puppeteer keeps one that arrives while it attaches
    // to the worker itself (see restartWorker(), which must detach it too:
    // with it attached, Chrome keeps the old worker's target for the new one).
    let second = null;
    let secondOn = null;
    if (!activeOnly) {
      second = await (await ext.messenger()).createCDPSession();
      const worker = h.deferred();
      second.on('Target.attachedToTarget', (e) => e.targetInfo.type === 'service_worker' && worker.resolve(e.targetInfo.url));
      await second.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      secondOn = await h.withTimeout(worker.promise, 5000, { fallback: null });
    }
    const alarmBefore = (await ext.flushAlarm())?.scheduledTime;
    const restartedAt = Date.now();
    const restart = await ext.restartWorker();
    t.check(
      'the worker restarted with fresh globals',
      restart.to > restart.from,
      `worker ${restart.from} -> ${restart.to} in ${restart.ms} ms, woken by ${restart.wokenBy}`,
    );
    if (second) {
      t.check(
        'and so it does with a second puppeteer session on it',
        secondOn === ext.url('background.js') && restart.to > restart.from,
        `auto-attached through the messenger page: ${secondOn ?? 'nothing'}`,
      );
      await second.detach().catch(() => {});
    }

    // A resume sets the flush alarm again once its tabs are attached, so a new
    // alarm time says start({ resume }) got that far.
    await h.waitFor(async () => (await ext.flushAlarm())?.scheduledTime !== alarmBefore, {
      timeout: 15_000,
      what: 'the capture resumed (flush alarm set again)',
    });
    const resumed = await ext.waitForState((s) => s.recording && s.captureId === captureId, { what: 'the resumed capture' });
    t.check('the capture resumed under the same id', resumed.captureId === captureId, `recording ${resumed.recording}, id ${resumed.captureId}`);
    t.check(
      'the resumed capture keeps the settings it started with',
      resumed.settings?.redactSecrets === true && resumed.settings?.scope === mode,
      `pinned ${JSON.stringify({ redactSecrets: resumed.settings?.redactSecrets, scope: resumed.settings?.scope })}; ` +
        `storage ${JSON.stringify(await ext.getSettings(Object.keys(flip)))}`,
    );
    t.check('the request counter survives the restart', resumed.entries === preState.entries, `before ${preState.entries}, after ${resumed.entries}`);
    if (activeOnly) t.check('the resumed capture keeps A as its tab', resumed.activeTabId === tabA, `activeTabId ${resumed.activeTabId}, A ${tabA}`);

    await ext.waitForAttached(tabIds);
    const after = await judgeAttached();
    t.check(`attached after the restart: ${activeOnly ? 'A only' : 'A and B'}`, after.pass, after.detail);
    const popupResumed = await ext.waitForPopup((p) => p.recording, { what: 'the popup recording after the restart' });
    t.check(
      'the popup shows no attach error and no error after the restart',
      !popupResumed.attach && !popupResumed.error,
      JSON.stringify({ attach: popupResumed.attach, error: popupResumed.error }),
    );

    // --- after the restart ---------------------------------------------------------
    const laterTabs = ['A', 'B'];
    if (activeOnly) {
      // Opened after the restart: with the Tabs setting wrongly read from
      // storage (now every tab), tabs.onCreated would attach it.
      pages.C = await h.openPage(browser, site.url('/blank?tab=C'));
      tabC = await ext.tabIdOf(pages.C);
      laterTabs.push('C');
    }
    await phase('p2', 'after', laterTabs);
    const pushed2 = await ext.pushNow();
    t.check(
      'Push now after the restart uploads everything',
      pushed2.pending === 0 && pushed2.uploaded === pushed2.entries,
      `uploaded ${pushed2.uploaded} of ${pushed2.entries}, pending ${pushed2.pending}, seq ${pushed2.seq}`,
    );
    await phase('p3', 'after', laterTabs);
    const late = await judgeAttached();
    t.check(`still attached before Stop: ${activeOnly ? 'A only, not B, not the new tab C' : 'A and B'}`, late.pass, late.detail);

    // --- Stop ----------------------------------------------------------------------
    const stopped = await ext.stopCapture();
    const st = stopped.state;
    const queue = await ext.queueCounts();
    t.check(
      'Stop uploads everything',
      st.pending === 0 && st.lastError == null && queue.entries === 0,
      `pending ${st.pending}, lastError ${st.lastError}, queue ${JSON.stringify(queue)}`,
    );
    t.check('the request count equals the uploaded count at Stop', st.entries === st.uploaded, `entries ${st.entries}, uploaded ${st.uploaded}`);
    t.check(
      'the popup after Stop: Not recording, no attach error, no error',
      stopped.popup.title === 'Not recording' && !stopped.popup.attach && !stopped.popup.error,
      JSON.stringify({ title: stopped.popup.title, attach: stopped.popup.attach, error: stopped.popup.error, attachErrors: st.attachErrors }),
    );
    t.check('no tab is attached by the extension after Stop', (await ext.attachedTabs()).length === 0, JSON.stringify(await ext.attachedTabs()));

    // --- the server's copy: data directory and ingest log ------------------------------
    const captureDir = join(ref.dataDir, 'captures', PROJECT, captureId);
    const meta = JSON.parse(await readFile(join(captureDir, 'meta.json'), 'utf8'));
    const chunkNames = (await readdir(join(captureDir, 'chunks'))).filter((n) => n.endsWith('.json')).sort();
    const seqs = chunkNames.map((n) => Number(n.slice(0, 6)));
    const perChunk = [];
    for (const name of chunkNames) perChunk.push(JSON.parse(await readFile(join(captureDir, 'chunks', name), 'utf8')).length);
    const serverEntries = perChunk.reduce((a, b) => a + b, 0);
    t.check(
      'the server holds chunks 1..N with no gap, N being what finish reported',
      seqs.every((s, i) => s === i + 1) && seqs.length === meta.chunks && seqs.length === st.seq,
      `chunks ${JSON.stringify(seqs)} (entries ${JSON.stringify(perChunk)}), meta.chunks ${meta.chunks}, extension seq ${st.seq}`,
    );
    const posts = proxy.rows.filter((r) => r.captureId === captureId);
    const chunkPosts = posts.filter((r) => r.op === 'chunk');
    const posted = chunkPosts.map((r) => r.seq);
    const twice = posted.filter((s, i) => posted.indexOf(s) !== i);
    t.check(
      'every chunk was sent once, in order, and accepted',
      twice.length === 0 && JSON.stringify(posted) === JSON.stringify(seqs) && chunkPosts.every((r) => r.status === 200),
      `posted ${JSON.stringify(chunkPosts.map((r) => `${r.seq}:${r.entries}e/${r.pages}p/${r.status}`))}; ops ${JSON.stringify(posts.map((r) => r.op))}`,
    );
    const beforeRestart = chunkPosts.filter((r) => r.at < restartedAt).map((r) => r.seq);
    const afterRestart = chunkPosts.filter((r) => r.at >= restartedAt).map((r) => r.seq);
    t.check(
      'chunk numbers continue across the restart',
      beforeRestart.length > 0 && afterRestart.length > 0 && afterRestart[0] === beforeRestart.at(-1) + 1,
      `before ${JSON.stringify(beforeRestart)}, after ${JSON.stringify(afterRestart)}`,
    );
    t.check(
      'the server holds as many entries as the extension uploaded, and the capture is finished',
      serverEntries === st.uploaded && meta.entries === st.uploaded && meta.status === 'finished',
      `chunk files hold ${serverEntries}, meta.entries ${meta.entries} (${meta.status}), uploaded ${st.uploaded}`,
    );
    t.check(
      'the server records the capture as redacted',
      meta.redacted === true,
      `meta.redacted ${meta.redacted}, start ops ${posts.filter((r) => r.op === 'start').length}`,
    );

    // --- the server's copy: the HAR, through the CLI ------------------------------------
    const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
    const entries = har.log.entries;
    const byUrl = new Map();
    for (const e of entries) byUrl.set(e.request.url, [...(byUrl.get(e.request.url) || []), e]);
    const expected = loads.filter((l) => recordedTabs.includes(l.tab));
    const expectedUrls = expected.flatMap((l) => allOf(l.urls));
    const missing = expectedUrls.filter((u) => !byUrl.has(u));
    const duplicated = expectedUrls.filter((u) => (byUrl.get(u) || []).length > 1);
    const served = new Set(site.requests.map((r) => site.url(r.path, r.host)));
    const notServed = expectedUrls.filter((u) => !served.has(u));
    t.check(
      'every request of the recorded tabs is in the HAR exactly once',
      entries.length === st.uploaded && missing.length === 0 && duplicated.length === 0 && notServed.length === 0,
      `${entries.length} entries, ${expectedUrls.length} expected; missing ${JSON.stringify(missing.map(short))}; ` +
        `duplicated ${JSON.stringify(duplicated.map(short))}`,
    );
    const extra = entries.filter((e) => !expectedUrls.includes(e.request.url)).map((e) => `${short(e.request.url)} (tab ${e._tabId})`);
    t.check('nothing else is in the HAR', extra.length === 0, extra.length ? JSON.stringify(extra) : 'nothing else');
    if (activeOnly) {
      const foreign = entries.filter((e) => /[?&]tab=[BC](&|$)/.test(e.request.url) || e._tabId !== tabA);
      t.check(
        'only tab A was recorded, before and after the restart',
        foreign.length === 0,
        foreign.length
          ? JSON.stringify(foreign.map((e) => `${short(e.request.url)} tab ${e._tabId}`))
          : `all ${entries.length} entries from tab ${tabA}`,
      );
    }

    // Redaction.
    const leaks = [];
    for (const e of entries) {
      for (const [side, list] of [
        ['request', e.request.headers],
        ['response', e.response.headers],
      ]) {
        for (const header of list || []) {
          if (SENSITIVE.includes(header.name.toLowerCase()) && header.value !== '[redacted]')
            leaks.push(`${short(e.request.url)} ${side} ${header.name}: ${header.value}`);
        }
      }
      if ((e.request.cookies || []).length || (e.response.cookies || []).length) leaks.push(`${short(e.request.url)} parsed cookies`);
    }
    const harText = JSON.stringify(har);
    const literal = [...secrets].filter((s) => harText.includes(s));
    t.check(
      'no sensitive header value and no secret anywhere in the HAR',
      leaks.length === 0 && literal.length === 0,
      leaks.length || literal.length ? JSON.stringify({ leaks: leaks.slice(0, 10), literal }) : `${secrets.size} secrets handed out, none found`,
    );
    const headersNamed = (list, name) => (list || []).filter((x) => x.name.toLowerCase() === name);
    const needRedacted = (problems, e, side, name, url) => {
      const found = headersNamed(e?.[side].headers, name);
      if (!found.length || found.some((x) => x.value !== '[redacted]')) problems.push(`${short(url)} ${side} ${name} ${JSON.stringify(found)}`);
      return found.length;
    };
    for (const when of ['before', 'after']) {
      const problems = [];
      const counts = { authorization: 0, 'x-api-key': 0, cookie: 0, 'set-cookie': 0 };
      for (const l of expected.filter((x) => x.when === when)) {
        // Authorization and X-Api-Key are set by the page, so every API call carries them.
        for (const u of [...l.urls.privates, l.urls.latePrivate]) {
          counts.authorization += needRedacted(problems, byUrl.get(u)?.[0], 'request', 'authorization', u);
          counts['x-api-key'] += needRedacted(problems, byUrl.get(u)?.[0], 'request', 'x-api-key', u);
        }
        // Cookie and Set-Cookie come only from the ExtraInfo events, which
        // the late calls receive before loadingFinished.
        counts.cookie += needRedacted(problems, byUrl.get(l.urls.latePrivate)?.[0], 'request', 'cookie', l.urls.latePrivate);
        counts['set-cookie'] += needRedacted(problems, byUrl.get(l.urls.lateSetCookie)?.[0], 'response', 'set-cookie', l.urls.lateSetCookie);
      }
      t.check(
        `${when} the restart: Authorization, X-Api-Key, Cookie and Set-Cookie are recorded as [redacted]`,
        problems.length === 0 && Object.values(counts).every((n) => n > 0),
        problems.length ? JSON.stringify(problems.slice(0, 8)) : `[redacted] headers seen: ${JSON.stringify(counts)}`,
      );
    }
    // Every request carries the headers it was sent with on the wire (Host
    // among them), which only the ExtraInfo events carry.
    const noWire = entries.filter((e) => !headersNamed(e.request.headers, 'host').length);
    t.check(
      'every entry carries its wire headers',
      noWire.length === 0,
      noWire.length ? `${noWire.length} of ${entries.length} without Host, e.g. ${short(noWire[0].request.url)}` : `all ${entries.length} entries`,
    );

    // Pages: each load's requests point at its page, and the pages recorded
    // after the restart carry the new worker's tag.
    const pagesById = new Map(har.log.pages.map((p) => [p.id, p]));
    const tagsBefore = new Set();
    const tagsAfter = new Set();
    const pageProblems = [];
    for (const l of expected) {
      // Found by its document's entry: a page is titled with its document's title.
      const page = pagesById.get(byUrl.get(l.urls.doc)?.[0]?.pageref);
      if (!page) {
        pageProblems.push(`no page for ${l.tab}/${l.phase}`);
        continue;
      }
      (l.when === 'before' ? tagsBefore : tagsAfter).add(tagOf(page.id));
      for (const u of fetchesOf(l.urls)) {
        const pageref = byUrl.get(u)?.[0]?.pageref;
        if (pageref !== page.id) pageProblems.push(`${short(u)} pageref ${pageref}, expected ${page.id}`);
        else if (!pagesById.has(pageref)) pageProblems.push(`${pageref} not in log.pages`);
      }
    }
    t.check(
      'pages before and after the restart carry different tags, and every request points at its page',
      pageProblems.length === 0 && tagsBefore.size === 1 && tagsAfter.size === 1 && [...tagsBefore][0] !== [...tagsAfter][0],
      `${har.log.pages.length} pages; ` +
        `tags before ${JSON.stringify([...tagsBefore])}, ` +
        `after ${JSON.stringify([...tagsAfter])}${pageProblems.length ? `; ${JSON.stringify(pageProblems.slice(0, 8))}` : ''}`,
    );
    t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
  } finally {
    await chrome.close();
  }
}

await h.scenario('worker-restart', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const proxy = await h.startIngestProxy({ target: ref.url });
  t.log(`reference server ${ref.url} behind the ingest proxy ${proxy.url}; fixture site ${site.origin('blog')}`);
  for (const mode of ['all-tabs', 'active-tab']) {
    try {
      await runMode(t, mode, { ref, site, proxy });
    } catch (err) {
      t.check('the run went to the end', false, err?.stack || err);
    }
  }
});
