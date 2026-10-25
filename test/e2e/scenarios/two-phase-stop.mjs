// Stop in two phases, in Chrome.
//
//   node test/e2e/scenarios/two-phase-stop.mjs
//
// Stop answers once the tabs are detached and what was recorded is queued.
// The upload of what is left, and the finish, run afterwards, from the flush
// alarm under the offscreen keepalive: the drain. The extension uploads
// through a proxy that can hold a capture's requests back.
//
// Rounds, in one browser:
//   answer-first     the proxy holds the capture's chunk and finish for 4 s.
//                    Stop answers while they are held, with no tab attached;
//                    the popup lists the capture's requests as waiting to
//                    upload; the keepalive is open and the flush alarm set.
//                    Once they are through, the capture is finished on the
//                    server with every request, and the list, the keepalive
//                    and the alarm are gone.
//   start-meanwhile  capture A's chunk is held until B has been stopped.
//                    Stop A, and Start B in another project at once: B
//                    starts, and its start is answered, while A's chunk is
//                    still held, and the popup lists A as waiting while B
//                    records. B is stopped while A's chunk is still held,
//                    which is what puts B's upload behind A's drain run, and
//                    goes up as soon as A's is through, not at the next flush
//                    alarm. Each capture is finished with its own requests,
//                    in its own project.
//   worker-restart   capture C records page 1, and Push now sends it as
//                    chunk N, which the proxy holds. While it is held C
//                    records page 2 and is stopped, so its drain waits behind
//                    that chunk, and then the service worker is stopped as
//                    Chrome's eviction does. The offscreen document, open for
//                    the drain, starts a new worker, which goes on with the
//                    drain: it sends chunk N again with page 1's requests
//                    only, as pinned before its first send (a batch taken
//                    afresh from the queue would carry page 2's too), then
//                    page 2's as chunk N+1, attaches no tab, and finishes the
//                    capture.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const P = 'acme-shop';
const P_OTHER = 'blog';
const json = (v) => JSON.stringify(v);
const pick = (s) => ({
  recording: s?.recording,
  draining: s?.draining,
  captureId: s?.captureId,
  entries: s?.entries,
  uploaded: s?.uploaded,
  pending: s?.pending,
  lastError: s?.lastError,
  waiting: s?.waiting?.map((w) => `${w.captureId}:${w.entries}`),
});
const withToken = (rows, token) => rows.filter((r) => r.url?.includes(token));

