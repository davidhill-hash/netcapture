// Entries left waiting after a Stop whose upload failed.
//
//   node test/e2e/scenarios/leftovers.mjs
//
// Round 1, Push now delivers them to the capture that recorded them: record
// with the reference server up and Push now, stop the server, record more,
// click Stop. The popup shows an error and a waiting count. Pick another
// project, start the server again, click Push now: the waiting entries reach
// the ORIGINAL capture in the ORIGINAL project, and every count agrees.
//
// Round 2, the server stays down: the same up to Stop, then another project
// is picked and Save .har clicked. The file holds exactly the waiting entries,
// filed under the capture's own project. Start goes ahead and begins a new
// capture while they wait, listed in the popup apart from it; the list's
// Save .har saves them again, and its Discard, clicked twice, drops them. The
// new capture's `start` fails too, with the server down; once the server is
// back it is sent again before the next upload, so the capture is listed and
// readable.

import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const P1 = 'acme-shop'; // round 1's capture
const P_OTHER = 'blog'; // picked after round 1's Stop; round 2's capture
const P_THIRD = 'example-com'; // picked after round 2's Stop

const exists = (p) =>
  stat(p).then(
    () => true,
    () => false,
  );
const pick = (s) => ({
  recording: s.recording,
  captureId: s.captureId,
  project: s.project,
  entries: s.entries,
  uploaded: s.uploaded,
  pending: s.pending,
  seq: s.seq,
  lastError: s.lastError,
});
const json = (v) => JSON.stringify(v);
const withToken = (rows, token) => rows.filter((r) => r.url?.includes(token));

