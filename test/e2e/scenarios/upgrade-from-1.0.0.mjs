// A Chrome profile used by release 1.0.0 is upgraded in place to the
// extension in this checkout.
//
//   node test/e2e/scenarios/upgrade-from-1.0.0.mjs
//
// Chrome derives an unpacked extension's id from its directory, so both
// versions are loaded from one directory, D: release 1.0.0 is exported into it
// from its git tag, records, Chrome closes, D's contents are replaced with
// extension/, and Chrome is launched again on the same profile. The new
// version then finds 1.0.0's chrome.storage and IndexedDB.
//
// Case A, entries a stopped 1.0.0 capture left waiting, three times:
//   1.0.0 records, Push now, the reference server stops, more is recorded,
//   Stop leaves entries waiting. After the upgrade nothing may be uploaded,
//   since 1.0.0 did not keep the capture's project. Each popup control is
//   then clicked and checked against docs/extension.md: the popup's waiting
//   list explains that the entries cannot be uploaded, Push now uploads
//   nothing, Save .har writes exactly the waiting entries and keeps them,
//   Start begins a new capture and leaves them as they are, and Discard,
//   clicked twice, drops them; after that, a capture records and uploads.
//     A1  that preparation; Start, Push now, Save .har, Discard
//     A2  a project picked in 1.0.0's popup after Stop (1.0.0 also wrote it
//         into the stopped capture's state); Push now, Save .har, Start, Discard
//     A3  the same pick; Push now, Save .har, Discard, Start
// Case B, a 1.0.0 capture still recording when Chrome closes:
//   1.0.0 uploads two chunks and holds a third part queued, Settings are
//   changed, Chrome closes. After the upgrade the capture resumes (same id,
//   counters, queue) with the settings current at the relaunch, since 1.0.0
//   saved none, and pins them from then on (checked across a worker restart).
//   Through a logging proxy: chunk numbers continue 3, 4, ... with none sent
//   twice, 1.0.0's chunk files stay byte-identical, no second `start` is sent.
// In every case A, the popup also shows, once, the notice that credentials
// are now masked: 1.0.0 recorded them as they were sent.
//
// How the harness upgrades, and why: Chrome does not keep an extension loaded
// through Extensions.loadUnpacked across a browser restart, so each launch
// loads D again (same path, same id). And the profile keeps 1.0.0's service
// worker registration, which loadUnpacked does not replace: the worker would
// go on running 1.0.0's cached background.js under the new manifest. Chrome's
// own extension update unregisters the old worker, so the relaunch does that
// too (ServiceWorker.unregister) before loading D, and every case checks the
// worker then runs the background.js that is in D.

import { createHash } from 'node:crypto';
import { cp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DEFAULTS, PINNED_SETTINGS, recordOf } from '../../../extension/config.js';
import { POST_LIMIT, frameCeiling, legacyMirror, presetRecord } from '../../../extension/policy.js';
import * as h from '../lib/index.mjs';

const P = 'acme-shop';
const P_PICKED = 'blog';
const SKIP = 'skip-after-upgrade';
const RELEASE_VERSION = '1.0.0';

const json = (v) => JSON.stringify(v);
const pick = (s) => ({
  recording: s?.recording,
  captureId: s?.captureId,
  project: s?.project,
  entries: s?.entries,
  uploaded: s?.uploaded,
  pending: s?.pending,
  seq: s?.seq,
  lastError: s?.lastError,
});
const withToken = (rows, token) => rows.filter((r) => r.url?.includes(token));
const exists = (p) =>
  stat(p).then(
    () => true,
    () => false,
  );
/** How the popup's waiting list explains entries a 1.0.0 capture left waiting. */
const oldLeftovers = (captureId) =>
  new RegExp(`^(\\d+) requests? from ${captureId} cannot be uploaded, because the version that recorded them did not keep the project\\.$`);

// ---------------------------------------------------------------------------
// D, the directory both versions are loaded from
// ---------------------------------------------------------------------------

let D = null;
async function putRelease() {
  const root = await h.newDir('extension-dir');
  await rm(root, { recursive: true, force: true });
  D = await h.exportReleaseExtension(root);
  return JSON.parse(await readFile(join(D, 'manifest.json'), 'utf8')).version;
}
async function putCandidate() {
  for (const name of await readdir(D)) await rm(join(D, name), { recursive: true, force: true });
  await cp(h.EXTENSION, D, { recursive: true });
  return JSON.parse(await readFile(join(D, 'manifest.json'), 'utf8')).version;
}

