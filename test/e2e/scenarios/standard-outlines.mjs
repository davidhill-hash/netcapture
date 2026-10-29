// The Standard preset in real Chrome, read back with `netcapture outline`:
// what the page showed, outlined once it settled after each trigger.
//
//   node test/e2e/scenarios/standard-outlines.mjs
//
// Standard is chosen in the popup's Record choice, over a shop page open
// before Start (/outline/shop), whose load is outlined when the agent is put
// into it. A person adds a mug to the cart, which shows a dialog by changing
// a class, clicks a button that changes nothing (an outline the same as the
// one before), closes the dialog, types a filter that narrows the products
// once it is committed (an outline after an input), and checks out, a view
// the page moves to with pushState (after a route), with a card form in a
// frame of pay.example.test, whose first click arms it, and which is
// outlined after a card number is typed and Check clicked. The person types
// a password, clicks Snapshot now, opens a page in a tab of its own, follows
// a link and goes back, a page Chrome may show again from its back/forward
// cache, and stops. The capture is read back with
// `netcapture events`, `outline` (by default, by event, --at an event and
// --frames all), and `timeline`; and the card number and the password are
// nowhere it is stored. Then a second capture on the fixture's other site,
// app.example.test, a client-rendered app of hash routes whose views are
// rendered in a shadow root: its load, a modal shown by removing a class
// after a click in that root, and the Settings route.

import * as h from '../lib/index.mjs';

const PROJECT = 'acme-shop';