await h.scenario('leftovers', async (t) => {
  const serverDir = await h.newDir('server');
  const downloads = await h.newDir('downloads');
  let ref = await h.startReferenceServer({ dataDir: serverDir });
  const port = ref.port;
  // Down and up again at the same address, which the extension keeps using.
  const serverDown = async () => {
    await ref.stop();
    await h.waitFor(() => h.portClosed(port), { what: `port ${port} closed` });
  };
  const serverUp = async () => {
    ref = await h.startReferenceServer({ dataDir: serverDir, port });
  };
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.allowDownloads(downloads);
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: P1 });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  // Three requests per load: the document, a GET and a POST to /api/echo.
  const load = async (token) => {
    await page.goto(site.url(`/fetch-page?token=${token}`));
    await h.pageDone(page);
  };

  // ======================================================================
  t.section('round 1');
  const started1 = await ext.startCapture({ label: 'leftovers-1', project: P1 });
  const cap1 = started1.state.captureId;
  t.check(
    'Start records in the picked project',
    started1.state.project === P1 && started1.popup.error === null && started1.state.activeTabId === tabId,
    `${cap1} [${started1.state.project}]`,
  );
  await ext.waitForAttached([tabId]);

  const tokA = h.token('lo-a');
  await load(tokA);
  await ext.waitForEntries(3);
  const pushedUp = await ext.pushNow();
  t.check(
    'Push now with the server up uploads everything so far',
    pushedUp.pending === 0 && pushedUp.uploaded === 3 && pushedUp.lastError === null,
    json(pick(pushedUp)),
  );
  const onServerBefore = await h.serverIndex({ url: ref.url, captureId: cap1, project: P1 });
  t.check(
    'the server holds the first part',
    onServerBefore.length === 3 && withToken(onServerBefore, tokA).length === 2,
    `${onServerBefore.length} rows`,
  );

  await serverDown();
  const tokB = h.token('lo-b');
  await load(tokB);
  const beforeStop1 = await ext.waitForEntries(6);
  const popupRecording = await ext.waitForPopup((p) => p.entries === 6, { what: 'the popup request count' });
  t.check(
    'recording carries on with the server down',
    beforeStop1.recording && beforeStop1.pending === 3 && popupRecording.entries === 6,
    `${json(pick(beforeStop1))}; popup waiting ${popupRecording.pending}`,
  );

  const stop1 = await ext.stopCapture();
  // The popup repaints once a second, and Stop answers before its upload
  // fails, so what it shows is waited for.
  const popupStop1 = await ext.waitForPopup((p) => p.title === 'Not recording' && p.pending > 0 && p.error, { what: 'the popup after Stop' });
  const queue1 = await ext.queueCounts();
  const queued1 = await ext.queuedEntries();
  const waiting1 = stop1.state.pending;
  t.check(
    'Stop with the server down shows an error in the popup',
    popupStop1.error?.length > 0 && stop1.state.lastError === popupStop1.error,
    `popup error ${json(popupStop1.error)}`,
  );
  t.check(
    'the popup shows the waiting count, and it matches the queue',
    waiting1 === 3 && popupStop1.pending === waiting1 && queue1.entries === waiting1 && popupStop1.entries === 6 && popupStop1.uploaded === 3,
    `popup ${popupStop1.entries} requests / ${popupStop1.uploaded} uploaded / ${popupStop1.pending} waiting; queue ${json(queue1)}`,
  );
  t.check(
    'the waiting entries are the ones recorded while the server was down',
    withToken(queued1, tokB).length === 2 && queued1.some((e) => e.url.endsWith('/api/echo')) && withToken(queued1, tokA).length === 0,
    queued1.map((e) => h.short(e.url)).join(', '),
  );
  t.check('nothing stays under the debugger after Stop', (await ext.attachedTabs()).length === 0, json(await ext.attachedTabs()));

  await ext.pickProject(P_OTHER);
  const stateAfterPick = await ext.recorderState();
  const popupPicked = await ext.waitForPopup((p) => p.project === P_OTHER, { what: `the popup on ${P_OTHER}` });
  t.check(
    'picking another project changes the setting, not the stopped capture',
    (await ext.getSettings(['project'])).project === P_OTHER &&
      stateAfterPick.project === P1 &&
      stateAfterPick.captureId === cap1 &&
      popupPicked.pending === waiting1,
    `stopped capture ${stateAfterPick.captureId} [${stateAfterPick.project}], popup ${popupPicked.project}, waiting ${popupPicked.pending}`,
  );

  await serverUp();
  const pushed1 = await ext.pushNow();
  const popupPushed = await ext.waitForPopup((p) => p.pending === 0, { what: 'the popup with nothing waiting' });
  t.check(
    'Push now uploads the leftovers to their capture and clears the error',
    pushed1.pending === 0 &&
      (await ext.queueCounts()).entries === 0 &&
      pushed1.lastError === null &&
      popupPushed.error === null &&
      pushed1.captureId === cap1 &&
      pushed1.project === P1,
    json(pick(pushed1)),
  );
  t.check(
    'the counts agree after Push now',
    pushed1.uploaded === 6 && pushed1.entries === 6 && popupPushed.entries === 6 && popupPushed.uploaded === 6,
    `popup ${popupPushed.entries} / ${popupPushed.uploaded} / ${popupPushed.pending}`,
  );

  const rows1 = h.parseList(await h.cli(['list'], { url: ref.url })).filter((r) => r.id === cap1);
  t.check(
    'cli list shows the capture once, in its project, finished, with every request',
    rows1.length === 1 && rows1[0].project === P1 && rows1[0].requests === 6 && !rows1[0].recording && rows1[0].label === 'leftovers-1',
    json(rows1),
  );
  const projects1 = await h.cli(['projects'], { url: ref.url });
  t.check(
    'nothing was filed under the project picked after Stop',
    !new RegExp(`^${P_OTHER}\\s`, 'm').test(projects1) && !(await exists(join(serverDir, 'captures', P_OTHER))),
    projects1.trim().replace(/\n/g, ' | '),
  );
  const index1 = h.parseIndex(await h.cli(['index', cap1], { url: ref.url }));
  t.check(
    'cli index lists both parts, each with its bodies',
    index1.length === 6 &&
      withToken(index1, tokA).length === 2 &&
      withToken(index1, tokB).length === 2 &&
      index1.every((r) => r.status === '200' && r.hasBody),
    `${index1.length} rows`,
  );
  const echoB = index1.filter((r) => r.url.endsWith('/api/echo')).at(-1);
  const echoEntry = echoB ? JSON.parse(await h.cli(['entry', cap1, String(echoB.n)], { url: ref.url })) : null;
  t.check(
    'a leftover entry keeps its request and response bodies',
    echoEntry && JSON.parse(echoEntry.request.postData.text).hello === tokB && JSON.parse(echoEntry.response.content.text).received.hello === tokB,
    echoEntry?.request?.postData?.text,
  );
  const har1 = await h.cliGetHar(cap1, { url: ref.url });
  const chunks1 = (await readdir(join(serverDir, 'captures', P1, cap1, 'chunks'))).sort();
  t.check(
    'the HAR is finished, in its project, with every entry once',
    har1.log._capture.project === P1 &&
      har1.log._capture.status === 'finished' &&
      har1.log._capture.entries === 6 &&
      har1.log.entries.length === 6 &&
      new Set(har1.log.entries.map((e) => `${e.startedDateTime} ${e.request.url}`)).size === 6 &&
      har1.log._capture.chunks === pushed1.seq &&
      chunks1.length === pushed1.seq,
    `_capture ${json({ project: har1.log._capture.project, status: har1.log._capture.status, entries: har1.log._capture.entries })}, ` +
      `chunks ${har1.log._capture.chunks}, chunk files ${chunks1.join(',')}`,
  );

  // ======================================================================
  t.section('round 2');
  const started2 = await ext.startCapture({ label: 'leftovers-2', project: P_OTHER });
  const cap2 = started2.state.captureId;
  t.check(
    'Start goes ahead when nothing is waiting',
    cap2 !== cap1 && started2.state.project === P_OTHER && started2.popup.error === null,
    `${cap2} [${started2.state.project}]`,
  );
  await ext.waitForAttached([tabId]);
  const tokC = h.token('lo-c');
  await load(tokC);
  await ext.waitForEntries(3);
  const pushedUp2 = await ext.pushNow();
  t.check('Push now with the server up uploads the first part', pushedUp2.pending === 0 && pushedUp2.uploaded === 3, json(pick(pushedUp2)));

  await serverDown();
  const tokD = h.token('lo-d');
  await load(tokD);
  await ext.waitForEntries(6);
  const stop2 = await ext.stopCapture();
  const popupStop2 = await ext.waitForPopup((p) => p.title === 'Not recording' && p.pending > 0 && p.error, { what: 'the popup after Stop' });
  const waiting2 = stop2.state.pending;
  const queued2 = await ext.queuedEntries();
  t.check(
    'Stop with the server down shows an error and the waiting count',
    popupStop2.error?.length > 0 &&
      waiting2 === 3 &&
      popupStop2.pending === 3 &&
      withToken(queued2, tokD).length === 2 &&
      withToken(queued2, tokC).length === 0,
    `popup error ${json(popupStop2.error)}, waiting ${popupStop2.pending}; queued ${queued2.map((e) => h.short(e.url)).join(', ')}`,
  );
  await ext.pickProject(P_THIRD);
  t.check(
    'another project is picked after Stop',
    (await ext.getSettings(['project'])).project === P_THIRD && (await ext.recorderState()).project === P_OTHER,
    `stopped capture's project ${(await ext.recorderState()).project}`,
  );

  // --- Save .har with the server down -----------------------------------------
  const pagesBefore = (await browser.pages()).length;
  const saved = await ext.saveHar();
  const savedEntries = saved.har?.log?.entries ?? [];
  t.check(
    'Save .har writes one file, without a prompt',
    saved.items.length === 1 && saved.items[0].state === 'complete' && saved.files.length === 1,
    `${saved.items[0]?.state}, ${saved.files.join(',')}; messages ${saved.messages.join(' > ')}`,
  );
  t.check(
    'Save .har asks for <captureId>.har with a Save As prompt, and the file is that content',
    saved.requested.length === 1 && saved.requested[0].filename === `${cap2}.har` && saved.requested[0].saveAs === true && saved.sameAsRequested,
    `requested ${json(saved.requested)}; the file on disk is what was asked for: ${saved.sameAsRequested}`,
  );
  t.check(
    'the saved HAR holds exactly the waiting entries',
    savedEntries.length === waiting2 &&
      withToken(
        savedEntries.map((e) => ({ url: e.request?.url })),
        tokD,
      ).length === 2 &&
      withToken(
        savedEntries.map((e) => ({ url: e.request?.url })),
        tokC,
      ).length === 0,
    savedEntries.map((e) => h.short(e.request.url)).join(', '),
  );
  t.check(
    "its _capture names the capture's own project, not the one picked since",
    saved.har?.log?._capture?.project === P_OTHER && saved.har?.log?._capture?.id === cap2,
    json(saved.har?.log?._capture),
  );
  const echoD = savedEntries.find((e) => e.request?.url?.endsWith('/api/echo'));
  t.check(
    'the saved entries keep their bodies',
    echoD && JSON.parse(echoD.request.postData.text).hello === tokD && JSON.parse(echoD.response.content.text).received.hello === tokD,
    echoD?.request?.postData?.text,
  );
  const popupSaved = await ext.waitForPopup((p) => p.pending === waiting2, { what: 'the popup after Save .har' });
  t.check(
    'Save .har keeps the entries waiting and opens no server page',
    (await ext.queueCounts()).entries === waiting2 && popupSaved.pending === waiting2 && (await browser.pages()).length === pagesBefore,
    `queue ${(await ext.queueCounts()).entries}, popup waiting ${popupSaved.pending}, pages ${pagesBefore} -> ${(await browser.pages()).length}`,
  );

  // --- Start goes ahead, with the waiting entries listed apart -------------------
  const started3 = await ext.startCapture({ label: 'leftovers-3', project: P_THIRD });
  const cap3 = started3.state.captureId;
  t.check(
    'Start goes ahead while they wait, and begins a new capture',
    started3.state.recording && cap3 !== cap2 && started3.state.project === P_THIRD && started3.state.uploaded === 0,
    `${cap3} [${started3.state.project}], popup error ${json(started3.popup.error)}`,
  );
  const listed = await ext.waitForPopup((p) => p.recording && p.waiting.some((w) => w.captureId === cap2), { what: `${cap2} listed as waiting` });
  const row = listed.waiting.find((w) => w.captureId === cap2);
  const queue3 = await ext.queueCounts();
  t.check(
    'the popup lists them as waiting to upload, apart from the new capture',
    new RegExp(`^${waiting2} requests from ${cap2} waiting to upload\\. Next try at `).test(row?.text ?? '') &&
      listed.pending === 0 &&
      queue3.byCapture[cap2]?.entries === waiting2 &&
      withToken(await ext.queuedEntries(), tokD).every((e) => e.captureId === cap2),
    `row ${json(row)}; popup waiting ${listed.pending}; queue ${json(queue3.byCapture)}`,
  );
  const savedAgain = await ext.saveHar({ captureId: cap2 });
  t.check(
    "the list's Save .har saves them, under their own capture and project, while the next capture records",
    savedAgain.har?.log?.entries?.length === waiting2 && savedAgain.har.log._capture.id === cap2 && savedAgain.har.log._capture.project === P_OTHER,
    `${savedAgain.har?.log?.entries?.length} entries, _capture ${json(savedAgain.har?.log?._capture)}; files ${savedAgain.files.join(',')}, ` +
      `messages ${savedAgain.messages.join(' > ')}, requested ${json(savedAgain.requested)}`,
  );
  const discarded = await ext.discardWaiting(cap2);
  const queueAfterDiscard = await ext.queueCounts();
  const popupDiscarded = await ext.waitForPopup((p) => !p.waiting.length, { what: 'the waiting list emptied' });
  t.check(
    'Discard, clicked twice, drops them, and nothing of the new capture',
    !queueAfterDiscard.byCapture[cap2] &&
      withToken(await ext.queuedEntries(), tokD).length === 0 &&
      discarded.recording &&
      discarded.captureId === cap3 &&
      popupDiscarded.recording,
    `queue ${json(queueAfterDiscard.byCapture)}, recording ${discarded.recording} ${discarded.captureId}`,
  );

  // --- the capture begun with the server down -------------------------------------
  await ext.waitForAttached([tabId]);
  const tokE = h.token('lo-e');
  await load(tokE);
  await ext.waitForEntries(3);
  await serverUp();
  const stop3 = await ext.stopCapture();
  const list3 = h.parseList(await h.cli(['list'], { url: ref.url })).filter((r) => r.id === cap3);
  const index3 = h.parseIndex(await h.cli(['index', cap3], { url: ref.url }));
  t.check(
    'a capture whose start failed is listed and readable once the server is back',
    stop3.state.pending === 0 &&
      stop3.state.lastError === null &&
      list3.length === 1 &&
      list3[0].project === P_THIRD &&
      !list3[0].recording &&
      index3.length === 3 &&
      withToken(index3, tokE).length === 2,
    `Stop ${json(pick(stop3.state))}; cli list ${json(list3)}; index ${index3.length} rows`,
  );
  const index2 = await h.serverIndex({ url: ref.url, captureId: cap2, project: P_OTHER });
  t.check(
    'the discarded entries never reached the server',
    index2.length === 3 && withToken(index2, tokD).length === 0 && withToken(index2, tokC).length === 2,
    `${index2.length} rows for ${cap2} [${P_OTHER}]`,
  );
  const cap1Again = h.parseList(await h.cli(['list', '--project', P1], { url: ref.url })).find((r) => r.id === cap1);
  t.check("round 1's capture is untouched", cap1Again?.requests === 6, `${cap1} [${P1}] ${cap1Again?.requests} requests`);
  const chunkFiles = (await readdir(join(serverDir, 'captures', P_THIRD, cap3, 'chunks'))).length;
  const meta3 = JSON.parse(await readFile(join(serverDir, 'captures', P_THIRD, cap3, 'meta.json'), 'utf8'));
  t.note(`capture begun with the server down: ${chunkFiles} chunk file(s), meta status ${meta3.status}, entries ${meta3.entries}`);
});
