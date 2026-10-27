// The web UI's capture view in real Chrome, on a capture the extension
// recorded to the application: the Timeline tab, its event panel and the
// Requests tab, against what the CLI prints of the same capture, and what a
// hostile page wrote shown only as text.
//
//   node test/e2e/scenarios/web-timeline.mjs
//
// It needs the application built (`npm run build`), as CI builds it before
// the browser tests: the reference server's /captures page has no Timeline.
//
// On the fixture site's /hostile page, which writes HTML, a script and
// terminal escapes into its title, heading, a button's name, a form, a
// field's label and name, a request's query and a WebSocket frame, a person
// records with Standard (Actions and Outlines): clicks Go (a GraphQL
// SearchPosts and a fetch), types HTML into the note, which the page saves,
// opens a socket that sends a frame and is closed, and marks a moment with
// HTML in the note. While it records, before the socket is closed and the
// moment marked, the web UI is opened on the capture, the socket open in
// Requests; a Refresh then shows the socket with the segment its close
// filed, and brings the Timeline to what `netcapture timeline --limit 0`
// prints of it, no event twice, having asked only for the events after
// the last it had. A
// second capture records a page with Network only.
//
// Then, in a tab of the same browser, the web UI, unlocked: the first
// capture opens on its Timeline, whose lines and summary are those of
// `netcapture timeline --limit 0`, navigations dividing it and the mark
// highlighted; the click's panel shows its target's descriptor, escaped, the
// requests after it, and the outline after it as `netcapture outline`
// prints it; the note's panel its value and the request it was sent in. A
// panel stays open as it was, with no read made again, while a filter
// moves its line and through a Refresh that brings nothing new. The
// Requests tab has the op column, and the socket's handshake and segment as
// one row, which opens as one entry. The second capture opens on Requests.
// Nothing the page wrote ran, became an element, or reached the screen as an
// escape or a reversing character; the page saw no violation of its
// Content-Security-Policy, which refuses a script injected without its
// nonce.
//
// Then, each in a tab of its own, the web UI against a server that fails in
// a way the protocol allows, answered in the tab's place: a capture whose
// events cannot be read shows its Requests, and its Timeline says why; an
// outline that cannot be read says so in the panel; a capture first read
// with nothing to say it recorded page activity opens on Requests, and
// stays there through the Refresh that says it did; and a server without
// the events views has only Requests, with no Op column.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const LABEL = 'hostile walk';
const PLAIN_LABEL = 'network only walk';
/** What the person types into the note: HTML that would run if it were ever markup. */
const TYPED = `<svg onload="window.__pwned='typed'">`;
/** The mark's note, typed into the popup. */
const MARK = '<b>marked</b> "here"';
/** The ESC and U+202E the page wrote: never on screen as themselves. */
const RAW = ['\u001b', '\u202e'];