await h.scenario('standard-outlines', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('so');
  const CARD = '4111 1111 1111 1111';
  const PASSWORD = `Tr0ub4dor-${token}`;
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const counted = (p, name, n = 1) => p.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 15_000 }, name, n);
  const page = await h.openPage(browser, site.url(`/outline/shop?token=${token}`));
  await ready(page);
  const tabId = await ext.tabIdOf(page);

  // --- Standard, chosen in the popup ---------------------------------------------
  t.section('Standard');
  const record = await ext.chooseRecording({ preset: 'standard' });
  const idle = await ext.waitForPopup((p) => p.record?.preset === 'standard' && p.pages !== null, { what: 'Standard shown, with the Pages line' });
  t.check(
    'the Record choice offers Standard, which switches on Actions and Outlines over Network only, and shows the Pages line',
    record.preset === 'standard' && record.actions === true && record.outlines === true && record.bodies === 'text' &&
      h.canonical(idle.record.presets) === h.canonical(['network', 'light', 'standard', 'full', 'custom']) &&
      idle.record.actions === true && idle.record.outlines === true &&
      idle.record.summary === 'Requests and responses, text bodies up to 2 MB, actions, outlines' &&
      idle.pages?.text === 'blog.example.test',
    JSON.stringify({ record, popup: idle.record, pages: idle.pages }),
  );
  const started = await ext.startCapture({ label: 'standard outlines', project: PROJECT });
  const { captureId, policy } = started.state;
  await ext.waitForAttached([tabId]);
  t.check(
    'the capture pins Standard: actions and outlines on the site the popup proposed, nothing turned off',
    policy?.preset === 'standard' && policy.actions === true && policy.outlines === true && h.canonical(policy.pages) === h.canonical(['blog.example.test']) && !policy.off,
    JSON.stringify(policy),
  );
  const recording = await ext.waitForPopup((p) => p.recording && p.snapshot === true, { what: 'Snapshot now shown while recording' });
  t.check('while recording, the popup shows Mark and Snapshot now, and the events', recording.mark === true && recording.snapshot === true && recording.events !== null, JSON.stringify(recording));

  // --- the walk -----------------------------------------------------------------
  const outlineOf = (match, what) => ext.waitForEvent((e) => e.kind === 'outline' && e.tab === tabId && match(e), { server: ref, project: PROJECT, what, timeout: 20_000 });
  t.section('walk');
  const load = await outlineOf((e) => e.reason === 'load', "the load outline of the tab open at Start");
  // A person's pause after the page answered: the agent takes at most one outline a second.
  const beat = () => h.sleep(1200);
  await page.click('#add');
  await counted(page, 'added');
  const added = await outlineOf((e) => e.reason === 'action' && e.t > load.t, 'the outline after Add to cart');
  await beat();
  await page.click('#nothing');
  await counted(page, 'nothing');
  const nothing = await outlineOf((e) => e.reason === 'action' && e.t > added.t, 'the outline after Nothing');
  await beat();
  await page.click('#close');
  await counted(page, 'closed');
  const closed = await outlineOf((e) => e.reason === 'action' && e.t > nothing.t, 'the outline after Close');
  await beat();
  await page.click('#filter');
  await page.keyboard.type('mug');
  await page.keyboard.press('Tab');
  await counted(page, 'filtered');
  const filtered = await outlineOf((e) => e.reason === 'input', 'the outline after the filter');
  await beat();
  await page.click('#checkout');
  await counted(page, 'routed');
  const routed = await outlineOf((e) => e.reason === 'route', 'the outline of the checkout view');
  const card = page.frames().find((f) => f.url().startsWith(site.url('/outline/card', 'pay')));
  await card.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  await card.click('#number');
  await card.type('#number', CARD);
  await beat();
  await card.click('#check');
  await card.waitForFunction(() => document.getElementById('said').textContent === 'Card checked', { polling: 50, timeout: 15_000 });
  const firstInFrame = await outlineOf((e) => e.reason === 'action' && e.top !== true && String(e.url).includes('/outline/card'), "the card frame's outline after its first click");
  const inFrame = await outlineOf((e) => e.reason === 'action' && e.top !== true && String(e.url).includes('/outline/card') && e.t > firstInFrame.t, "the card frame's outline after Check");
  await page.click('#pw');
  await page.keyboard.type(PASSWORD);
  await beat();
  await ext.snapshotNow(`checkout ${token}`);
  const manual = await outlineOf((e) => e.reason === 'manual' && e.top === true, 'the outline Snapshot now took');
  const agentStats = await ext.evaluate(
    async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => globalThis.__netcapture?.stats?.() ?? null }))[0]?.result,
    tabId,
  );

  // A tab opened while recording, at a page Chrome may keep in its
  // back/forward cache: its load, the next page's, and the way back.
  t.section('back/forward');
  const other = await h.openPage(browser, site.url(`/activity?token=${token}`));
  const otherTab = await ext.tabIdOf(other);
  const otherOutline = (match, what) => ext.waitForEvent((e) => e.kind === 'outline' && e.tab === otherTab && match(e), { server: ref, project: PROJECT, what, timeout: 20_000 });
  const firstLoad = await otherOutline((e) => e.reason === 'load', 'the load outline of a tab opened while recording');
  await Promise.all([other.waitForNavigation(), other.click('#next')]);
  await other.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const nextLoad = await otherOutline((e) => e.reason === 'load' && e.t > firstLoad.t, 'the load outline of the next page');
  await beat();
  await other.goBack();
  const back = await ext.waitForEvent((e) => e.kind === 'navigate' && e.tab === otherTab && e.t > nextLoad.t, { server: ref, project: PROJECT, what: 'the way back' });
  const backLoad = back.how === 'back-forward' ? await otherOutline((e) => e.reason === 'load' && e.t > back.t, 'the outline of the page shown again') : null;
  t.section('stop');
  const stopped = await ext.stopCapture();
  t.check('Stop uploads everything', stopped.state.captureId === captureId, JSON.stringify(stopped.state));

  // --- what was recorded -----------------------------------------------------------
  t.section('recorded');
  const api = async (view) => (await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&${view}`, { headers: { 'x-netcapture-secret': h.SECRET } })).json();
  const rows = (await api('view=events')).events;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const whole = async (row) => (await api(`view=event&n=${row.n}`)).event;
  const outlines = rows.filter((r) => r.kind === 'outline');
  t.note(`${outlines.length} outlines: ${outlines.map((o) => `${o.reason}${o.top ? '' : ' (frame)'}`).join(', ')}`);
  const [loadEvent, addedEvent, nothingEvent, filteredEvent, routedEvent, frameEvent, manualEvent] = await Promise.all(
    [load, added, nothing, filtered, routed, inFrame, manual].map((e) => whole(byId.get(e.id))),
  );
  /** The outline an outline is, or is the same as, by its id: what has its nodes. */
  const fullOf = async (event) => (event?.detail?.same ? whole(byId.get(event.detail.same)) : event);
  const nodesOf = (event) => event?.detail?.nodes ?? [];
  const named = (event, name, role = null) => nodesOf(event).find((n) => n.name === name && (role === null || n.role === role));
  const of = (event) => byId.get(event?.of);

  t.check(
    "the load outline names the tab's existing page, and holds the products, the filter and the buttons, not the hidden dialog",
    of(loadEvent)?.kind === 'navigate' && of(loadEvent)?.how === 'existing' &&
      named(loadEvent, 'Products', 'list') && named(loadEvent, 'Filter', 'searchbox') && named(loadEvent, 'Add to cart', 'button') &&
      nodesOf(loadEvent).filter((n) => n.role === 'listitem').length === 5 && !named(loadEvent, 'Added') && loadEvent.title === `Shop ${token}`,
    JSON.stringify({ of: of(loadEvent), nodes: nodesOf(loadEvent) }),
  );
  t.check(
    'an outline after a click names the click, and holds the dialog a class made visible, with its text',
    of(addedEvent)?.kind === 'click' && of(addedEvent)?.name === 'Add to cart' && named(addedEvent, 'Added')?.role === 'dialog' &&
      nodesOf(addedEvent).some((n) => n.text === 'Blue mug is in your cart'),
    JSON.stringify({ of: of(addedEvent), nodes: nodesOf(addedEvent) }),
  );
  t.check(
    'a click that changes nothing is outlined as the same as the outline before it',
    of(nothingEvent)?.name === 'Nothing' && nothingEvent.detail?.same === added.id && nothingEvent.nodes === addedEvent.nodes,
    JSON.stringify({ of: of(nothingEvent), detail: nothingEvent?.detail }),
  );
  t.check(
    'a commit the page answers by changing the page is outlined after it, naming the commit: the products it narrowed to',
    of(filteredEvent)?.kind === 'input' && of(filteredEvent)?.state === 'commit' && of(filteredEvent)?.value === 'mug' &&
      h.canonical(nodesOf(filteredEvent).filter((n) => n.role === 'listitem').map((n) => n.text)) === h.canonical(['Blue mug', 'Red mug']),
    JSON.stringify({ of: of(filteredEvent), items: nodesOf(filteredEvent).filter((n) => n.role === 'listitem') }),
  );
  t.check(
    "a route change is outlined once the new view has settled, naming the route's navigation: the form and the card frame",
    of(routedEvent)?.kind === 'navigate' && of(routedEvent)?.how === 'same-document' && routedEvent.url === site.url(`/outline/shop/checkout?token=${token}`) &&
      named(routedEvent, 'Pay', 'form') && named(routedEvent, 'Card', 'iframe')?.frame === site.url(`/outline/card?token=${token}`, 'pay'),
    JSON.stringify({ of: of(routedEvent), nodes: nodesOf(routedEvent) }),
  );
  t.check(
    "a frame inside the page, armed by a person's first click in it, is outlined after the click on Check, with the card number masked",
    frameEvent?.top === undefined && typeof frameEvent?.frame === 'string' && of(frameEvent)?.name === 'Check' &&
      h.canonical(named(frameEvent, 'Card number')?.value) === h.canonical({ masked: 'card' }) && nodesOf(frameEvent).some((n) => n.role === 'status' && n.name === 'Card checked'),
    JSON.stringify({ of: of(frameEvent), nodes: nodesOf(frameEvent) }),
  );
  const manualFull = await fullOf(manualEvent);
  t.check(
    "a frame's first click arms it, and is outlined after: the frame's own document",
    of(await whole(byId.get(firstInFrame.id)))?.name === 'Card number' && firstInFrame.t < inFrame.t,
    JSON.stringify(byId.get(firstInFrame.id)),
  );
  t.check(
    'Snapshot now takes the outline at once, naming its mark, with the password masked: with no length, typing it changed nothing of the outline',
    of(manualEvent)?.kind === 'mark' && of(manualEvent)?.text === `checkout ${token}` && h.canonical(named(manualFull, 'Password', 'textbox')?.value) === h.canonical({ masked: 'password' }) &&
      (manualEvent.detail?.same === undefined || manualEvent.detail.same === routed.id || byId.get(manualEvent.detail.same)?.t > routed.t),
    JSON.stringify({ of: of(manualEvent), detail: manualEvent?.detail?.same ?? 'nodes', nodes: nodesOf(manualFull) }),
  );
  const stops = outlines.filter((r) => r.reason === 'stop' && r.tab === tabId);
  const stopTop = stops.find((r) => r.top === true);
  const stopFrame = stops.find((r) => r.top !== true);
  const stopTopEvent = stopTop ? await whole(stopTop) : null;
  const manualKept = manualEvent?.detail?.same ?? manual.id;
  t.check(
    "Stop outlines every frame armed: the page's, the same as Snapshot now's, and the card frame's",
    stopTop && stopFrame && stopTopEvent?.detail?.same === manualKept,
    JSON.stringify([...stops.map((r) => [r.top, r.url, r.nodes]), stopTopEvent?.detail?.same, manualKept]),
  );
  t.check(
    "a tab opened while recording is outlined at its load, and so is the next page it loads, each naming its navigation",
    byId.get(firstLoad.of)?.kind === 'navigate' && byId.get(nextLoad.of)?.how === 'load' && nextLoad.url === site.url(`/activity-next?token=${token}`),
    JSON.stringify([firstLoad, nextLoad].map((o) => [o.url, byId.get(o.of)])),
  );
  if (backLoad) {
    t.check(
      'a page shown again from the back/forward cache is outlined as a load, naming its navigation how back-forward',
      byId.get(backLoad.of)?.how === 'back-forward' && backLoad.url === site.url(`/activity?token=${token}`) && backLoad.title === `Activity ${token}`,
      JSON.stringify({ backLoad, of: byId.get(backLoad.of) }),
    );
  } else {
    t.note(`Chrome did not restore the page from its back/forward cache this run (navigate how ${back.how}): nothing to check of it`);
  }
  // A trigger that came while the page settled after another, as a click
  // into a field and Snapshot now, is skipped for the rate, with no nodes.
  t.check(
    'every outline is within its budgets, and none was cut short or skipped but for the rate',
    outlines.every((r) => r.skipped === 'rate' || (!r.truncated && !r.skipped && r.nodes > 0 && r.nodes <= 2000)),
    JSON.stringify(outlines.map((r) => [r.reason, r.nodes, r.total, r.truncated, r.skipped])),
  );
  const outlineMs = agentStats?.outline;
  t.note(`the agent's outlines of the shop: ${outlineMs?.n} taken, mean ${outlineMs?.mean?.toFixed?.(2)} ms, max ${outlineMs?.max?.toFixed?.(2)} ms`);
  t.check('each outline the agent took of the page stayed within its 30 ms', outlineMs?.n >= 5 && outlineMs.max <= 30, JSON.stringify(outlineMs));

  t.section('nowhere in clear');
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const everything = JSON.stringify(har) + JSON.stringify(await ext.storedText());
  t.check(
    'the card number and the password are nowhere in the HAR the server gives, its events included, or in what the extension keeps',
    !everything.includes(CARD) && !everything.includes(CARD.replace(/ /g, '')) && !everything.includes(PASSWORD) && Array.isArray(har.log._events) && har.log._events.some((e) => e.kind === 'outline'),
    ['card', 'password'].filter((what, i) => everything.includes([CARD, PASSWORD][i])).join(', ') || 'neither',
  );

  // --- read back with the CLI -------------------------------------------------------
  t.section('netcapture outline');
  const cli = (args) => h.cli([...args, '--project', PROJECT], { url: ref.url, allowFail: true });
  const n = (event) => byId.get(event.id).n;
  const listed = await cli(['events', captureId, '--kind', 'outline']);
  t.check(
    'events lists the outlines, each by its title, its nodes and what it was taken after',
    listed.code === 0 && listed.stdout.includes(`outline   "Shop ${token}"`) && listed.stdout.includes(`(action, after e${byId.get(added.of).n})`) && listed.stdout.includes('(stop)'),
    listed.stdout,
  );
  const lastOut = await cli(['outline', captureId, '--tab', String(tabId)]);
  t.check(
    "by default the page as it was last, in the tab asked for: the Stop outline, the same as Snapshot now's, printed with its nodes",
    lastOut.code === 0 && lastOut.stdout.split('\n')[0].includes(`stop  `) && lastOut.stdout.split('\n')[0].includes(`same as e${byId.get(manualKept).n}`) && lastOut.stdout.includes('- textbox "Password" [field=password] [type=password] = <masked password>'),
    lastOut.stdout,
  );
  const atClose = await cli(['outline', captureId, '--at', `e${byId.get(closed.of).n}`]);
  t.check(
    'the page when Close was clicked: the outline after Nothing, the same as the one after Add to cart, with the dialog',
    atClose.code === 0 && atClose.stdout.startsWith(`e${n(nothing)} `) && atClose.stdout.includes(`same as e${n(added)}`) && atClose.stdout.includes('- dialog "Added"') && atClose.stdout.includes('"Blue mug is in your cart"'),
    atClose.stdout,
  );
  const frames = await cli(['outline', captureId, `e${n(manual)}`, '--frames', 'all']);
  // The card frame's latest outline then: after Check, or the one Snapshot now asked it for, should it have come first.
  const frameThen = outlines.filter((r) => r.top !== true && !r.skipped && r.t <= byId.get(manual.id).t).at(-1);
  t.check(
    'with --frames all, the card frame as it was then, after the page, its card number masked and its status',
    frames.code === 0 && frames.stdout.includes(`manual after e${byId.get(manual.of).n} mark`) && frameThen &&
      frames.stdout.includes(`\n\ne${frameThen.n} `) && frames.stdout.includes('textbox "Card number" [field=cardnumber] = <masked card>') && frames.stdout.includes('status "Card checked"'),
    frames.stdout,
  );
  const timeline = await cli(['timeline', captureId, '--limit', '0']);
  t.check(
    'the timeline lists the outlines among the actions, each with what it followed',
    timeline.code === 0 && (timeline.stdout.match(/ outline {3}/g) ?? []).length === outlines.length && timeline.stdout.includes(`(route, after e${byId.get(routed.of).n})`),
    timeline.stdout,
  );
  t.check('nothing the page wrote reached the terminal as a control character', ![lastOut, atClose, frames, timeline].some((o) => /[\u0000-\u0008\u000b-\u001f\u007f]/.test(o.stdout)), 'checked');

  // --- the client-rendered site ---------------------------------------------------
  // The same preset on the fixture's other site: views of hash routes, each
  // rendered into a shadow root, and a modal shown by removing a class.
  t.section('the client-rendered site');
  const app = await h.openPage(browser, site.url(`/app/views?token=${token}`, 'app'));
  await ready(app);
  const appTab = await ext.tabIdOf(app);
  const appStarted = await ext.startCapture({ label: 'standard app', project: PROJECT });
  const appCapture = appStarted.state.captureId;
  await ext.waitForAttached([appTab]);
  const appOutline = (match, what) => ext.waitForEvent((e) => e.kind === 'outline' && e.tab === appTab && !e.skipped && match(e), { server: ref, project: PROJECT, what, timeout: 20_000 });
  const appLoad = await appOutline((e) => e.reason === 'load', 'the load outline of the app');
  await beat();
  await app.click('app-view >>> #new');
  await counted(app, 'opened');
  const appOpened = await appOutline((e) => e.reason === 'action' && e.t > appLoad.t, 'the outline after New order');
  await beat();
  await app.click('#cancel');
  await counted(app, 'closed');
  await appOutline((e) => e.reason === 'action' && e.t > appOpened.t, 'the outline after Cancel');
  await beat();
  await app.click('#to-settings');
  await counted(app, 'rendered', 2);
  const appRouted = await appOutline((e) => e.reason === 'route', 'the outline of the Settings view');
  await ext.stopCapture();
  const appApi = async (view) => (await fetch(`${ref.url}/api/captures/${encodeURIComponent(appCapture)}?project=${PROJECT}&${view}`, { headers: { 'x-netcapture-secret': h.SECRET } })).json();
  const appRows = (await appApi('view=events')).events;
  const appById = new Map(appRows.map((r) => [r.id, r]));
  const appWhole = async (event) => {
    const got = (await appApi(`view=event&n=${appById.get(event.id).n}`)).event;
    return got?.detail?.same ? (await appApi(`view=event&n=${appById.get(got.detail.same).n}`)).event : got;
  };
  const [loadView, openedView, routedView] = await Promise.all([appLoad, appOpened, appRouted].map(appWhole));
  const has = (event, match) => (event?.detail?.nodes ?? []).some((node) => Object.entries(match).every(([k, v]) => node[k] === v));
  t.check(
    "the app is recorded on its own site, and outlined at its load through its view's shadow root, the hidden modal left out",
    h.canonical(appStarted.state.policy?.pages) === h.canonical(['app.example.test']) &&
      has(loadView, { role: 'heading', name: 'Orders' }) && has(loadView, { role: 'list', name: 'Orders' }) && has(loadView, { role: 'button', name: 'New order' }) && !has(loadView, { role: 'dialog', name: 'New order' }),
    JSON.stringify({ pages: appStarted.state.policy?.pages, nodes: loadView?.detail?.nodes }),
  );
  const newClick = appRows.find((r) => r.kind === 'click' && r.tab === appTab && r.name === 'New order');
  t.check(
    'a modal shown by removing a class is in the outline after the click in the shadow root that showed it, which it names',
    appOpened.of === newClick?.id && has(openedView, { role: 'dialog', name: 'New order' }) && has(openedView, { text: 'Choose what to order' }) && has(openedView, { role: 'button', name: 'Cancel' }),
    JSON.stringify({ of: appOpened.of, click: newClick?.id, nodes: openedView?.detail?.nodes }),
  );
  t.check(
    "a hash route is outlined once its view has rendered, at the view's URL and title, with what the view shows",
    appRouted.url?.endsWith('#/settings') && appRouted.title === `Settings ${token}` && has(routedView, { role: 'heading', name: 'Settings' }) && has(routedView, { role: 'textbox', name: 'Display name', value: 'Jane' }) && !has(routedView, { role: 'heading', name: 'Orders' }),
    JSON.stringify({ url: appRouted.url, title: appRouted.title, nodes: routedView?.detail?.nodes }),
  );
  const appOut = await h.cli(['outline', appCapture, `e${appById.get(appRouted.id).n}`, '--project', PROJECT], { url: ref.url, allowFail: true });
  t.check(
    'netcapture outline prints the view',
    appOut.code === 0 && appOut.stdout.includes('route') && appOut.stdout.includes('- heading "Settings"') && appOut.stdout.includes('textbox "Display name" [field=displayName] = "Jane"'),
    appOut.stdout,
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