/** Whether the extension's running worker executes the background.js now in D. */
async function runsD(ext) {
  const session = await (await ext.workerTarget()).createCDPSession();
  const scripts = [];
  session.on('Debugger.scriptParsed', (e) => scripts.push(e));
  try {
    await session.send('Debugger.enable');
    const script = await h.waitFor(() => scripts.find((s) => s.url.endsWith('/background.js')), { timeout: 5000, what: 'background.js parsed' });
    const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: script.scriptId });
    return scriptSource === (await readFile(join(D, 'background.js'), 'utf8'));
  } finally {
    await session.send('Debugger.disable').catch(() => {});
    await session.detach().catch(() => {});
  }
}

/**
 * Launch Chrome again on a profile 1.0.0 used, after D was upgraded: remove
 * the stale worker registration, optionally prepare the browser
 * (beforeInstall), and load D. launchChrome's shape plus { unregistered }.
 */
async function relaunch(profileDir, extensionId, { beforeInstall = null } = {}) {
  const chrome = await h.launchChrome({ extension: null, profileDir, keepProfile: true });
  const scopeURL = `chrome-extension://${extensionId}/`;
  const page = await h.openPage(chrome.browser, 'about:blank', { width: 300, height: 300 });
  const session = await page.createCDPSession();
  const registrations = [];
  session.on('ServiceWorker.workerRegistrationUpdated', (e) => registrations.push(...e.registrations));
  await session.send('ServiceWorker.enable');
  const found = await h
    .waitFor(() => registrations.some((r) => r.scopeURL === scopeURL && !r.isDeleted), { timeout: 5000, what: 'the old registration' })
    .catch(() => false);
  await session.send('ServiceWorker.unregister', { scopeURL });
  const deleted =
    !found ||
    (await h
      .waitFor(() => registrations.some((r) => r.scopeURL === scopeURL && r.isDeleted), { timeout: 5000, what: 'the registration deleted' })
      .catch(() => false));
  await session.send('ServiceWorker.disable').catch(() => {});
  await session.detach().catch(() => {});
  await page.close();
  if (beforeInstall) await beforeInstall(chrome.browser);
  const id = await chrome.browser.installExtension(D);
  const ext = await h.Extension.attach(chrome.browser, id);
  return { ...chrome, extensionId: id, ext, unregistered: { found: Boolean(found), deleted: Boolean(deleted) } };
}

/** Every file under <dataDir>/captures with a short content hash. */
async function snapshot(dataDir) {
  const root = join(dataDir, 'captures');
  const out = {};
  const walk = async (dir) => {
    for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, item.name);
      if (item.isDirectory()) await walk(p);
      else if (!item.name.includes('.tmp'))
        out[relative(root, p)] = createHash('sha256')
          .update(await readFile(p))
          .digest('hex')
          .slice(0, 16);
    }
  };
  await walk(root);
  return out;
}
const sameFiles = (a, b) => json(Object.entries(a).sort()) === json(Object.entries(b).sort());

// ---------------------------------------------------------------------------

/** The reference server, stopped and started again at the same address. */
function serverAt(dataDir) {
  const server = { ref: null, port: 0 };
  server.up = async () => {
    server.ref = await h.startReferenceServer({ dataDir, port: server.port });
    server.port = server.ref.port;
    return server.ref;
  };
  server.down = async () => {
    await server.ref.stop();
    await h.waitFor(() => h.portClosed(server.port), { what: `port ${server.port} closed` });
  };
  return server;
}

async function load(page, site, token) {
  await page.goto(site.url(`/fetch-page?token=${token}`));
  await h.pageDone(page);
}