await h.scenario('web-timeline', async (t) => {
  if (!existsSync(join(h.REPO, '.next', 'BUILD_ID'))) {
    t.check('the application is built', false, 'run `npm run build` first: this scenario reads the web UI of the application');
    return;
  }
  const app = await h.startApp({ dataDir: await h.newDir('app') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: app.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('wt');
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const counted = (p, name, n = 1) => p.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 15_000 }, name, n);
  const page = await h.openPage(browser, site.url(`/hostile?token=${token}`));
  await ready(page);
  const tabId = await ext.tabIdOf(page);
  t.log(`application ${app.url}, fixture site ${site.origin('blog')}`);

  // --- the web UI, as the scenario opens it -------------------------------------------
  /** The element of `page` that `selector` finds whose text is `text` (or holds it). */
  const findText = async (page, selector, text, { exact = true } = {}) =>
    (
      await page.waitForFunction(
        (sel, want, whole) => [...document.querySelectorAll(sel)].find((el) => (whole ? el.textContent.trim() === want : el.textContent.includes(want))) ?? null,
        { polling: 50, timeout: 15_000 },
        selector,
        text,
        exact,
      )
    ).asElement();
  /** Whether `fn` comes true in `page` within `timeout`. */
  const comes = (page, fn, arg, timeout = 5000) => page.waitForFunction(fn, { polling: 50, timeout }, arg).then(() => true, () => false);
  /**
   * A tab of its own of the web UI, unlocked, at the capture labelled `label`.
   * `answer` may answer one of the page's calls itself, as a server that
   * failed would (null lets it through); `calls` lists every call it made
   * to the API.
   */
  const openUi = async (label, { answer = null } = {}) => {
    const page = await h.openPage(browser);
    const calls = [];
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.startsWith('/api/')) calls.push(req.url());
    });
    if (answer) {
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (req.isInterceptResolutionHandled()) return;
        Promise.resolve(answer(req))
          .then((reply) => (reply ? req.respond(reply) : req.continue()))
          .catch(() => req.continue().catch(() => {}));
      });
    }
    await page.goto(`${app.url}/captures`);
    await page.waitForSelector('form input[type=password]', { timeout: 15_000 });
    await page.type('form input[type=password]', h.SECRET);
    await page.click('form button');
    await (await findText(page, 'button', PROJECT)).click();
    await (await findText(page, 'button', label)).click();
    return { page, calls };
  };
  const failing = (status, error) => ({ status, contentType: 'application/json', body: JSON.stringify({ error }) });
  /** Refresh in `p`, once its reads are answered and what they set has rendered, and anything that would read again has asked. */
  const refreshIn = async (p) => {
    const answered = p.waitForResponse((res) => new URL(res.url()).searchParams.get('view') === 'index', { timeout: 15_000 });
    await (await findText(p, 'button', 'Refresh')).click();
    await answered;
    await p.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Refresh' && !b.disabled), { polling: 50, timeout: 15_000 });
    await h.sleep(500);
  };
  const linesOf = (p) => p.$$eval('[data-timeline] > [role=listitem]', (els) => els.map((el) => el.textContent));
  const run = (...args) => h.cli([...args, '--project', PROJECT], { url: app.url });


  // --- recording ------------------------------------------------------------------
  t.section('recording');
  await ext.chooseRecording({ preset: 'standard' });
  await ext.waitForPopup((p) => p.record?.preset === 'standard' && p.pages !== null, { what: 'Standard shown, with the Pages line' });
  const started = await ext.startCapture({ label: LABEL, project: PROJECT });
  const { captureId, policy } = started.state;
  await ext.waitForAttached([tabId]);
  t.check('the capture records Standard on the hostile page\'s site', policy?.preset === 'standard' && policy.actions === true && policy.outlines === true, JSON.stringify(policy));
  const wait = (match, what) => ext.waitForEvent(match, { server: app, project: PROJECT, what, timeout: 20_000 });
  const load = await wait((e) => e.kind === 'outline' && e.tab === tabId && e.reason === 'load', 'the outline of the page open at Start');
  // A person's pause after the page answered: the agent outlines at most once a second.
  const beat = () => h.sleep(1200);
  await page.click('#go', { delay: 30 });
  await counted(page, 'searched');
  await counted(page, 'fetched');
  const click = await wait((e) => e.kind === 'click' && e.tab === tabId && String(e.name ?? '').startsWith('<script>'), 'the click on Go');
  await wait((e) => e.kind === 'outline' && e.of === click.id, 'the outline after Go');
  await beat();
  await page.click('#note');
  await page.keyboard.type(TYPED);
  await counted(page, 'saved');
  await page.click('h1');
  const typed = await wait((e) => e.kind === 'input' && e.state === 'commit' && e.value === TYPED, 'the note committed');
  await wait((e) => e.kind === 'link' && e.e === typed.id, 'the note linked to the request it was saved in');
  await beat();
  await page.click('#live');
  await counted(page, 'said');
  // The web UI, open on the capture while it records, before the socket
  // closes and the mark: a Refresh then brings what came after.
  await ext.pushNow();
  const live = await openUi(LABEL);
  await live.page.waitForSelector('[data-timeline] > [role=listitem]', { timeout: 15_000 });
  const liveBefore = await linesOf(live.page);
  // Its socket opened in Requests, while only some of its entries are recorded.
  const socketUrl = `/ws?token=${token}-live`;
  await (await findText(live.page, '[role=tab]', 'Requests')).click();
  await (await findText(live.page, '[data-requests] tbody tr', socketUrl, { exact: false })).click();
  await live.page.waitForSelector('[data-panel=entry] pre', { timeout: 15_000 });
  const liveHeadBefore = await live.page.$eval('[data-panel=entry] strong', (el) => el.textContent);
  await page.bringToFront();
  await page.evaluate(() => window.closeLive());
  await counted(page, 'closed');
  await ext.mark(MARK);
  await wait((e) => e.kind === 'mark', 'the mark');
  await ext.waitForAllRecorded([`/graphql?token=${token}`, `/api/items.json?token=${token}&q=`, 'kind=hostile-note', `/ws?token=${token}-live`], {
    server: app,
    project: PROJECT,
    timeout: 20_000,
  });
  await ext.pushNow();
  t.check('the walk was recorded', Boolean(load && click && typed), captureId);

  t.section('Refresh while recording');
  // The socket's segment filed at its close, on the server.
  const liveSocket = await h.waitFor(
    async () => {
      const rows = (await h.serverIndex({ url: app.url, captureId, project: PROJECT })).filter((row) => row.url?.includes(socketUrl));
      return rows.length >= 2 ? rows : null;
    },
    { timeout: 20_000, what: "the socket's segments on the server" },
  );
  await refreshIn(live.page);
  const liveHeadAfter = await live.page.$eval('[data-panel=entry] strong', (el) => el.textContent);
  const liveRowAfter = await live.page.$eval(`[data-requests] tbody tr[data-r="${liveSocket[0].n}"]`, (tr) => tr.cells[3].textContent);
  t.check(
    'a channel open in Requests shows, after a Refresh, the entries the Refresh brought, as its row does',
    liveHeadAfter === `channel r${liveSocket[0].n}: ${liveSocket.length} entries joined` && liveRowAfter === `WebSocket · ${liveSocket.length} entries`,
    `before: ${liveHeadBefore}; after: ${liveHeadAfter}; its row: ${liveRowAfter}; ${liveSocket.length} entries on the server`,
  );
  await (await findText(live.page, '[role=tab]', 'Timeline')).click();
  await live.page.waitForSelector('[data-timeline] > [role=listitem]', { timeout: 15_000 });
  // Against what the CLI prints of the capture now, again if more arrived between the two.
  let liveAfter = [];
  let cliNow = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    await refreshIn(live.page);
    liveAfter = await linesOf(live.page);
    cliNow = (await run('timeline', captureId, '--limit', '0')).trimEnd().split('\n').slice(3);
    if (JSON.stringify(liveAfter) === JSON.stringify(cliNow)) break;
    await h.sleep(1000);
    await ext.pushNow();
  }
  t.check(
    'Refresh while the capture records brings the Timeline to what `netcapture timeline --limit 0` prints of it now',
    JSON.stringify(liveAfter) === JSON.stringify(cliNow) && liveAfter.length > liveBefore.length && liveAfter.some((l) => /^\S+ {2}e\d+ +mark /.test(l)),
    `${liveBefore.length} lines, then ${liveAfter.length}; the CLI ${cliNow.length}\n` +
      liveAfter.map((l, i) => (l === cliNow[i] ? null : `ui  ${l}\ncli ${cliNow[i]}`)).filter(Boolean).slice(0, 4).join('\n'),
  );
  const liveRefs = liveAfter.map((l) => /^\S+ {2}(e\d+) /.exec(l)?.[1]).filter(Boolean);
  t.check('with no event twice', liveRefs.length > 0 && new Set(liveRefs).size === liveRefs.length, liveRefs.join(' '));
  const eventsReads = live.calls.filter((u) => new URL(u).searchParams.get('view') === 'events');
  t.check(
    'reading the events after the last it had, and not the first ones again',
    eventsReads.length >= 2 && !new URL(eventsReads[0]).searchParams.has('after') && eventsReads.slice(1).every((u) => /^\d+$/.test(new URL(u).searchParams.get('after') ?? '')),
    eventsReads.map((u) => new URL(u).search).join(' '),
  );
  await live.page.close();
  await ext.stopCapture();

  // A capture without page activity, which opens on Requests.
  await ext.chooseRecording({ preset: 'network' });
  await ext.waitForPopup((p) => p.record?.preset === 'network', { what: 'Network only shown' });
  const plain = await ext.startCapture({ label: PLAIN_LABEL, project: PROJECT });
  await ext.waitForAttached([tabId]);
  await page.goto(site.url(`/fetch-page?token=${token}-plain`));
  await h.pageDone(page);
  await ext.waitForAllRecorded([`/api/items.json?token=${token}-plain`], { server: app, project: PROJECT });
  await ext.stopCapture();

  // --- what the CLI says of it -----------------------------------------------------------
  const cliTimeline = (await run('timeline', captureId, '--limit', '0')).trimEnd().split('\n');
  const cliPolicy = (await run('index', captureId, '--limit', '1')).split('\n')[0];
  const har = await h.cliGetHar(captureId, { url: app.url, project: PROJECT });
  const events = har.log._events ?? [];
  const n = (event) => events.findIndex((e) => e.id === event.id);
  const after = events.findIndex((e) => e.kind === 'outline' && e.of === click.id && e.top === true);
  const cliOutline = (await run('outline', captureId, `e${after}`)).trimEnd();
  const socketRows = har.log.entries.map((e, i) => [e, i]).filter(([e]) => e.request.url.includes(`/ws?token=${token}-live`));

  // --- the web UI -------------------------------------------------------------------------
  t.section('web UI');
  const ui = await h.openPage(browser);
  // Before the page's own scripts: what its policy refused, and any error.
  await ui.evaluateOnNewDocument(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__violations.push({ directive: e.violatedDirective, blocked: e.blockedURI, sample: e.sample }));
  });
  const errors = [];
  ui.on('pageerror', (err) => errors.push(String(err)));
  const uiCalls = [];
  ui.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/')) uiCalls.push(req.url());
  });
  /** What the page holds that a recorded page could have put there, and what its policy refused. */
  const domState = () =>
    ui.evaluate(() => ({
      pwned: window.__pwned ?? null,
      elements: document.querySelectorAll('main img, main svg, main iframe, main object, main embed, main b, main i').length,
      unnonced: [...document.scripts].filter((s) => !s.src && !s.nonce).length,
      violations: window.__violations,
      text: document.body.innerText,
    }));
  const asText = (dom, where) => {
    t.check(`${where}: nothing a page wrote ran, no script and no handler`, dom.pwned === null && errors.length === 0, `pwned ${dom.pwned}; errors ${errors.join(' | ')}`);
    t.check(
      `${where}: nor became an element, no image, SVG, frame, object or formatting, and no inline script without the nonce`,
      dom.elements === 0 && dom.unnonced === 0,
      JSON.stringify({ elements: dom.elements, unnonced: dom.unnonced }),
    );
    t.check(`${where}: no escape or reversing character reached the screen as itself`, RAW.every((c) => !dom.text.includes(c)), RAW.filter((c) => dom.text.includes(c)).map((c) => c.codePointAt(0).toString(16)).join(', '));
    t.check(`${where}: the page's policy refused nothing it loaded`, dom.violations.length === 0, JSON.stringify(dom.violations));
  };
  const response = await ui.goto(`${app.url}/captures`);
  const csp = response.headers()['content-security-policy'] ?? '';
  t.check(
    'the web UI is served with a policy that runs only its nonce\'s scripts and that nothing may frame, nosniff and no Referer',
    /script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'(;|$)/.test(csp) && csp.includes("frame-ancestors 'none'") &&
      response.headers()['x-content-type-options'] === 'nosniff' && response.headers()['referrer-policy'] === 'no-referrer',
    csp,
  );
  const byText = (selector, text, options) => findText(ui, selector, text, options);
  await ui.waitForSelector('form input[type=password]', { timeout: 15_000 });
  await ui.type('form input[type=password]', h.SECRET);
  await ui.click('form button');
  await (await byText('button', PROJECT)).click();
  await (await byText('button', LABEL)).click();
  await ui.waitForSelector('[data-timeline] > [role=listitem]', { timeout: 15_000 });

  const selected = await ui.$eval('[role=tab][aria-selected=true]', (el) => el.textContent);
  t.check('a capture recorded with Actions on opens on its Timeline', selected === 'Timeline', selected);
  const shownPolicy = await ui.$eval('[data-policy]', (el) => el.textContent);
  t.check('the header card shows the policy line `index` prints', shownPolicy === cliPolicy, `${shownPolicy}\n${cliPolicy}`);

  const lines = await ui.$$eval('[data-timeline] > [role=listitem]', (els) => els.map((el) => ({ text: el.textContent, look: el.dataset.look, line: el.dataset.line })));
  const summary = await ui.$$eval('[data-summary] > div', (els) => els.map((el) => el.textContent));
  t.log(`${lines.length} lines; the CLI printed ${cliTimeline.length - 3}`);
  for (const line of lines.slice(0, 60)) t.log(`  [${line.look}] ${line.text}`);
  t.check(
    'its lines are those `netcapture timeline --limit 0` prints of the capture, in its order',
    JSON.stringify(lines.map((l) => l.text)) === JSON.stringify(cliTimeline.slice(3)),
    lines.map((l, i) => (l.text === cliTimeline[i + 3] ? null : `ui  ${l.text}\ncli ${cliTimeline[i + 3]}`)).filter(Boolean).slice(0, 4).join('\n'),
  );
  t.check('and so is what it says above them', JSON.stringify(summary) === JSON.stringify(cliTimeline.slice(1, 3)), `${summary.join('\n')}\n---\n${cliTimeline.slice(1, 3).join('\n')}`);
  t.check(
    'a navigation divides the Timeline, and the mark is highlighted',
    lines.some((l) => l.look === 'divider' && /^\S+ {2}e\d+ +navigate /.test(l.text)) && lines.some((l) => l.look === 'mark' && l.text.includes('"<b>marked</b> \\"here\\""')),
    lines.filter((l) => l.look === 'divider' || l.look === 'mark').map((l) => l.text).join('\n'),
  );
  const clickLine = lines.find((l) => new RegExp(`^\\S+ {2}e${n(click)} +click `).test(l.text));
  t.check(
    "the click's line names the button as the CLI does, its escapes written out",
    clickLine?.text.endsWith(`button "<script>window.__pwned='button'</script> \\u001b[31mGo \\u202enow"`),
    clickLine?.text,
  );
  t.check(
    'the GraphQL search is listed under the click with its operation',
    lines.some((l) => l.line === 'request' && /^ +r\d+ +200 POST +\/graphql\?token=\S+ {2}graphql:SearchPosts +\+\d+ms {2}fetch · likely/.test(l.text)),
    lines.filter((l) => l.text.includes('graphql')).map((l) => l.text).join('\n'),
  );

  // --- the click's panel ------------------------------------------------------------------
  t.section('event panel');
  const open = async (match) => {
    const button = await ui.waitForFunction(
      (source) => [...document.querySelectorAll('[data-timeline] > [role=listitem] > button')].find((b) => new RegExp(source).test(b.textContent)) ?? null,
      { polling: 50, timeout: 15_000 },
      match.source,
    );
    await button.asElement().click();
  };
  await open(new RegExp(`^\\S+ {2}e${n(click)} +click `));
  await ui.waitForSelector(`[data-panel=event][data-e="${n(click)}"] [data-outline]`, { timeout: 15_000 });
  const panel = await ui.$eval(`[data-panel=event][data-e="${n(click)}"]`, (el) => ({
    tables: Object.fromEntries([...el.querySelectorAll('table[aria-label]')].map((tb) => [tb.getAttribute('aria-label'), [...tb.querySelectorAll('tr')].map((tr) => [...tr.cells].map((c) => c.textContent))])),
    text: el.innerText,
    outline: el.querySelector('[data-outline]').textContent,
  }));
  const target = Object.fromEntries(panel.tables.Target ?? []);
  t.check(
    "the panel shows the click's target as a table, every value as text with its escapes written out",
    target.role === 'button' && target.name === `<script>window.__pwned='button'</script> \\u001b[31mGo \\u202enow` && target.tag === 'button',
    JSON.stringify(panel.tables.Target),
  );
  t.check(
    'and the requests after it, with their labels',
    /r\d+ {2}200 POST \S+\/graphql\?token=\S+ {2}graphql:SearchPosts {2}\+\d+ms {2}likely/.test(panel.text) && panel.text.includes('%3Cscript%3Ealert(1)%3C%2Fscript%3E'),
    panel.text,
  );
  t.check('and the outline taken after it, as `netcapture outline` prints it', panel.outline === cliOutline, `${panel.outline}\n---\n${cliOutline}`);
  // Kept with the run's output, which a failure keeps (and E2E_KEEP=1 a pass).
  await ui.screenshot({ path: join(t.dir, 'timeline.png'), fullPage: true });
  const timelineDom = await domState();
  asText(timelineDom, 'the Timeline');
  t.check(
    'the Timeline: what the page wrote is on screen as text, its HTML and script as written, its escapes written out',
    timelineDom.text.includes(`<script>window.__pwned='button'</script>`) &&
      timelineDom.text.includes(`<img src=x onerror=\\"window.__pwned='h1'\\">`) &&
      timelineDom.text.includes('\\u001b[31m') &&
      timelineDom.text.includes('\\u202e'),
    timelineDom.text.slice(0, 600),
  );

  await open(new RegExp(`^\\S+ {2}e${n(typed)} +input `));
  await ui.waitForSelector(`[data-panel=event][data-e="${n(typed)}"] [data-value]`, { timeout: 15_000 });
  const note = await ui.$eval(`[data-panel=event][data-e="${n(typed)}"]`, (el) => ({ value: el.querySelector('[data-value]').textContent, text: el.innerText }));
  t.check("the note's panel shows the value typed, quoted, and the request it was sent in", note.value === `"<svg onload=\\"window.__pwned='typed'\\">"` && /Value sent in\s+r\d+ {2}PUT \S+kind=hostile-note {2}body:\S*note/i.test(note.text), JSON.stringify(note));

  // What is open stays as it is, read once, while the filters change what is
  // around it, and through a Refresh that brings nothing new.
  t.section('open panels');
  const clickPanel = `[data-panel=event][data-e="${n(click)}"]`;
  const reads = (view) => uiCalls.filter((u) => new URL(u).searchParams.get('view') === view).length;
  const sameNode = (sel) => ui.evaluate((s) => window.__open !== undefined && document.querySelector(s) === window.__open, sel);
  const refreshed = () => refreshIn(ui);
  await open(new RegExp(`^\\S+ {2}e${n(click)} +click `));
  await ui.waitForSelector(`${clickPanel} [data-outline]`, { timeout: 15_000 });
  await ui.evaluate((sel) => (window.__open = document.querySelector(sel)), clickPanel);
  const eventReads = reads('event');
  const textFilter = 'input[aria-label="Filter the timeline by text"]';
  await ui.type(textFilter, 'click', { delay: 20 });
  // The lines before the click's are gone, so its block is first now.
  const filtered = await comes(ui, (e) => {
    const first = document.querySelector('[data-timeline] > [role=listitem]');
    return first && new RegExp(`^\\S+ {2}e${e} +click `).test(first.textContent);
  }, n(click));
  t.check(
    "typing a filter that moves the click's line keeps its panel open as it was, with no read of it again",
    filtered && (await sameNode(clickPanel)) && reads('event') === eventReads,
    `moved ${filtered}; same panel ${await sameNode(clickPanel)}; view=event reads ${eventReads} then ${reads('event')}`,
  );
  await ui.focus(textFilter);
  await ui.keyboard.press('End');
  for (const _ of 'click') await ui.keyboard.press('Backspace');
  await comes(ui, (count) => document.querySelectorAll('[data-timeline] > [role=listitem]').length === count, lines.length);
  await refreshed();
  t.check(
    'and a Refresh that brings nothing new reads it no more',
    (await sameNode(clickPanel)) && reads('event') === eventReads && (await ui.$(`${clickPanel} [data-outline]`)) !== null,
    `same panel ${await sameNode(clickPanel)}; view=event reads ${eventReads} then ${reads('event')}`,
  );
  // The socket's line, which opens its entry: its two entries read, once.
  await open(new RegExp(`^ +r${socketRows[0]?.[1]} +101 GET `));
  await ui.waitForSelector('[data-panel=entry] pre', { timeout: 15_000 });
  await ui.evaluate(() => (window.__open = document.querySelector('[data-panel=entry]')));
  const entryReads = reads('entry');
  await refreshed();
  t.check(
    "nor a channel's entry, open in the Timeline",
    entryReads === socketRows.length && (await sameNode('[data-panel=entry]')) && reads('entry') === entryReads,
    `view=entry reads ${entryReads} then ${reads('entry')} of ${socketRows.length} entries; same panel ${await sameNode('[data-panel=entry]')}`,
  );

  // --- the Requests tab --------------------------------------------------------------------
  t.section('Requests tab');
  await (await byText('[role=tab]', 'Requests')).click();
  await ui.waitForSelector('[data-requests] tbody tr', { timeout: 15_000 });
  const rows = await ui.$$eval('[data-requests] tbody tr', (trs) => trs.map((tr) => ({ r: Number(tr.dataset.r), cells: [...tr.cells].map((c) => c.textContent) })));
  t.check('it has the op column, with the GraphQL operation', rows.some((row) => row.cells[4] === 'graphql:SearchPosts' && row.cells[7].includes('/graphql?token=')), JSON.stringify(rows.filter((row) => row.cells[4])));
  const socket = rows.filter((row) => row.cells[7].includes(`/ws?token=${token}-live`));
  t.check(
    "the socket's handshake and segments are one row, which says how many entries it joins",
    socketRows.length >= 2 && socket.length === 1 && socket[0].r === socketRows[0][1] && socket[0].cells[3] === `WebSocket · ${socketRows.length} entries`,
    `${socketRows.length} entries in the HAR; rows ${JSON.stringify(socket)}`,
  );
  const socketRow = await ui.$(`[data-requests] tbody tr[data-r="${socket[0]?.r}"]`);
  await socketRow?.click();
  await ui.waitForSelector('[data-panel=entry] pre', { timeout: 15_000 });
  const entry = await ui.$eval('[data-panel=entry]', (el) => ({ head: el.querySelector('strong').textContent, json: el.querySelector('pre').textContent }));
  t.check(
    'and it opens as one entry, joined as `netcapture entry` joins it, its frame in it',
    entry.head === `channel r${socket[0]?.r}: ${socketRows.length} entries joined` && entry.json.includes('"_webSocketMessages"') && entry.json.includes(`<img src=x onerror=\\"window.__pwned='frame'\\"> \\u001b[31m \\u202eemarf`),
    `${entry.head}\n${entry.json.slice(0, 400)}`,
  );

  await ui.screenshot({ path: join(t.dir, 'requests.png'), fullPage: true });
  const requestsDom = await domState();
  asText(requestsDom, 'the Requests tab');
  t.check("the Requests tab: the socket's frame is on screen as text", requestsDom.text.includes(`window.__pwned='frame'`), requestsDom.text.slice(-600));

  // --- what the policy refuses ----------------------------------------------------------------
  t.section('policy');
  // Markup with a handler in it, as a string a page wrote would be if it
  // were ever inserted as HTML. (A script element that puppeteer's own code
  // creates is no test: Chrome runs what DevTools evaluates, and with
  // 'strict-dynamic' what such code inserts, whatever the policy says.)
  const injected = await ui.evaluate(async () => {
    const holder = document.createElement('div');
    holder.innerHTML = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onload="window.__injected = 1" onerror="window.__injected = 1">';
    document.body.append(holder);
    await new Promise((done) => setTimeout(done, 300));
    holder.remove();
    return { ran: window.__injected ?? null, violations: window.__violations.map((v) => v.directive) };
  });
  t.check(
    'and refuses a handler in markup put into the page, which carries no nonce',
    injected.ran === null && injected.violations.some((d) => d.startsWith('script-src')),
    JSON.stringify(injected),
  );

  // --- a capture without page activity ------------------------------------------------------
  t.section('Network only');
  await (await byText('button', PROJECT)).click();
  await (await byText('button', PLAIN_LABEL)).click();
  await ui.waitForSelector('[data-requests] tbody tr', { timeout: 15_000 });
  const plainTab = await ui.$eval('[role=tab][aria-selected=true]', (el) => el.textContent);
  const plainPolicy = await ui.$eval('[data-policy]', (el) => el.textContent);
  t.check('a capture recorded Network only opens on its Requests, as before', plainTab === 'Requests' && plainPolicy.startsWith('policy: Network only'), `${plainTab}; ${plainPolicy}`);
  t.log(`second capture ${plain.state.captureId}`);

  // --- a read of the events that fails ------------------------------------------------------
  // As a server answers when a capture's events file cannot be read.
  t.section('events unreadable');
  const broken = await openUi(LABEL, { answer: (req) => (req.url().includes('view=events') ? failing(500, 'events file unreadable') : null) });
  const brokenRows = await comes(broken.page, () => document.querySelectorAll('[data-requests] tbody tr').length > 0, null, 15_000);
  const brokenState = await broken.page.evaluate(() => ({
    rows: document.querySelectorAll('[data-requests] tbody tr').length,
    tabs: [...document.querySelectorAll('[role=tab]')].map((b) => `${b.textContent}:${b.getAttribute('aria-selected')}`),
    text: document.body.innerText.slice(0, 600),
  }));
  t.check(
    'a capture whose events cannot be read still shows its Requests, every one, and opens on them',
    brokenRows && brokenState.rows === rows.length && brokenState.tabs.join(' ') === 'Timeline:false Requests:true',
    JSON.stringify(brokenState),
  );
  const timelineTab = await broken.page.$$('[role=tab]').then((tabs) => tabs[0] ?? null);
  await timelineTab?.click();
  t.check(
    'and its Timeline says that the events could not be read, and why',
    timelineTab !== null &&
      (await comes(broken.page, () => [...document.querySelectorAll('[role=alert]')].some((el) => /events could not be read/.test(el.textContent) && el.textContent.includes('events file unreadable')))),
    await broken.page.evaluate(() => document.body.innerText.slice(0, 600)),
  );
  await broken.page.close();

  // The outline nearest the click, gone from the server, as after the capture was uploaded again.
  t.section('outline unreadable');
  const lost = await openUi(LABEL, {
    answer: (req) => (new URL(req.url()).searchParams.get('view') === 'event' && new URL(req.url()).searchParams.get('n') === String(after) ? failing(404, 'no such event') : null),
  });
  const clickButton = await lost.page.waitForFunction(
    (source) => [...document.querySelectorAll('[data-timeline] > [role=listitem] > button')].find((b) => new RegExp(source).test(b.textContent)) ?? null,
    { polling: 50, timeout: 15_000 },
    `^\\S+ {2}e${n(click)} +click `,
  );
  await clickButton.asElement().click();
  const panelOf = `[data-panel=event][data-e="${n(click)}"]`;
  await lost.page.waitForSelector(`${panelOf} table[aria-label=Target]`, { timeout: 15_000 });
  const outlineSaid = await comes(
    lost.page,
    (sel) => {
      const text = document.querySelector(sel)?.innerText ?? '';
      return !text.includes('Reading the outline') && /outline could not be read: no such event/.test(text);
    },
    panelOf,
  );
  const lostPanel = await lost.page.$eval(panelOf, (el) => ({ text: el.innerText, alerts: [...el.querySelectorAll('[role=alert]')].map((a) => a.textContent) }));
  t.check(
    "an outline that cannot be read says so where the outline goes, and no longer that it is being read; the event's own reading is untouched",
    outlineSaid && lostPanel.alerts.length === 1 && lost.calls.some((u) => u.includes(`n=${after}`)),
    JSON.stringify(lostPanel),
  );
  await lost.page.close();

  // A capture first read before anything said it recorded page activity, as
  // one is at its Start on a server that keeps no policy: no policy, no
  // count, no events yet. It opens on Requests, and stays there through a
  // Refresh that brings the events, which the person did not ask to see.
  t.section('a tab not chosen');
  const firsts = new Set();
  const early = await openUi(LABEL, {
    answer: async (req) => {
      const view = new URL(req.url()).searchParams.get('view');
      if (!['index', 'events'].includes(view) || firsts.has(view)) return null;
      firsts.add(view);
      if (view === 'events') return { status: 200, contentType: 'application/json', body: JSON.stringify({ capture: captureId, count: 0, events: [] }) };
      const body = await (await fetch(req.url(), { headers: req.headers() })).json();
      delete body.capture.policy;
      delete body.capture.events;
      return { status: 200, contentType: 'application/json', body: JSON.stringify(body) };
    },
  });
  await early.page.waitForSelector('[data-requests] tbody tr', { timeout: 15_000 });
  const tabShown = () => early.page.$eval('[role=tab][aria-selected=true]', (el) => el.textContent);
  const openedOn = await tabShown();
  await refreshIn(early.page);
  const afterRefresh = await tabShown();
  const earlyEvents = early.calls.filter((u) => new URL(u).searchParams.get('view') === 'events').map((u) => new URL(u).search);
  t.check(
    'a capture that opened on Requests stays there through a Refresh that brings its page activity',
    openedOn === 'Requests' && afterRefresh === 'Requests' && (await early.page.$('[data-requests] tbody tr')) !== null,
    `opened on ${openedOn}, after Refresh ${afterRefresh}`,
  );
  t.check('and that Refresh read every event, there being none to read after', earlyEvents.length === 2 && earlyEvents.every((q) => !q.includes('after=')), earlyEvents.join(' '));
  await (await findText(early.page, '[role=tab]', 'Timeline')).click();
  t.check('its Timeline then shows them', await comes(early.page, (count) => document.querySelectorAll('[data-timeline] > [role=listitem]').length === count, lines.length), `${(await linesOf(early.page)).length} lines of ${lines.length}`);
  await early.page.close();

  // A server that lists no events views, as one without the feature: the
  // index carries no operation, so Requests has no Op column for it.
  t.section('no events views');
  const bare = await openUi(LABEL, {
    answer: async (req) => {
      if (new URL(req.url()).pathname !== '/api/ingest' || req.method() !== 'GET') return null;
      const caps = await (await fetch(req.url())).json();
      caps.views = (caps.views ?? []).filter((view) => view !== 'events' && view !== 'event');
      caps.features = (caps.features ?? []).filter((feature) => feature !== 'events');
      return { status: 200, contentType: 'application/json', body: JSON.stringify(caps) };
    },
  });
  await bare.page.waitForSelector('[data-requests] tbody tr', { timeout: 15_000 });
  const bareState = await bare.page.evaluate(() => ({
    tabs: document.querySelectorAll('[role=tab]').length,
    heads: [...document.querySelectorAll('[data-requests] thead th')].map((th) => th.textContent),
    cells: [...document.querySelectorAll('[data-requests] tbody tr')].map((tr) => tr.cells.length),
  }));
  t.check(
    'a server without the events views has only Requests, with no Op column',
    bareState.tabs === 0 && !bareState.heads.includes('Op') && bareState.cells.every((n) => n === bareState.heads.length),
    JSON.stringify(bareState),
  );
  await bare.page.close();

  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
