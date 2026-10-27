// Page activity from the debugger: with Actions switched on in the popup, a
// walkthrough of the fixture site's activity page records its navigations,
// dialogs, a popup tab and a Mark as events, a page Chrome is asked to
// prerender is no navigation before it is shown, and a worker restart and an
// extension reload record themselves, all of which reach the reference
// server and read back through view=events, the CLI and the HAR download.
//
//   node test/e2e/scenarios/page-events.mjs
//
// The page is open before Start, so it is navigate how existing, and every
// later step waits for the event it makes before the next.

import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
/** What the password prompt is answered with: nowhere in what is recorded. */
const SECRET_ANSWER = `pw-${Date.now().toString(36)}-answer`;

await h.scenario('page-events', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('act');
  const activity = site.url(`/activity?token=${token}`);
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const page = await h.openPage(browser, activity);
  await ready(page);
  const tabId = await ext.tabIdOf(page);
  // Every dialog the page opens is answered here, as a person would: at
  // once, or once `until` resolves; `shown` is called when it opens.
  const answers = [];
  page.on('dialog', async (dialog) => {
    const answer = answers.shift() ?? { accept: true };
    answer.shown?.(dialog.type());
    if (answer.until) await answer.until;
    await (answer.accept ? dialog.accept(answer.text) : dialog.dismiss());
  });

  // --- Actions, chosen in the popup -------------------------------------------
  const record = await ext.chooseRecording({ actions: true });
  const idle = await ext.waitForPopup((p) => p.pages !== null, { what: 'the Pages line' });
  t.check(
    'Actions is a switch under Streams, and switched on over Network only it makes the Record choice Light',
    record.actions === true && record.preset === 'light' && idle.record.preset === 'light' && idle.record.actions === true && idle.record.presets.includes('light'),
    JSON.stringify({ record, popup: idle.record }),
  );
  t.check(
    "with Actions on, the popup proposes the active tab's site for page activity, which can be changed",
    idle.pages?.text === 'blog.example.test' && idle.pages.change === true && idle.pages.editing === false,
    JSON.stringify(idle.pages),
  );

  const started = await ext.startCapture({ label: 'page events', project: PROJECT });
  const { captureId } = started.state;
  await ext.waitForAttached([tabId]);
  const policy = started.state.policy;
  t.check(
    "the policy pins actions on the site the popup proposed, and the server keeps events",
    policy?.actions === true && h.canonical(policy.pages) === h.canonical(['blog.example.test']) && policy.preset === 'light' && !policy.off && policy.server?.events === true,
    JSON.stringify(policy),
  );
  // Once the popup's refresh has shown the pinned policy, after Start's answer.
  const during = await ext.waitForPopup((p) => p.mark && p.events !== null && p.record.disabled, { what: 'Mark, the events counter and the pinned switches' });
  t.check(
    'while recording the popup counts events and offers Mark, and the switches and the Pages line show the pinned policy',
    during.record.disabled && during.record.actions === true && during.pageNote === null && during.pages?.text === 'blog.example.test' && during.pages.change === false,
    JSON.stringify({ record: during.record, events: during.events, pageNote: during.pageNote, pages: during.pages }),
  );

  const wait = (match, what) => ext.waitForEvent(match, { server: ref, project: PROJECT, what });
  const session = await wait((e) => e.kind === 'session', 'the session event');
  const existing = await wait((e) => e.kind === 'navigate' && e.how === 'existing' && e.tab === tabId, 'the page open at Start');
  t.check(
    'a tab open at Start is navigate how existing, with its URL and title',
    existing.url === activity && existing.title === `Activity ${token}` && existing.top === true,
    JSON.stringify(existing),
  );

  // --- navigations ---------------------------------------------------------------
  await Promise.all([page.waitForNavigation(), page.click('#next')]);
  await ready(page);
  const viaLink = await wait((e) => e.kind === 'navigate' && e.how === 'load' && e.url?.endsWith(`/activity-next?token=${token}`), 'the link');

  await page.goBack();
  await ready(page);
  const back = await wait((e) => e.kind === 'navigate' && e.t > viaLink.t && e.url === activity, 'the way back');

  await Promise.all([page.waitForNavigation(), page.click('#send')]);
  await ready(page);
  const viaForm = await wait((e) => e.kind === 'navigate' && e.how === 'load' && e.url?.includes('posted=1'), 'the form');
  // The click that sent it, on the page the way back showed: its agent's port went as the page left.
  const sentFromBack = (await ext.capturedEvents({ server: ref, project: PROJECT })).find((e) => e.kind === 'click' && e.name === 'Send' && e.t > back.t);

  // Typed into the address bar, as it were: the browser's own navigation.
  await page.goto(activity);
  await ready(page);
  const typed = await wait((e) => e.kind === 'navigate' && e.how === 'load' && e.t > viaForm.t && e.url === activity, 'the browser navigation');

  await page.click('#push');
  const pushed = await wait((e) => e.kind === 'navigate' && e.how === 'same-document' && e.url?.includes('/activity/route'), 'the pushState route');
  await page.click('#hash');
  const fragment = await wait((e) => e.kind === 'navigate' && e.how === 'same-document' && e.url?.endsWith('#section-2'), 'the fragment');

  // --- dialogs ---------------------------------------------------------------------
  answers.push({ accept: true }, { accept: false }, { accept: true, text: `Spring update ${token}` }, { accept: true, text: SECRET_ANSWER });
  await page.click('#alert');
  await page.click('#confirm');
  await page.click('#prompt');
  await page.click('#password');
  await page.waitForFunction(() => document.body.dataset.password === 'true', { polling: 50, timeout: 10_000 });
  const passwordDialog = await wait((e) => e.kind === 'dialog' && e.message?.startsWith('Enter your password'), 'the password prompt');

  // --- a tab the page opens, and Mark -----------------------------------------------
  const popupTarget = browser.waitForTarget((target) => target.url().includes(`/activity-popup?token=${token}`), { timeout: 15_000 });
  await page.click('#open');
  const popupPage = await (await popupTarget).page();
  await ready(popupPage);
  const opened = await wait((e) => e.kind === 'tab' && e.what === 'opened', 'the popup opened');
  await popupPage.close();
  const closed = await wait((e) => e.kind === 'tab' && e.what === 'closed' && e.tab === opened.tab, 'the popup closed');
  const marked = await ext.mark('the save took too long');
  const mark = await wait((e) => e.kind === 'mark', 'the mark');
  t.check('Mark answers without an error', marked.error === null, JSON.stringify(marked.error));

  // --- a page Chrome is asked to prerender -------------------------------------------
  // Speculation rules ask Chrome to prerender the page #ahead links to. Chrome
  // turns that down in a tab being recorded (docs/extension.md, Limitations)
  // and loads the page when the link is followed. Should it prerender,
  // nothing of the page may be a navigation before it is shown, and its
  // showing is navigate how prerender.
  const aheadUrl = site.url(`/activity-next?token=${token}&ahead=1`);
  await page.goto(site.url(`/activity-ahead?token=${token}`));
  await ready(page);
  // Unrecorded, Chrome starts the prerender as it reads the rules; the wait
  // gives a recorded tab the same chance, and more.
  const prerendered = await site
    .waitFor((r) => r.path === `/activity-next?token=${token}&ahead=1` && /prerender/.test(r.headers['sec-purpose'] ?? ''), { timeout: 3000, what: 'a prerender' })
    .catch(() => null);
  const beforeShown = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'navigate' && e.url === aheadUrl);
  await Promise.all([page.waitForNavigation(), page.click('#ahead')]);
  await ready(page);
  const ahead = await wait((e) => e.kind === 'navigate' && e.url === aheadUrl, 'the page the speculation rules named');

  // --- a worker restart ----------------------------------------------------------------
  await ext.closePopup();
  await ext.waitForPersisted();
  const beforeRestart = (await ext.status()).events;
  const restart = await ext.restartWorker();
  t.log(`worker restarted (${JSON.stringify(restart)})`);
  const resumed = await wait((e) => e.kind === 'session' && e.resumed === true, 'the resumed session');
  const gap = await wait((e) => e.kind === 'gap', 'the gap of the restart');

  // --- an extension reload ---------------------------------------------------------------
  // As an update does: Chrome detaches every tab, closes the extension's
  // pages and clears its session storage, which tells the new worker that
  // this is no worker restart. The capture resumes, and goes on recording.
  await ext.waitForPersisted();
  const reload = await ext.reloadExtension();
  t.log(`extension reloaded (${JSON.stringify(reload)})`);
  const reloadedSession = await wait((e) => e.kind === 'session' && e.resumed === true && e.boot !== resumed.boot, 'the session after the reload');
  const reloadGap = await wait((e) => e.kind === 'gap' && e.reason === 'extension-reloaded', 'the gap of the reload');
  await ext.waitForAttached([tabId]);
  await page.goto(activity);
  await ready(page);
  const afterReload = await wait((e) => e.kind === 'navigate' && e.how === 'load' && e.t > reloadGap.t && e.url === activity, 'a navigation after the reload');

  // --- the prompt to leave a page, and Stop while a dialog is open ---------------------
  // A page that asks before it is left, as an editor with unsaved changes
  // does: the click on its link gives it the user activation Chrome wants
  // before it shows the prompt, which is accepted.
  await page.goto(site.url(`/activity-leave?token=${token}`));
  await ready(page);
  answers.push({ accept: true });
  await Promise.all([page.waitForNavigation(), page.click('#away')]);
  await ready(page);
  const leftUrl = site.url(`/activity-next?token=${token}&left=1`);
  const leave = await wait((e) => e.kind === 'dialog' && e.dialog === 'beforeunload', 'the prompt to leave');
  const left = await wait((e) => e.kind === 'navigate' && e.url === leftUrl, 'the page it left for');
  await page.goto(activity);
  await ready(page);
  await wait((e) => e.kind === 'navigate' && e.t > left.t && e.url === activity, 'the way back to the activity page');
  // A confirm() still open when Stop is clicked: the popup is opened first,
  // as the toolbar's would be over the dialog, and the dialog answered only
  // once Stop is done.
  await ext.openPopup();
  let showed;
  let release;
  const dialogShown = new Promise((resolve) => (showed = resolve));
  answers.push({ accept: true, shown: showed, until: new Promise((resolve) => (release = resolve)) });
  // The click returns once the dialog is closed.
  const clicking = page.click('#confirm').catch((err) => err);
  const shownType = await dialogShown;
  // Chrome tells the worker of the dialog as it tells puppeteer: the window
  // gives that event time to arrive.
  await h.observationWindow(500);

  const stopped = await ext.stopCapture();
  release();
  const clicked = await clicking;
  t.check('the confirm() open at Stop was shown, and is answered after it', shownType === 'confirm' && !(clicked instanceof Error), String(clicked ?? shownType));
  const popupAfter = await ext.readPopup();
  const queue = await ext.queueCounts();
  const index = await h.serverIndex({ url: ref.url, captureId, project: PROJECT });
  const json = JSON.parse(await h.cli(['events', captureId, '--project', PROJECT, '--format', 'json'], { url: ref.url }));
  const text = await h.cli(['events', captureId, '--project', PROJECT, '--kind', 'navigate'], { url: ref.url });
  const dialogText = await h.cli(['events', captureId, '--project', PROJECT, '--kind', 'dialog'], { url: ref.url });
  const sessionWhole = JSON.parse(await h.cli(['event', captureId, `e${json.events.find((e) => e.id === session.id).n}`, '--project', PROJECT], { url: ref.url }));
  const listed = h.parseList(await h.cli(['list', '--project', PROJECT], { url: ref.url })).find((r) => r.id === captureId);
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const events = json.events;
  const docRow = (match) => index.find((r) => match(r.url ?? ''));

  // --- what was recorded --------------------------------------------------------------
  t.check(
    'the session event comes first, with the pinned policy in its detail',
    events[0]?.kind === 'session' && events[0].id === session.id && h.canonical(sessionWhole.detail?.policy) === h.canonical(har.log._capture.policy),
    JSON.stringify({ first: events[0], detail: sessionWhole.detail }),
  );
  const linkDoc = docRow((u) => u.endsWith(`/activity-next?token=${token}`));
  t.check(
    'a link is navigate how load, cause anchorClick, with its title, its document request and its page',
    viaLink.cause === 'anchorClick' && viaLink.title === `Next ${token}` && viaLink.req === linkDoc?.req && viaLink.page === linkDoc?.page && viaLink.frame === linkDoc?.frame,
    JSON.stringify({ viaLink, linkDoc }),
  );
  t.check(
    "Chrome's navigation type is recorded where it says one",
    viaLink.type === 'differentDocument' && typed.type === 'differentDocument',
    JSON.stringify({ link: viaLink.type, typed: typed.type }),
  );
  const formDocs = index.filter((r) => r.url?.includes('/activity-post') || r.url?.includes('posted=1'));
  t.check(
    'a form that posts and is redirected is navigate how load, cause formSubmissionPost, naming the request its hops share',
    viaForm.cause === 'formSubmissionPost' && viaForm.title === `Next ${token}` && formDocs.length === 2 && formDocs.every((r) => r.req === viaForm.req),
    JSON.stringify({ viaForm, formDocs }),
  );
  t.check('a navigation the browser makes itself has no cause', typed.cause === undefined && typed.title === `Activity ${token}`, JSON.stringify(typed));
  if (back.how === 'back-forward') {
    t.check('the way back, from the back/forward cache, is navigate how back-forward, with its title', back.title === `Activity ${token}` && back.req === undefined, JSON.stringify(back));
    t.check(
      'a click on a page shown again from the back/forward cache is recorded: its agent opened another port, as Chrome closed the one it held',
      sentFromBack?.url === activity && sentFromBack.page === back.page,
      JSON.stringify(sentFromBack ?? null),
    );
  } else {
    t.limitation(
      'the way back is from the back/forward cache',
      false,
      `Chrome loaded the page again (how ${back.how}, type ${back.type}), so it was recorded as a load: ${JSON.stringify(back)}`,
    );
  }
  t.check(
    'a pushState route is navigate how same-document, type historyApi, with the title the page set',
    pushed.type === 'historyApi' && pushed.title === `Route ${token}` && pushed.frame === typed.frame,
    JSON.stringify(pushed),
  );
  t.check('a fragment is navigate how same-document, type fragment', fragment.type === 'fragment', JSON.stringify(fragment));

  const dialogs = events.filter((e) => e.kind === 'dialog');
  t.check(
    'dialogs are recorded as they were answered: alert, confirm cancelled, prompt with its answer',
    h.canonical(dialogs.slice(0, 3).map((d) => [d.dialog, d.result ?? false, d.value ?? null])) ===
      h.canonical([['alert', true, null], ['confirm', false, null], ['prompt', true, `Spring update ${token}`]]),
    JSON.stringify(dialogs),
  );
  const passwordWhole = JSON.parse(await h.cli(['event', captureId, String(json.events.find((e) => e.id === passwordDialog.id).n), '--project', PROJECT], { url: ref.url }));
  const stored = await ext.storedText();
  const anywhere = [JSON.stringify(har), stored, text, dialogText].filter((s) => s.includes(SECRET_ANSWER)).length;
  t.check(
    'the answer to a prompt that asks for a password is masked, and is nowhere in the extension or on the server',
    h.canonical(passwordWhole.value) === h.canonical({ masked: 'password' }) && anywhere === 0,
    JSON.stringify({ value: passwordWhole.value, places: anywhere }),
  );

  const activated = events.find((e) => e.kind === 'tab' && e.what === 'activated' && e.tab === opened.tab);
  // Chrome creates a tab window.open() opens with no URL yet, and its first
  // navigation can come before the attach: its closing names the URL it showed.
  t.check(
    'a tab the page opens is reported opened, by the tab that opened it, and closed, with the URL it showed',
    opened.opener === tabId && opened.recorded === true && (opened.url ?? closed.url) === closed.url && closed.url === site.url(`/activity-popup?token=${token}`),
    JSON.stringify({ opened, closed }),
  );
  t.log(`the popup tab's activation: ${JSON.stringify(activated ?? null)}`);
  t.check(
    'Mark marks the tab the popup was opened over, with its note',
    mark.tab === tabId && mark.text === 'the save took too long' && mark.url === site.url(`/activity/route?token=${token}#section-2`),
    JSON.stringify(mark),
  );

  t.check(
    'nothing of a page Chrome is asked to prerender is a navigation before it is shown',
    beforeShown.length === 0,
    JSON.stringify(beforeShown),
  );
  const aheadDoc = docRow((u) => u === aheadUrl);
  t.limitation(
    'Chrome does not prerender in a tab that is being recorded',
    !prerendered,
    prerendered ? `prerendered (Sec-Purpose: ${prerendered.headers['sec-purpose']}): ${JSON.stringify(ahead)}` : `no prerender within 3 s: ${JSON.stringify(ahead)}`,
  );
  if (prerendered) {
    t.check('a prerendered page shown is navigate how prerender, naming its document request', ahead.how === 'prerender' && ahead.req === aheadDoc?.req, JSON.stringify({ ahead, aheadDoc }));
  } else {
    t.check(
      'not prerendered, the page is navigate how load, cause anchorClick, when the link is followed',
      ahead.how === 'load' && ahead.cause === 'anchorClick' && ahead.req === aheadDoc?.req && ahead.title === `Next ${token}`,
      JSON.stringify({ ahead, aheadDoc }),
    );
  }

  t.check(
    'a worker restart records a resumed session and a gap since the old worker was last alive',
    resumed.boot !== session.boot &&
      gap.reason === 'worker-restart' &&
      typeof gap.since === 'number' &&
      gap.since <= gap.t &&
      gap.since >= Date.parse(har.log._capture.startedAt),
    JSON.stringify({ resumed, gap }),
  );

  const existingByTab = {};
  for (const e of events) if (e.kind === 'navigate' && e.how === 'existing') existingByTab[e.tab] = (existingByTab[e.tab] ?? 0) + 1;
  t.check(
    'each tab open at Start is navigate how existing once, not again after the worker restart or the reload',
    existingByTab[tabId] === 1 && Object.values(existingByTab).every((n) => n === 1),
    JSON.stringify(existingByTab),
  );
  t.check(
    'an extension reload records a resumed session of its own and an extension-reloaded gap, and recording goes on',
    reloadedSession.boot !== session.boot &&
      reloadGap.id.startsWith(`${reloadedSession.boot}.`) &&
      typeof reloadGap.since === 'number' &&
      reloadGap.since >= gap.t &&
      reloadGap.since <= reloadGap.t &&
      afterReload.id.startsWith(`${reloadedSession.boot}.`) &&
      afterReload.title === `Activity ${token}`,
    JSON.stringify({ reloadedSession, reloadGap, afterReload }),
  );

  t.check(
    'the prompt to leave a page is dialog beforeunload, accepted, before the page it left for',
    leave.result === true && !leave.open && leave.url === site.url(`/activity-leave?token=${token}`) && leave.t <= left.t,
    JSON.stringify({ leave, left }),
  );
  const deletes = events.filter((e) => e.kind === 'dialog' && e.message === `Delete ${token}?`);
  t.check(
    'a confirm() still open at Stop is recorded at Stop, as open, and its answer after Stop is not',
    deletes.length === 2 &&
      deletes[0].open === undefined &&
      deletes[1].open === true &&
      deletes[1].result === undefined &&
      deletes[1].t >= left.t &&
      events.at(-1).id === deletes[1].id,
    JSON.stringify({ deletes, last: events.at(-1) }),
  );

  // --- what reached the server -------------------------------------------------------------
  const ids = new Set(events.map((e) => e.id));
  const bytes = (e) => Buffer.byteLength(JSON.stringify(e));
  t.check(
    'every event reached the server once, in the order recorded, and none is left in the browser',
    ids.size === events.length && json.count === events.length && events.every((e, i) => e.n === i) && queue.events === 0,
    `${events.length} events, ${ids.size} ids, count ${json.count}, queued ${queue.events}`,
  );
  t.check('every row is within 2,048 bytes', events.every((e) => bytes(e) <= 2048), String(Math.max(...events.map(bytes))));
  t.check(
    "the finish counted them: list gives the number, the download's log._events has them all, and so did the popup",
    listed?.events === events.length &&
      har.log._events?.length === events.length &&
      har.log.entries.length === index.length &&
      stopped.state.events === events.length &&
      popupAfter.events === events.length &&
      beforeRestart < events.length,
    JSON.stringify({ listed: listed?.events, har: har.log._events?.length, state: stopped.state.events, popup: popupAfter.events, beforeRestart }),
  );
  t.check(
    'events reads them back: one line each, in order',
    text.split('\n')[0] === `${events.filter((e) => e.kind === 'navigate').length} of ${events.length} events (navigate)` &&
      text.includes(`"Next ${token}"  (load, cause formSubmissionPost)`),
    text.split('\n').slice(0, 4).join(' | '),
  );
  const passwordLine = dialogText.split('\n').find((line) => line.includes(`"Enter your password for ${token}"`)) ?? '';
  t.check(
    'events prints the masked answer of the password prompt as such, and never the answer',
    dialogText.split('\n')[0] === `${dialogs.length} of ${events.length} events (dialog)` &&
      passwordLine.endsWith('= <masked password>') &&
      !dialogText.includes(SECRET_ANSWER),
    passwordLine || dialogText.split('\n').slice(0, 8).join(' | '),
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