/** 1.0.0 leaves entries waiting after Stop; Chrome closes; D is upgraded; Chrome is launched again. */
async function prepareCaseA(t, tag, site, { pickProjectAfterStop = null } = {}) {
  const serverDir = await h.newDir(`server-${tag}`);
  const server = serverAt(serverDir);
  const ref = await server.up();
  const profileDir = await h.newProfileDir(tag);
  const oldVersion = await putRelease();
  const old = await h.launchChrome({ extension: D, profileDir, keepProfile: true });
  t.check(
    `release ${RELEASE_VERSION} loads from D`,
    oldVersion === RELEASE_VERSION && (await old.ext.manifestVersion()) === RELEASE_VERSION && (await runsD(old.ext)),
    `D holds ${oldVersion}, id ${old.extensionId}`,
  );

  const { ext, browser } = old;
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: P });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  const started = await ext.startCapture({ label: `upgrade-${tag}`, project: P });
  const cap = started.state.captureId;
  await ext.waitForAttached([tabId]);
  const tokA = h.token(`up${tag}-a`.toLowerCase());
  await load(page, site, tokA);
  await ext.waitForEntries(3);
  const pushedUp = await ext.pushNow();
  await server.down();
  const tokB = h.token(`up${tag}-b`.toLowerCase());
  await load(page, site, tokB);
  await ext.waitForEntries(6);
  const stopped = await ext.stopCapture();
  const queued = await ext.queuedEntries();
  const waiting = stopped.state.pending;
  t.check(
    `${RELEASE_VERSION} leaves what it recorded with the server down waiting after Stop`,
    pushedUp.uploaded === 3 && waiting === 3 && queued.length === 3 && withToken(queued, tokB).length === 2 && withToken(queued, tokA).length === 0,
    `${cap}: ${pushedUp.uploaded} uploaded with the server up; after Stop ${json(pick(stopped.state))}`,
  );
  if (pickProjectAfterStop) {
    await ext.pickProject(pickProjectAfterStop);
    // 1.0.0 stores the setting first and the stopped capture's state second.
    const state = await h.waitFor(
      async () => {
        const s = await ext.recorderState();
        return s?.project === pickProjectAfterStop ? s : null;
      },
      { what: "the stopped capture's project" },
    );
    t.check(
      `${RELEASE_VERSION} writes the project picked after Stop into the stopped capture's state`,
      state.captureId === cap,
      `${state.captureId} [${state.project}], recorded under ${P}`,
    );
  }
  const stateBeforeClose = await ext.recorderState();
  await old.close();

  const newVersion = await putCandidate();
  await server.up();
  const filesBefore = await snapshot(serverDir);
  const c = await relaunch(profileDir, old.extensionId);
  await c.ext.allowDownloads(await h.newDir(`downloads-${tag}`));
  t.check(
    'launched again on the same profile, D now holds this checkout and the worker runs it',
    newVersion === h.EXTENSION_VERSION &&
      c.extensionId === old.extensionId &&
      (await c.ext.manifestVersion()) === h.EXTENSION_VERSION &&
      (await runsD(c.ext)),
    `D holds ${newVersion}, id ${c.extensionId === old.extensionId ? 'the same' : 'DIFFERENT'}; old registration ${json(c.unregistered)}`,
  );
  const queueAfter = await c.ext.queuedEntries();
  const stateAfter = await c.ext.recorderState();
  t.check(
    `${RELEASE_VERSION}'s waiting entries and stopped state survive the upgrade`,
    queueAfter.length === waiting &&
      withToken(queueAfter, tokB).length === 2 &&
      stateAfter?.captureId === cap &&
      stateAfter.recording === false &&
      stateAfter.settings == null &&
      stateAfter.project === stateBeforeClose.project,
    `queue ${queueAfter.length}; state ${stateAfter?.captureId} [${stateAfter?.project}], settings ${json(stateAfter?.settings ?? null)}`,
  );
  // Nothing may go up by itself: long enough for the new worker's start-up
  // and the popup's first refreshes, which is when it would.
  await h.observationWindow(1500);
  const popup = await c.ext.waitForPopup((p) => p.pending === waiting && p.waiting.length > 0, { what: 'the waiting count after the upgrade' });
  const queueUpgraded = await c.ext.queueCounts();
  t.check(
    'after the upgrade the popup shows them waiting, and nothing is uploaded by itself',
    popup.title === 'Not recording' &&
      sameFiles(filesBefore, await snapshot(serverDir)) &&
      queueUpgraded.entries === waiting &&
      // The database store.js opens: version 5, which keeps page activity,
      // blobs and the assets map of snapshots too.
      queueUpgraded.version === 5 &&
      queueUpgraded.byCapture[cap]?.entries === waiting,
    `popup ${popup.entries} / ${popup.uploaded} / ${popup.pending}, error ${json(popup.error)}; queue ${json(queueUpgraded)}; ` +
      `server files unchanged ${sameFiles(filesBefore, await snapshot(serverDir))}`,
  );
  const row = popup.waiting.find((w) => w.captureId === cap);
  t.check(
    "the popup's waiting list says why they cannot be uploaded",
    popup.waiting.length === 1 && Number(row?.text.match(oldLeftovers(cap))?.[1]) === waiting,
    json(popup.waiting),
  );
  const notice = (await c.ext.getSettings(['maskNotice'])).maskNotice;
  t.check(
    'the popup tells a profile that recorded before credentials were masked that they are now',
    notice === 'pending' && /^Credentials are now masked\./.test(popup.maskNotice ?? ''),
    `maskNotice ${json(notice)}, popup ${json(popup.maskNotice)}`,
  );
  const dismissed = await c.ext.dismissMaskNotice();
  await c.ext.closePopup();
  const reopened = await c.ext.readPopup();
  t.check('once: OK hides it, and it does not come back', dismissed.maskNotice === null && reopened.maskNotice === null, `after OK ${json(dismissed.maskNotice)}, reopened ${json(reopened.maskNotice)}`);
  return { server, serverDir, c, cap, waiting, tokA, tokB, pushedUp, filesBefore };
}