await h.scenario('two-phase-stop', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  /** What the proxy holds back, and for how long: set by each round. */
  let hold = () => 0;
  const proxy = await h.startIngestProxy({ target: ref.url, hold: (row) => hold(row) });
  const site = await h.startFixtureSite();
  t.log(`reference server ${ref.url} behind ${proxy.url}, fixture site ${site.origin('blog')}`);

  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: P });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  // Three requests per load: the document, a GET and a POST to /api/echo.
  const load = async (token) => {
    await page.goto(site.url(`/fetch-page?token=${token}`));
    await h.pageDone(page);
  };
  const capturesOnServer = async (project) => h.parseList(await h.cli(['list', '--project', project], { url: ref.url }));
  /** The worker has let go: no keepalive document, no flush alarm. */
  const letGo = async () =>
    h
      .waitFor(async () => !(await ext.keepaliveOpen()) && !(await ext.flushAlarm()), { timeout: 10_000, what: 'the keepalive and the alarm gone' })
      .then(
        () => true,
        () => false,
      );

  // ======================================================================
  t.section('answer-first');
  {
    const { state: started } = await ext.startCapture({ label: 'two-phase', project: P });
    const cap = started.captureId;
    await ext.waitForAttached([tabId]);
    const token = h.token('tp-a');
    await load(token);
    await ext.waitForEntries(3);

    hold = (row) => (row.captureId === cap && (row.op === 'chunk' || row.op === 'finish') ? 4000 : 0);
    const stopClickedAt = Date.now();
    const stop = await ext.stopCapture({ drain: false });
    const answeredAt = Date.now();
    const chunk = await proxy.waitFor((r) => r.captureId === cap && r.op === 'chunk' && r.at >= stopClickedAt, {
      event: 'received',
      what: 'the chunk Stop left',
    });
    const during = {
      held: chunk.releasedAt == null,
      attached: (await ext.attachedTabs()).map((x) => x.tabId),
      keepalive: await ext.keepaliveOpen(),
      alarm: await ext.flushAlarm(),
      popup: await ext.waitForPopup((p) => p.waiting.some((w) => w.captureId === cap), { what: 'the capture listed as waiting' }),
    };
    const row = during.popup.waiting.find((w) => w.captureId === cap);
    t.check(
      'Stop answers while the upload it leaves is held, with no tab attached',
      during.held && answeredAt < (chunk.releasedAt ?? Infinity) && !stop.answered.recording && stop.answered.draining && during.attached.length === 0,
      `answered ${answeredAt - stopClickedAt} ms after the click; chunk received ${chunk.at - stopClickedAt} ms, still held ${during.held}; ` +
        `state ${json(pick(stop.answered))}; attached ${json(during.attached)}`,
    );
    t.check(
      "the popup shows Stop done, and lists the capture's requests as waiting to upload",
      stop.popup.title === 'Not recording' &&
        stop.popup.toggle === 'Start recording' &&
        stop.answered.pending === stop.answered.entries - stop.answered.uploaded &&
        new RegExp(`^${stop.answered.pending} requests? from ${cap} waiting to upload\\.$`).test(row?.text ?? '') &&
        during.popup.error === null,
      `popup "${stop.popup.title}", list ${json(during.popup.waiting)}, error ${json(during.popup.error)}`,
    );
    t.check(
      'the drain runs under the offscreen keepalive, with the flush alarm set to go on with it',
      during.keepalive && during.alarm != null,
      `keepalive ${during.keepalive}, alarm ${json(during.alarm)}`,
    );

    const finish = await proxy.waitFor((r) => r.captureId === cap && r.op === 'finish', { what: 'the finish answered', timeout: 20_000 });
    const after = await ext.waitForDrain(cap);
    const listed = (await capturesOnServer(P)).filter((r) => r.id === cap);
    const index = h.parseIndex(await h.cli(['index', cap], { url: ref.url }));
    t.check(
      'then the drain sends what was left, and the finish, and the capture is finished with every request',
      chunk.status === 200 &&
        finish.status === 200 &&
        finish.at >= chunk.respondedAt &&
        after.pending === 0 &&
        after.uploaded === after.entries &&
        !after.draining &&
        after.waiting.length === 0 &&
        listed.length === 1 &&
        !listed[0].recording &&
        listed[0].requests === after.entries &&
        withToken(index, token).length === 2,
      `chunk ${chunk.status}, finish ${finish.status}; state ${json(pick(after))}; cli list ${json(listed)}; index ${index.length} rows`,
    );
    const popup = await ext.waitForPopup((p) => !p.waiting.length, { what: 'the waiting list empty' });
    t.check('the waiting list is empty again, and no error is shown', popup.error === null, json(popup));
    t.check('and the worker is let go: the keepalive closed, the flush alarm cleared', await letGo(), `alarm ${json(await ext.flushAlarm())}`);
    hold = () => 0;
  }

  // ======================================================================
  t.section('start-meanwhile');
  {
    const { state: a } = await ext.startCapture({ label: 'draining', project: P });
    const capA = a.captureId;
    await ext.waitForAttached([tabId]);
    const tokA = h.token('tp-draining');
    await load(tokA);
    await ext.waitForEntries(3);

    // Released once B is stopped, so that B's Stop comes while A's drain
    // run is still busy with it, however long the steps in between take.
    const releaseA = h.deferred();
    hold = (row) => (row.captureId === capA && row.op === 'chunk' ? releaseA.promise : 0);
    const stopClickedAt = Date.now();
    await ext.stopCapture({ drain: false });
    const chunkA = await proxy.waitFor((r) => r.captureId === capA && r.op === 'chunk' && r.at >= stopClickedAt, {
      event: 'received',
      what: "A's chunk at the proxy",
    });
    const { state: b, popup: startedPopup } = await ext.startCapture({ label: 'meanwhile', project: P_OTHER });
    const capB = b.captureId;
    const startB = await proxy.waitFor((r) => r.captureId === capB && r.op === 'start', { what: "B's start answered" });
    t.check(
      "Start goes ahead while the capture before it is still draining: B's start is answered while A's chunk is held",
      b.recording && capB !== capA && b.project === P_OTHER && startB.status === 200 && startB.respondedAt < (chunkA.releasedAt ?? Infinity),
      `B ${capB} [${b.project}]; its start answered ${startB.respondedAt - stopClickedAt} ms after Stop A, ` +
        `A's chunk released ${chunkA.releasedAt ? `${chunkA.releasedAt - stopClickedAt} ms` : 'not yet'}; popup error ${json(startedPopup.error)}`,
    );
    const popup = await ext.waitForPopup((p) => p.recording && p.waiting.some((w) => w.captureId === capA), {
      what: 'A listed while B records',
    }).catch((err) => ({ waiting: [], failed: err.message }));
    t.check(
      'while B records, the popup lists A as waiting to upload',
      popup.waiting.some((w) => w.captureId === capA) && popup.pending === 0,
      json(popup.waiting ?? popup.failed),
    );

    await ext.waitForAttached([tabId]);
    const tokB = h.token('tp-meanwhile');
    await load(tokB);
    await ext.waitForEntries(3);
    let stoppedB;
    let stopBAt;
    let heldAtStopB;
    try {
      stoppedB = await ext.stopCapture({ drain: false });
      stopBAt = Date.now();
      heldAtStopB = chunkA.releasedAt == null;
    } finally {
      releaseA.resolve();
    }
    const drainedB = await ext.waitForDrain(capB);
    const drainedBAt = Date.now();
    const drainedA = await ext.waitForDrain(capA);
    const indexA = h.parseIndex(await h.cli(['index', capA], { url: ref.url }));
    const indexB = h.parseIndex(await h.cli(['index', capB], { url: ref.url }));
    const listA = (await capturesOnServer(P)).filter((r) => r.id === capA);
    const listB = (await capturesOnServer(P_OTHER)).filter((r) => r.id === capB);
    t.check(
      'each capture is finished with its own requests, in its own project',
      listA.length === 1 &&
        !listA[0].recording &&
        listA[0].requests === 3 &&
        listB.length === 1 &&
        !listB[0].recording &&
        listB[0].requests === 3 &&
        withToken(indexA, tokA).length === 2 &&
        withToken(indexA, tokB).length === 0 &&
        withToken(indexB, tokB).length === 2 &&
        withToken(indexB, tokA).length === 0 &&
        drainedA.waiting.length === 0 &&
        drainedB.pending === 0 &&
        !stoppedB.answered.recording,
      `A ${json(listA)}, B ${json(listB)}; A has ${withToken(indexA, tokA).length}/${withToken(indexA, tokB).length} rows of A/B, ` +
        `B has ${withToken(indexB, tokB).length}/${withToken(indexB, tokA).length} of B/A`,
    );
    t.check(
      "B, stopped while A's chunk is still held, goes up as soon as A's is done, without waiting for the flush alarm",
      heldAtStopB && chunkA.releasedAt != null && stopBAt <= chunkA.releasedAt && drainedBAt - chunkA.releasedAt < 10_000,
      `Stop B answered ${stopBAt - stopClickedAt} ms after Stop A, with A's chunk still held ${heldAtStopB}; ` +
        `A's chunk released ${chunkA.releasedAt - stopClickedAt} ms after Stop A, B drained ${drainedBAt - stopClickedAt} ms after it`,
    );
    t.check('and the worker is let go', await letGo(), `alarm ${json(await ext.flushAlarm())}`);
    hold = () => 0;
  }

  // ======================================================================
  t.section('worker-restart');
  {
    const { state: c } = await ext.startCapture({ label: 'drain-restart', project: P });
    const capC = c.captureId;
    await ext.waitForAttached([tabId]);
    // The flush alarm stays out of the way: page 1 goes up with Push now, and
    // page 2 only after the restart.
    await ext.alarmClearOf(25_000);
    const tokC1 = h.token('tp-restart-1');
    await load(tokC1);
    await ext.waitForEntries(3);

    let held = null;
    hold = (row) => {
      if (held || row.captureId !== capC || row.op !== 'chunk') return 0;
      held = row;
      return 12_000;
    };
    // Never answered: the worker that would answer it is stopped below.
    const pushSentAt = Date.now();
    ext.pushNow({ via: 'message', timeout: 30_000 }).catch(() => {});
    const first = await proxy.waitFor((r) => r.captureId === capC && r.op === 'chunk' && r.at >= pushSentAt, {
      event: 'received',
      what: 'the chunk Push now sends',
    });
    // Recorded while chunk N is held: what a batch taken afresh for N would add.
    const tokC2 = h.token('tp-restart-2');
    await load(tokC2);
    await ext.waitForEntries(6);
    await ext.waitForPersisted();
    // The popup's 1 Hz status poll would wake the worker itself.
    await ext.closePopup();
    await ext.stopCapture({ via: 'message', drain: false });

    // From here to the end of the drain, the extension must hold no tab.
    const probes = [];
    let probing = true;
    const prober = (async () => {
      while (probing) {
        probes.push(await ext.attachedTabs().then((x) => x.map((y) => y.tabId), (err) => `probe failed: ${String(err).slice(0, 80)}`));
        await h.sleep(100);
      }
    })();
    const restartStartedAt = Date.now();
    const restart = await ext.restartWorker();
    const heldAtRestart = first.releasedAt == null;
    const chunkAt = (seq, what) =>
      proxy.waitFor((r) => r.captureId === capC && r.op === 'chunk' && r.seq === seq && r !== first, { what, timeout: 20_000 }).catch(() => null);
    const again = await chunkAt(first.seq, 'the held chunk sent again');
    const next = await chunkAt(first.seq + 1, 'the chunk after it');
    const finish = await proxy.waitFor((r) => r.captureId === capC && r.op === 'finish', { what: 'the finish', timeout: 20_000 }).catch(() => null);
    const after = await ext.waitForDrain(capC);
    // The held request the old worker sent goes through too, in the end.
    await proxy.waitFor((r) => r === first && r.respondedAt, { what: 'the held chunk answered', timeout: 20_000 }).catch(() => {});
    probing = false;
    await prober;

    const urls = (row) => json(row?.urls?.map(h.short));
    const ofPage = (row, token) => (row?.urls ?? []).filter((u) => u?.includes(token)).length;
    t.check(
      'the worker was stopped while the drain waited on the server, and the open offscreen document started the next one',
      heldAtRestart && restart.wokenBy === 'offscreen',
      `chunk received ${first.at - pushSentAt} ms after Push now, held at the restart ${heldAtRestart}; restart ${json(restart)}`,
    );
    t.check(
      'the chunk held from before the restart carries page 1 only',
      first.urls?.length === 3 && ofPage(first, tokC1) === 2 && ofPage(first, tokC2) === 0,
      `#${first.seq} ${urls(first)}`,
    );
    t.check(
      'the new worker sends it again, under the same seq, with the same requests: the batch pinned before its first send, not page 2 as well',
      again != null && again.at >= restartStartedAt && again.seq === first.seq && json(again.urls) === json(first.urls) && again.status === 200,
      `first #${first.seq} ${urls(first)}; again ${again ? `#${again.seq} ${urls(again)}, ${again.at - restartStartedAt} ms after the restart began, status ${again.status}` : 'not sent'}`,
    );
    t.check(
      'and page 2 under the next seq',
      next != null && next.urls?.length === 3 && ofPage(next, tokC2) === 2 && ofPage(next, tokC1) === 0 && next.status === 200,
      next ? `#${next.seq} ${urls(next)}, status ${next.status}` : `no chunk #${first.seq + 1}`,
    );
    const seen = probes.filter((p) => !Array.isArray(p) || p.length);
    t.check(
      'and attaches no tab while it drains',
      probes.length > 0 && seen.length === 0,
      `${probes.length} probes, ${seen.length} with a tab attached or failed: ${json(seen.slice(0, 3))}`,
    );

    const dir = join(ref.dataDir, 'captures', P, capC);
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    const chunkFiles = (await readdir(join(dir, 'chunks'))).filter((n) => n.endsWith('.json')).sort();
    const index = h.parseIndex(await h.cli(['index', capC], { url: ref.url }));
    t.check(
      'the capture is finished on the server, with every request once',
      finish?.status === 200 &&
        meta.status === 'finished' &&
        meta.entries === 6 &&
        // And the first, sent at Start, with the page of the tab open then.
        meta.chunks === 3 &&
        meta.chunks === chunkFiles.length &&
        chunkFiles.every((n, i) => Number(n.slice(0, 6)) === i + 1) &&
        index.length === 6 &&
        withToken(index, tokC1).length === 2 &&
        withToken(index, tokC2).length === 2 &&
        after.pending === 0 &&
        after.waiting.length === 0,
      `finish ${finish?.status ?? 'not sent'}; meta ${json({ status: meta.status, entries: meta.entries, chunks: meta.chunks })}, ` +
        `chunk files ${chunkFiles.join(',')}, index ${index.length} rows; state ${json(pick(after))}`,
    );
    t.check('and the new worker lets go once it is done', await letGo(), `alarm ${json(await ext.flushAlarm())}`);
    t.check('no worker logged a failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
    hold = () => 0;
  }
});