const STEP_NAMES = { start: 'Start', push: 'Push now', save: 'Save .har', discard: 'Discard' };

async function caseA(t, site, tag, { pickProjectAfterStop = null, steps }) {
  t.section(tag);
  const a = await prepareCaseA(t, tag, site, { pickProjectAfterStop });
  const { c, cap, waiting, tokA, tokB, serverDir, server } = a;
  const { ext } = c;
  const warning = oldLeftovers(cap);
  // The old capture's files on the server; a capture begun after the upgrade
  // adds files of its own.
  const ofOld = (files) => Object.fromEntries(Object.entries(files).filter(([path]) => path.includes(cap)));
  const unchanged = async () => sameFiles(ofOld(a.filesBefore), ofOld(await snapshot(serverDir)));
  const queuedB = async () => withToken(await ext.queuedEntries(), tokB).length;
  const listed = (p) => p.waiting.find((w) => w.captureId === cap);
  let started = null;
  let discarded = false;
  const done = [];
  for (const step of steps) {
    const after = done.length ? ` (after ${done.join(', ')})` : '';
    done.push(STEP_NAMES[step]);
    if (step === 'push') {
      const pushed = await ext.pushNow();
      const popup = await ext.waitForPopup((p) => warning.test(listed(p)?.text ?? ''), { what: 'the explanation after Push now' }).catch((err) => ({
        waiting: [],
        error: err.message.slice(0, 160),
      }));
      t.check(
        `Push now${after} uploads nothing, and the list still says why`,
        warning.test(listed(popup)?.text ?? '') && pushed.waiting.some((w) => w.captureId === cap && !w.uploadable) && (await queuedB()) === 2 && (await unchanged()),
        `list ${json(popup.waiting)}; lastError ${json(pushed.lastError)}; server unchanged ${await unchanged()}`,
      );
    } else if (step === 'save') {
      // The popup's Save .har is the shown capture's: the old one, unless a
      // capture began since, and then its row in the waiting list.
      const saved = await ext.saveHar(started ? { captureId: cap } : {});
      const entries = saved.har?.log?.entries ?? [];
      const echo = entries.find((e) => e.request?.url?.endsWith('/api/echo'));
      t.check(
        `Save .har${after} writes exactly the waiting entries, with their bodies`,
        saved.files.length === 1 &&
          saved.requested.length === 1 &&
          saved.requested[0].filename === `${cap}.har` &&
          saved.requested[0].saveAs === true &&
          entries.length === waiting &&
          withToken(
            entries.map((e) => ({ url: e.request?.url })),
            tokB,
          ).length === 2 &&
          JSON.parse(echo?.request.postData.text ?? 'null')?.hello === tokB &&
          JSON.parse(echo?.response.content.text ?? 'null')?.received.hello === tokB &&
          saved.har.log._capture?.id === cap &&
          saved.har.log.creator?.version === h.EXTENSION_VERSION,
        `messages ${saved.messages.join(' > ')}; requested ${json(saved.requested)}; ${entries.length} entries, creator ${json(saved.har?.log?.creator)}`,
      );
      const popup = await ext.waitForPopup((p) => listed(p)?.text.match(warning)?.[1] === String(waiting), { what: 'the popup after Save .har' });
      t.check(
        `Save .har${after} keeps them waiting and uploads nothing`,
        (await ext.queueCounts()).byCapture[cap]?.entries === waiting && Boolean(listed(popup)) && (await unchanged()),
        `queue ${json((await ext.queueCounts()).byCapture)}, list ${json(popup.waiting)}`,
      );
      t.note(`${tag}: _capture in the saved file ${json(saved.har?.log?._capture)}`);
    } else if (step === 'start') {
      const res = await ext.startCapture({ label: `after-upgrade-${tag}` });
      const left = await queuedB();
      const popup = await ext.waitForPopup((p) => p.recording, { what: 'the popup recording' });
      t.check(
        `Start${after} begins a capture that pins its settings, and leaves the waiting entries ${discarded ? 'gone' : 'as they are'}`,
        res.state.recording &&
          res.state.captureId !== cap &&
          res.state.uploaded === 0 &&
          res.state.settings?.serverBase === server.ref.url &&
          left === (discarded ? 0 : 2) &&
          Boolean(listed(popup)) === !discarded &&
          (await unchanged()),
        `${res.state.captureId} [${res.state.project}], ${left} queued, listed ${json(popup.waiting)}, settings pinned ${Boolean(res.state.settings)}`,
      );
      started = { captureId: res.state.captureId, project: res.state.project };
    } else if (step === 'discard') {
      const after2 = await ext.discardWaiting(cap);
      const popup = await ext.waitForPopup((p) => !listed(p), { what: 'the popup after Discard' });
      t.check(
        `Discard, clicked twice${after}, drops them and uploads nothing`,
        (await queuedB()) === 0 && !(await ext.queueCounts()).byCapture[cap] && !after2.waiting.length && !popup.waiting.length && (await unchanged()),
        `queue ${json((await ext.queueCounts()).byCapture)}, list ${json(popup.waiting)}`,
      );
      discarded = true;
    }
  }
  if (!discarded) throw new Error('no step discarded the waiting entries');
  if (!started) throw new Error('no step started a capture');

  // A capture records normally, and the waiting entries reached the server
  // nowhere.
  const page = await h.openPage(c.browser, site.url('/blank'));
  await ext.waitForAttached([await ext.tabIdOf(page)]);
  const tokE = h.token(`up${tag}-e`.toLowerCase());
  await load(page, site, tokE);
  // The tab was opened while recording, so its first page may be recorded too.
  await ext.waitForAllRecorded([`/fetch-page?token=${tokE}`, `/api/items.json?token=${tokE}`, '/api/echo']);
  const stopped = await ext.stopCapture();
  const listedOnServer = h
    .parseList(await h.cli(['list', '--project', started.project], { url: server.ref.url }))
    .filter((r) => r.id === started.captureId);
  const index = h.parseIndex(await h.cli(['index', started.captureId], { url: server.ref.url }));
  t.check(
    'the capture begun after the upgrade records and uploads normally',
    stopped.state.pending === 0 &&
      stopped.state.uploaded === stopped.state.entries &&
      listedOnServer.length === 1 &&
      !listedOnServer[0].recording &&
      listedOnServer[0].requests === stopped.state.uploaded &&
      withToken(index, tokE).length === 2,
    `Stop ${json(pick(stopped.state))}; cli list ${json(listedOnServer)}; ${withToken(index, tokE).length} rows with the token`,
  );
  const leaked = [];
  for (const file of Object.keys(await snapshot(serverDir)))
    if ((await readFile(join(serverDir, 'captures', file), 'utf8')).includes(tokB)) leaked.push(file);
  const oldRows = await h.serverIndex({ url: server.ref.url, captureId: cap, project: P });
  const pickedDir = pickProjectAfterStop ? join(serverDir, 'captures', pickProjectAfterStop, cap) : null;
  t.check(
    `the ${RELEASE_VERSION} entries reached the server under no project, and the old capture keeps only its first part`,
    leaked.length === 0 &&
      oldRows.length === a.pushedUp.uploaded &&
      withToken(oldRows, tokA).length === 2 &&
      !(pickedDir && (await exists(pickedDir))),
    `files mentioning them: ${leaked.join(', ') || 'none'}; ` +
      `${cap} has ${oldRows.length} rows${pickedDir ? `; captures/${pickProjectAfterStop}/${cap} ${(await exists(pickedDir)) ? 'EXISTS' : 'absent'}` : ''}`,
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
  await c.close();
  await server.ref.stop();
}

async function caseB(t, site) {
  t.section('B');
  const serverDir = await h.newDir('server-B');
  const server = serverAt(serverDir);
  const ref = await server.up();
  const proxy = await h.startIngestProxy({ target: ref.url });
  proxy.phase = RELEASE_VERSION;
  const profileDir = await h.newProfileDir('B');
  const oldVersion = await putRelease();
  const old = await h.launchChrome({ extension: D, profileDir, keepProfile: true });
  const { ext, browser } = old;
  t.check(
    `release ${RELEASE_VERSION} loads from D`,
    oldVersion === RELEASE_VERSION && (await ext.manifestVersion()) === RELEASE_VERSION && (await runsD(ext)),
    `id ${old.extensionId}`,
  );
  await ext.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: P, bodies: 'text', excludeUrls: [] });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  const cap = (await ext.startCapture({ label: 'upgrade-B', project: P })).state.captureId;
  await ext.waitForAttached([tabId]);
  const stamp = h.token('upb');
  const tok = (x) => `${stamp}-${x}`;

  await load(page, site, tok('a'));
  await ext.waitForEntries(3);
  const push1 = await ext.pushNow();
  await load(page, site, tok('b'));
  await ext.waitForEntries(6);
  const push2 = await ext.pushNow();
  await load(page, site, tok('c'));
  await ext.waitForEntries(9);
  const { live: beforeClose } = await ext.waitForPersisted();
  const queuedBefore = await ext.queuedEntries();
  t.check(
    `${RELEASE_VERSION} has uploaded two chunks and holds a third part when Chrome closes`,
    beforeClose.recording &&
      push1.seq === 1 &&
      push2.seq === 2 &&
      beforeClose.seq === 2 &&
      beforeClose.uploaded === 6 &&
      beforeClose.pending === 3 &&
      withToken(queuedBefore, tok('c')).length === 2,
    `${cap}: ${json(pick(beforeClose))}`,
  );
  t.note(`${RELEASE_VERSION} keeps no chunk seq in IndexedDB: meta seq ${json((await ext.queueCounts()).seq)}, state seq ${beforeClose.seq}`);
  // Changed while 1.0.0 records. It saved no settings for the capture, so
  // the upgraded worker resumes with these.
  await ext.setSettings({ bodies: 'none', excludeUrls: [SKIP] });
  const settingsAtClose = await ext.getSettings(null);
  const filesBefore = await snapshot(serverDir);
  const chunkDir = join(serverDir, 'captures', P, cap, 'chunks');
  const chunksBefore = (await readdir(chunkDir)).sort();
  const metaBefore = JSON.parse(await readFile(join(serverDir, 'captures', P, cap, 'meta.json'), 'utf8'));
  await old.close();

  const newVersion = await putCandidate();
  proxy.phase = h.EXTENSION_VERSION;
  let restored = null;
  const c = await relaunch(profileDir, old.extensionId, {
    // A tab open when the upgraded extension starts, as after a session restore.
    beforeInstall: async (b) => {
      restored = await h.openPage(b, site.url('/blank'));
    },
  });
  t.check(
    'launched again on the same profile, D now holds this checkout and the worker runs it',
    newVersion === h.EXTENSION_VERSION &&
      c.extensionId === old.extensionId &&
      (await c.ext.manifestVersion()) === h.EXTENSION_VERSION &&
      (await runsD(c.ext)),
    `id ${c.extensionId === old.extensionId ? 'the same' : 'DIFFERENT'}; old registration ${json(c.unregistered)}`,
  );
  const resumed = await c.ext.waitForState((s) => s.recording && s.captureId === cap, { what: `the ${RELEASE_VERSION} capture resumed` });
  const restoredTab = await c.ext.tabIdOf(restored);
  await c.ext.waitForAttached([restoredTab]);
  t.check(
    'the capture resumes with its id, project, counters and queue, and the open tab is attached',
    resumed.project === P &&
      resumed.label === 'upgrade-B' &&
      resumed.entries === beforeClose.entries &&
      resumed.uploaded === beforeClose.uploaded &&
      resumed.seq === 2 &&
      resumed.pending === beforeClose.pending,
    json(pick(resumed)),
  );
  // The settings at the relaunch, as the extension reads them, pinned: the
  // two body settings of 1.0.0 read as the record they make.
  const expected = {
    ...Object.fromEntries(PINNED_SETTINGS.map((k) => [k, settingsAtClose[k] ?? DEFAULTS[k]])),
    record: recordOf(settingsAtClose),
    // What Chrome hands over of request bodies, and the record keeps of frames, as loadConfig() derives them.
    maxPostBytes: POST_LIMIT,
    wsFrameBytes: frameCeiling(recordOf(settingsAtClose)),
    // Begun before page sites could be chosen: every site, as it recorded.
    pages: 'all',
  };
  const pinned = (await c.ext.recorderState()).settings;
  const migrated = (await c.ext.getSettings(['record'])).record;
  t.check(
    'it resumes with the settings current at the relaunch, and pins them',
    h.canonical(pinned) === h.canonical(expected) &&
      pinned.bodies === 'none' &&
      pinned.record?.preset === 'custom' &&
      pinned.record.bodies === 'none' &&
      json(pinned.excludeUrls) === json([SKIP]),
    `pinned ${json(pinned)}`,
  );
  t.check(
    "the settings of 1.0.0 are saved as the record they make, every page stream off",
    h.canonical(migrated) === h.canonical(expected.record) && migrated.actions === false,
    `record ${json(migrated)}`,
  );
  const policy = (await c.ext.status()).policy;
  t.check(
    'the capture 1.0.0 began is given no policy: it recorded part of it with settings it did not keep',
    policy === null,
    `policy ${json(policy)}`,
  );
  const popup = await c.ext.waitForPopup((p) => p.recording && p.entries === resumed.entries, { what: 'the popup recording after the upgrade' });
  t.check(
    'the popup shows the resumed capture',
    popup.title === 'Recording: upgrade-B' && popup.projectDisabled && popup.pending === resumed.pending,
    `"${popup.title}", ${popup.entries} / ${popup.uploaded} / ${popup.pending}`,
  );

  // Recorded under the new settings: the excluded URL is left out, bodies are
  // not kept. The excluded request is fetched by a page rather than opened in
  // the tab, which would add the favicon request Chrome makes for a document
  // that is not HTML.
  await load(restored, site, tok('d'));
  await restored.evaluate((url) => fetch(url).then((r) => r.text()), `/json?bytes=300&token=${SKIP}-d`);
  await c.ext.waitForEntries(resumed.entries + 3);
  const push3 = await c.ext.pushNow();
  const metaSeq = (await c.ext.queueCounts()).seq;
  t.check(
    "Push now after the upgrade uploads 1.0.0's queued part and the new one under the next seq",
    push3.pending === 0 && push3.seq >= 3 && push3.uploaded === push3.entries && push3.lastError === null && metaSeq === push3.seq,
    `${json(pick(push3))}; IndexedDB meta seq ${metaSeq}`,
  );

  // A later worker restart keeps what it resumed with, not the Settings of
  // the moment: the record, which a capture records with, as saving it
  // writes it with its legacy mirror, back to Network only.
  await c.ext.setSettings({ record: presetRecord('network'), ...legacyMirror(presetRecord('network')), excludeUrls: [] });
  await c.ext.closePopup();
  await c.ext.waitForPersisted();
  const restart = await c.ext.restartWorker();
  const again = await c.ext.waitForState((s) => s.recording && s.captureId === cap, { what: 'the capture resumed after the restart' });
  const pinnedAgain = (await c.ext.recorderState()).settings;
  t.check(
    'a later worker restart keeps the pinned settings',
    h.canonical(pinnedAgain) === h.canonical(expected) && again.seq === push3.seq && again.entries === push3.entries,
    `restart ${json({ wokenBy: restart.wokenBy, ms: restart.ms })}; ${json(pick(again))}; bodies ${pinnedAgain?.bodies}`,
  );
  await c.ext.waitForAttached([restoredTab]);
  await load(restored, site, tok('e'));
  await restored.evaluate((url) => fetch(url).then((r) => r.text()), `/json?bytes=300&token=${SKIP}-e`);
  await c.ext.waitForEntries(again.entries + 3);
  const stopped = await c.ext.stopCapture();
  t.check(
    'Stop uploads the rest, and every count agrees',
    stopped.state.pending === 0 &&
      stopped.state.uploaded === stopped.state.entries &&
      stopped.state.seq > push3.seq &&
      stopped.state.lastError === null,
    json(pick(stopped.state)),
  );

  // --- the server's copy ---------------------------------------------------------
  const chunksAfter = (await readdir(chunkDir)).sort();
  const filesAfter = await snapshot(serverDir);
  const kept = chunksBefore.every((f) => filesBefore[`${P}/${cap}/chunks/${f}`] === filesAfter[`${P}/${cap}/chunks/${f}`]);
  const expectedFiles = Array.from({ length: stopped.state.seq }, (_, i) => `${String(i + 1).padStart(6, '0')}.json`);
  t.check(
    `chunk files continue the numbering, and ${RELEASE_VERSION}'s are untouched`,
    json(chunksAfter) === json(expectedFiles) && json(chunksBefore) === json(expectedFiles.slice(0, 2)) && kept,
    `before ${chunksBefore.join(',')}; after ${chunksAfter.join(',')}; byte-identical ${kept}`,
  );
  const ops = proxy.rows.filter((r) => r.captureId === cap);
  const chunkOps = ops.filter((r) => r.op === 'chunk');
  const seqs = chunkOps.map((r) => r.seq);
  const allSeqs = Array.from({ length: stopped.state.seq }, (_, i) => i + 1);
  t.check(
    `no chunk is sent twice, and this version continues where ${RELEASE_VERSION} stopped`,
    json(seqs) === json(allSeqs) &&
      chunkOps.every((r) => r.status === 200 && r.project === P) &&
      json(chunkOps.filter((r) => r.phase === RELEASE_VERSION).map((r) => r.seq)) === json([1, 2]) &&
      json(chunkOps.filter((r) => r.phase === h.EXTENSION_VERSION).map((r) => r.seq)) === json(allSeqs.slice(2)),
    json(chunkOps.map((r) => ({ seq: r.seq, by: r.phase, entries: r.entries, status: r.status }))),
  );
  const starts = ops.filter((r) => r.op === 'start');
  const finishes = ops.filter((r) => r.op === 'finish');
  const meta = JSON.parse(await readFile(join(serverDir, 'captures', P, cap, 'meta.json'), 'utf8'));
  t.check(
    'the resume sends no second start, and the capture finishes with every request',
    starts.length === 1 &&
      starts[0].phase === RELEASE_VERSION &&
      finishes.length === 1 &&
      meta.status === 'finished' &&
      meta.startedAt === metaBefore.startedAt &&
      meta.entries === stopped.state.uploaded &&
      meta.chunks === stopped.state.seq,
    `ops ${json(ops.map((r) => `${r.op}${r.seq ? ` ${r.seq}` : ''} (${r.phase})`))}; ` +
      `meta ${json({ status: meta.status, entries: meta.entries, chunks: meta.chunks })}`,
  );
  const har = await h.cliGetHar(cap, { url: server.ref.url });
  const entries = har.log.entries;
  const rowsOf = (x) => entries.filter((e) => e.request.url.includes(`token=${tok(x)}`));
  const withBody = (x) => rowsOf(x).filter((e) => typeof e.response.content.text === 'string' && e.response.content.text.length > 0).length;
  const bodiless = (x) =>
    rowsOf(x).filter((e) => e.response.content.text === undefined && !e.response.content._bodyUnavailable && !e.response.content._bodySkipped).length;
  const echoes = entries.filter((e) => e.request.url.endsWith('/api/echo'));
  const others = entries.filter(
    (e) => !['a', 'b', 'c', 'd', 'e'].some((x) => e.request.url.includes(tok(x))) && !e.request.url.endsWith('/api/echo'),
  );
  t.check(
    `the HAR holds every part once; ${RELEASE_VERSION}'s parts keep their bodies, the resumed parts follow the settings at the relaunch`,
    entries.length === 15 &&
      stopped.state.uploaded === 15 &&
      echoes.length === 5 &&
      ['a', 'b', 'c', 'd', 'e'].every((x) => rowsOf(x).length === 2) &&
      ['a', 'b', 'c'].every((x) => withBody(x) === 2) &&
      ['d', 'e'].every((x) => bodiless(x) === 2),
    `${entries.length} entries, ${echoes.length} POSTs; ` +
      `per part rows/with body: ${['a', 'b', 'c', 'd', 'e'].map((x) => `${x} ${rowsOf(x).length}/${withBody(x)}`).join(', ')}` +
      (others.length || echoes.length !== 5
        ? `; other entries ${json(others.map((e) => ({ url: e.request.url, type: e._resourceType, status: e.response.status, error: e._error })))}` +
          `, POSTs started ${json(echoes.map((e) => e.startedDateTime))}`
        : ''),
  );
  const listed = h.parseList(await h.cli(['list'], { url: server.ref.url })).filter((r) => r.id === cap);
  t.check(
    'cli list shows the capture once, finished, with every request',
    listed.length === 1 && listed[0].project === P && !listed[0].recording && listed[0].requests === stopped.state.uploaded,
    json(listed),
  );
  t.check('the worker logged no failure', c.ext.warnings().length === 0, c.ext.warnings().join(' | ') || 'none');
  await c.close();
}

await h.scenario('upgrade-from-1.0.0', async (t) => {
  const site = await h.startFixtureSite();
  await caseA(t, site, 'A1', { steps: ['start', 'push', 'save', 'discard'] });
  await caseA(t, site, 'A2', { pickProjectAfterStop: P_PICKED, steps: ['push', 'save', 'start', 'discard'] });
  await caseA(t, site, 'A3', { pickProjectAfterStop: P_PICKED, steps: ['push', 'save', 'discard', 'start'] });
  await caseB(t, site);
});
