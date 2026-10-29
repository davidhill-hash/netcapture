// The page agent in real Chrome (extension/page/agent.js): with Actions on,
// what a person does on the fixture site's agent page is recorded as click,
// submit, key and scroll events, each with a description of its target, and
// reaches the reference server and the CLI. The descriptors themselves are
// checked first, element by element, through page/describe.js in the
// agent's own isolated world, open, closed and slotted shadow DOM among
// them. The capture records on two sites typed into the popup's Pages line,
// which All sites, checked and unchecked, leaves as they were. Then: arming
// only on the page sites, not in a tab of another site, not in the
// netcapture server's frames; a frame of the same site and an
// out-of-process frame of another, each named by the debugger's frame id;
// what is typed recorded only as input events (page-inputs checks those),
// a password and a card number nowhere, and no event the page made itself
// recorded; a selector in Settings that the page cannot read left out, not
// failing the others; a page loaded at a view the exclude filter leaves out
// armed once it moves on; and the agent carrying on after a worker restart
// and an extension reload, and gone after Stop.
//
//   node test/e2e/scenarios/page-agent.mjs

import * as h from '../lib/index.mjs';

const PROJECT = 'blog';

await h.scenario('page-agent', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  // Never describe: selectors Chrome reads only by closing what they leave
  // open, before .private, which each must leave working; one it cannot
  // read at all; and one it reads, which matches nothing.
  const IGNORE = ['[data-account', 'a[title="x', '.a\\', '.private', '!!', 'not a [selector'];
  // Never record: a view a frame's router goes to, and a frame's host,
  // whose srcdoc and data: frames are its own.
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, pageIgnore: IGNORE, excludeUrls: ['excluded-view', 'cdn.example.test'] });
  const token = h.token('agt');
  /** What is typed: never in what is recorded. */
  const TYPED = `typed-${token}`;
  const PASSWORD = `pw-${token}`;
  const CARD = '4242 4242 4242 4242';
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });

  // A page of another site, open before Start, then the page under test,
  // opened last, whose site Start takes.
  const other = await h.openPage(browser, site.url(`/agent?token=${token}-app`, 'app'));
  await ready(other);
  const agentUrl = site.url(`/agent?token=${token}`);
  const page = await h.openPage(browser, agentUrl);
  await ready(page);
  const tabId = await ext.tabIdOf(page);
  const otherTab = await ext.tabIdOf(other);

  await ext.chooseRecording({ actions: true });
  // The Pages line: two sites typed, then All sites checked, and unchecked
  // again once the popup has refreshed, which goes back to the sites typed.
  const SITES = ['blog.example.test', 'shop.example.org'];
  await ext.choosePages(SITES);
  const popup = await ext.openPopup();
  await popup.click('#pagesAll');
  await ext.waitForPopup((p) => p.pages?.text === 'all sites', { what: 'All sites checked' });
  // The popup paints what it shows every second: the window gives it one.
  await h.observationWindow(1500);
  const whileAll = (await ext.readPopup()).pages;
  await popup.click('#pagesAll');
  const unchecked = await ext.waitForPopup((p) => p.pages?.text === SITES.join(', '), { what: 'the sites typed, again' }).catch(() => ext.readPopup());
  t.check(
    'the Pages line keeps the sites typed while All sites is checked, and goes back to them when it is unchecked',
    whileAll?.input === SITES.join(', ') && whileAll.all === true && unchecked?.pages?.text === SITES.join(', '),
    JSON.stringify({ whileAll, unchecked: unchecked?.pages }),
  );
  const started = await ext.startCapture({ label: 'page agent', project: PROJECT });
  const { captureId } = started.state;
  await ext.waitForAttached([tabId, otherTab]);
  const recordingLine = await ext.waitForPopup((p) => p.pages && !p.pages.change, { what: 'the Pages line while recording' }).catch(() => null);
  t.check(
    'the capture records page activity on the sites chosen, which the popup shows while it records',
    h.canonical(started.state.policy?.pages) === h.canonical(SITES) && recordingLine?.pages?.text === SITES.join(', '),
    JSON.stringify({ policy: started.state.policy?.pages, line: recordingLine?.pages }),
  );

  /** Every frame of a tab, with its agent's state, as the agent's own world sees it. */
  const agents = (tab) =>
    ext.evaluate(async (id) => {
      const results = await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, func: () => ({ url: location.href, agent: globalThis.__netcapture?.state?.() ?? null }) });
      return results.map((r) => r.result);
    }, tab);
  const armedTop = await h.waitFor(async () => (await agents(tabId)).find((f) => f.url === agentUrl && f.agent?.state === 'armed' && f.agent.ready), { what: 'the agent armed in the page open before Start' });
  t.check('the agent is injected into a tab open before Start, and arms there', Boolean(armedTop), JSON.stringify(armedTop));
  // The agent's world is a content script's, which may not read the
  // extension's storage, where the ingest secret is.
  const fromPage = await ext.evaluate(async (id) => {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: id },
      func: async () => {
        try {
          return { read: await chrome.storage.local.get(null) };
        } catch (err) {
          return { error: String(err?.message ?? err) };
        }
      },
    });
    return result.result;
  }, tabId);
  t.check(
    "a content script, such as the agent, cannot read the extension's storage, where the ingest secret is",
    typeof fromPage?.error === 'string' && !('read' in fromPage) && !JSON.stringify(fromPage).includes(h.SECRET),
    JSON.stringify(fromPage),
  );
  const registered = await ext.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  t.check(
    'it is registered for every frame of every page, the server excepted, in an isolated world',
    registered.length === 1 &&
      registered[0].id === 'netcapture-page' &&
      h.canonical(registered[0].js) === h.canonical(['mask.js', 'page/describe.js', 'page/outline.js', 'page/snapshot.js', 'page/storage.js', 'page/agent.js']) &&
      h.canonical(registered[0].excludeMatches) === h.canonical([`${ref.url}/*`]) &&
      registered[0].allFrames === true &&
      registered[0].world === 'ISOLATED',
    JSON.stringify(registered),
  );

  // --- descriptors, element by element ---------------------------------------------
  // Each is found from the document by selectors, going into a shadow root
  // between them, and described as the agent would describe it.
  const describeIn = (tab, paths) =>
    ext.evaluate(
      async (id, list, selectors) => {
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: id },
          args: [list, selectors],
          func: (wanted, never) => {
            const D = globalThis.netcaptureDescribe;
            const ignore = D.ignoreSelectors(never);
            return wanted.map((path) => {
              let el = document.querySelector(path[0]);
              for (const sel of path.slice(1)) {
                const root = el?.shadowRoot ?? chrome.dom.openOrClosedShadowRoot(el);
                el = root?.querySelector(sel) ?? null;
              }
              return el ? D.describe(el, { ignore, maskUrl: globalThis.netcaptureMask.maskUrl }) : null;
            });
          },
        });
        return result.result;
      },
      tab,
      paths,
      IGNORE,
    );
  const kept = await ext.evaluate(
    async (id, selectors) => {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: id }, args: [selectors], func: (never) => [...globalThis.netcaptureDescribe.ignoreSelectors(never)] });
      return result.result;
    },
    tabId,
    IGNORE,
  );
  const CASES = {
    save: ['#save'],
    close: ['#close'],
    publish: ['#publish'],
    plain: ['#plain'],
    title: ['#title'],
    secret: ['#secret'],
    rowEdit: ['#row-edit'],
    home: ['#home'],
    open: ['#open', 'button'],
    closed: ['#closed', 'button'],
    slotted: ['#slotted', 'button'],
    slottedText: ['#slotted span'],
    privateButton: ['#private'],
    account: ['#account'],
    copy: ['#copy'],
    acctCopy: ['#acct-copy'],
    acctDetails: ['#acct-details'],
    editor: ['#editor'],
    noteLink: ['#note-link'],
    mention: ['#mention'],
    labelled: ['#labelled'],
    pick: ['#pick'],
    scroller: ['#scroller'],
    update: ['#update'],
  };
  const results = await describeIn(tabId, Object.values(CASES));
  const d = Object.fromEntries(Object.keys(CASES).map((name, i) => [name, results[i]]));
  const pick = (desc, keys) => Object.fromEntries(keys.filter((k) => desc && k in desc).map((k) => [k, desc[k]]));
  t.check(
    "a button is named by its content, or its aria-label, an input button by its value, with its test id",
    h.canonical(pick(d.save, ['role', 'name', 'nameFrom', 'tag', 'testId', 'context'])) ===
      h.canonical({ role: 'button', name: 'Save', nameFrom: 'contents', tag: 'button', testId: 'save-post', context: ['main'] }) &&
      h.canonical(pick(d.close, ['name', 'nameFrom'])) === h.canonical({ name: 'Close dialog', nameFrom: 'aria-label' }) &&
      h.canonical(pick(d.publish, ['role', 'name', 'nameFrom', 'type'])) === h.canonical({ role: 'button', name: 'Publish', nameFrom: 'value', type: 'button' }),
    JSON.stringify({ save: d.save, close: d.close, publish: d.publish }),
  );
  t.check('plain text with no control around it is described by its words', d.plain?.name === `Plain words ${token}` && d.plain.tag === 'span' && !d.plain.role, JSON.stringify(d.plain));
  t.check(
    'a field is named by its label, never its value, with its name, placeholder, form (action masked) and context',
    h.canonical(pick(d.title, ['role', 'name', 'nameFrom', 'field', 'placeholder', 'context'])) ===
      h.canonical({ role: 'textbox', name: 'Title', nameFrom: 'label', field: 'post[title]', placeholder: 'Post title', context: ['main', 'form "Edit post"'] }) &&
      d.title.form?.name === 'Edit post' &&
      d.title.form.method === 'POST' &&
      d.title.form.action === site.url(`/agent-post?token=${token}&password=%5Bmasked%3Apassword%5D`),
    JSON.stringify(d.title),
  );
  t.check('a password field says what it is, by its label and autocomplete', d.secret?.name === 'Password' && d.secret.autocomplete === 'current-password', JSON.stringify(d.secret));
  t.check(
    'a button in a table row has the row, and the table, as its context; a link in a nav its landmarks',
    h.canonical(d.rowEdit?.context) === h.canonical(['main', 'table "Posts"', 'row "Spring update Edit"']) && h.canonical(d.home?.context) === h.canonical(['banner', 'navigation "Primary"']),
    JSON.stringify({ row: d.rowEdit, home: d.home }),
  );
  t.check(
    'shadow DOM is read as rendered: open and closed roots, and a slot by what is assigned to it',
    d.open?.name === 'Open inner' &&
      d.open.shadow === 'open' &&
      d.closed?.name === 'Closed inner' &&
      d.closed.shadow === 'closed' &&
      d.slotted?.name === 'Slotted label' &&
      d.slottedText?.name === 'Slotted label' &&
      d.slottedText.role === 'button',
    JSON.stringify({ open: d.open, closed: d.closed, slotted: d.slotted, slottedText: d.slottedText }),
  );
  t.check(
    'an element Settings say never to describe is only {ignored: true}, each selector tested alone: one Chrome reads by closing its bracket matches, and does not stop the ones after it',
    h.canonical(d.privateButton) === h.canonical({ ignored: true }) &&
      h.canonical(d.account) === h.canonical({ ignored: true }) &&
      h.canonical(kept) === h.canonical(IGNORE.filter((s) => s !== '!!')),
    JSON.stringify({ privateButton: d.privateButton, account: d.account, kept }),
  );
  t.check(
    "an editable region's text is never its name",
    d.editor?.role === 'textbox' && !JSON.stringify(d.editor).includes('draft written'),
    JSON.stringify(d.editor),
  );
  const privateText = [`IBAN of ${token}`, `number of ${token}`, `item of ${token}`, `card of ${token}`];
  t.check(
    "the text of an element never described is no other element's: not a row's, a list item's or a name it labels",
    h.canonical(d.copy?.context) === h.canonical(['main', 'table "Posts"', 'row "Copy"']) &&
      h.canonical(pick(d.acctCopy, ['name', 'nameFrom'])) === h.canonical({ name: 'Copy number', nameFrom: 'contents' }) &&
      h.canonical(d.acctDetails?.context) === h.canonical(['main', 'listitem "details"']) &&
      !privateText.some((text) => JSON.stringify([d.copy, d.acctCopy, d.acctDetails]).includes(text)),
    JSON.stringify({ copy: d.copy, acctCopy: d.acctCopy, acctDetails: d.acctDetails }),
  );
  const typedText = [`noted in ${token}`, `@chip-${token}`, `labelled in ${token}`, `chosen in ${token}`];
  t.check(
    "nothing in an editable region is read, from inside it either: a link and a mention chip in an editor's list item have no name and no list item, a label that is editable is no name, a custom combobox's choice is not its row's",
    h.canonical(pick(d.noteLink, ['role', 'name', 'context'])) === h.canonical({ role: 'link', context: ['main'] }) &&
      h.canonical(pick(d.mention, ['role', 'name', 'context'])) === h.canonical({ role: 'button', context: ['main'] }) &&
      h.canonical(pick(d.labelled, ['name', 'nameFrom'])) === h.canonical({ name: 'x', nameFrom: 'contents' }) &&
      h.canonical(d.pick?.context) === h.canonical(['main', 'listitem "Pick"']) &&
      !typedText.some((text) => JSON.stringify([d.noteLink, d.mention, d.labelled, d.pick]).includes(text)),
    JSON.stringify({ noteLink: d.noteLink, mention: d.mention, labelled: d.labelled, pick: d.pick }),
  );
  t.check(
    'every descriptor has a rect in the frame and is at most 1.5 KB',
    Object.values(d).every((x) => x && (x.ignored || (Array.isArray(x.rect) && x.rect.length === 4)) && Buffer.byteLength(JSON.stringify(x)) <= 1536),
    Object.entries(d).map(([k, v]) => `${k} ${Buffer.byteLength(JSON.stringify(v))}`).join(', '),
  );

  // --- what a person does ---------------------------------------------------------------
  // On the page loaded again, so that its document and frames are recorded
  // too, and its agents come from the registered script, at document_start.
  await page.reload();
  await ready(page);
  const rearmed = await h.waitFor(
    async () => {
      const frames = await agents(tabId);
      return frames.filter((f) => f.agent?.ready).length >= 1 ? frames : null;
    },
    { what: 'the agent armed in the page loaded again' },
  );
  t.check(
    'a document loaded while recording gets the registered agent, which arms in the top frame; its subframes stay dormant until used',
    rearmed.find((f) => f.url === agentUrl)?.agent?.state === 'armed' && rearmed.filter((f) => f.url !== agentUrl).every((f) => f.agent?.state === 'dormant'),
    JSON.stringify(rearmed),
  );
  const wait = (match, what) => ext.waitForEvent(match, { server: ref, project: PROJECT, what });
  const before = Date.now();
  await page.click('#save');
  const save = await wait((e) => e.kind === 'click' && e.name === 'Save', 'the click on Save');
  await page.click('#close', { button: 'right' });
  const right = await wait((e) => e.kind === 'click' && e.name === 'Close dialog', 'the right click');
  await page.click('#publish', { count: 2 });
  const doubles = await h.waitFor(async () => {
    const clicks = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'click' && e.name === 'Publish');
    return clicks.length >= 2 ? clicks : null;
  }, { what: 'the double click' });
  // A page's own click on Save, which is not one a person made.
  await page.evaluate(() => window.fakeClick());
  // Enter on a focused button: the key, and the click it makes.
  await page.focus('#save');
  await page.keyboard.press('Enter');
  const enterClick = await wait((e) => e.kind === 'click' && e.name === 'Save' && e.count === 0, 'the click Enter made');
  // Typing in a field, then Enter, which submits its form.
  await page.click('#title');
  await page.keyboard.type(TYPED);
  await page.keyboard.press('Escape');
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyK');
  await page.keyboard.up('Control');
  await page.keyboard.press('Enter');
  const implicit = await wait((e) => e.kind === 'submit', 'the submit Enter made');
  // A password, with an arrow and a Tab in it.
  await page.click('#secret');
  await page.keyboard.type(PASSWORD);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Tab');
  await wait((e) => e.kind === 'key' && e.key === 'Tab' && e.name === 'Password', 'the Tab in the password');
  // A label passes its click on to its field: one click, the label's.
  await page.click('label[for=title]');
  await page.click('#remember-text');
  await page.click('#update');
  const submits = await h.waitFor(async () => {
    const all = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'submit');
    return all.length >= 2 ? all : null;
  }, { what: 'the submit by the button' });
  await page.click('#row-edit');
  await page.click('#copy');
  await page.click('#open');
  await page.click('#closed');
  await page.click('#slotted');
  await page.click('#private');
  await page.click('#editor');
  await page.keyboard.type(` more ${TYPED}`);
  await page.click('#note-link');
  await page.click('#mention');
  // A scroller, then the page.
  await page.hover('#scroller');
  await page.mouse.wheel({ deltaY: 400 });
  const inner = await wait((e) => e.kind === 'scroll' && e.name === 'Log', 'the scroll in the log');
  await page.mouse.move(640, 700);
  await page.mouse.wheel({ deltaY: 900 });
  const outer = await wait((e) => e.kind === 'scroll' && e.role === 'document', 'the scroll of the page');
  await page.evaluate(() => window.scrollTo(0, 0));
  // In shadow roots, whose submit and scrollend never reach the window: a
  // form's button in an open one, and a wheel over a scroller in a closed
  // one that nothing in it was clicked first.
  const find = await page.evaluateHandle(() => document.getElementById('shadow-form').shadowRoot.getElementById('find'));
  await find.click();
  const shadowSubmit = await wait((e) => e.kind === 'submit' && e.name === 'Shadow search', 'the submit in a shadow root');
  await page.hover('#shadow-scroller');
  await page.mouse.wheel({ deltaY: 300 });
  const shadowScroll = await wait((e) => e.kind === 'scroll' && e.name === 'Shadow log', 'the scroll in a closed shadow root');
  await page.evaluate(() => window.scrollTo(0, 0));

  // --- frames -----------------------------------------------------------------------------
  // The frames brought to the top of the page first: headless Chrome hit
  // tests an out-of-process frame against its window, which is smaller than
  // the viewport puppeteer emulates, so a click low on the page goes to the
  // parent.
  await page.evaluate(() => document.getElementById('pay').scrollIntoView({ block: 'start' }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const payFrame = page.frames().find((f) => f.url().startsWith(site.url('/agent-frame', 'pay')));
  const otherFrame = page.frames().find((f) => f.url().includes('127.0.0.1') && f.url().includes('/agent-frame'));
  // The debugger's frame ids, as puppeteer holds them.
  const [topFrameId, payFrameId, oopFrameId] = [page.mainFrame(), payFrame, otherFrame].map((f) => f?._id);
  await payFrame.click('#pay-button');
  const pay = await wait((e) => e.kind === 'click' && e.name === 'Pay now' && e.url?.includes('pay.example.test'), 'the click in the pay frame');
  await payFrame.click('#card');
  await page.keyboard.type(CARD);
  // The frame's router goes to a view the exclude filter leaves out, and
  // back: the click there is not recorded, though the frame's own URL,
  // which its port gave, is not excluded; the one after is, at its route.
  await payFrame.evaluate(() => history.pushState({}, '', '/excluded-view'));
  await payFrame.click('#pay-button');
  await payFrame.evaluate(() => history.pushState({}, '', '/agent-frame?routed=back'));
  await payFrame.click('#pay-button');
  const routedBack = await wait((e) => e.kind === 'click' && e.url?.endsWith('?routed=back'), 'the click in the frame routed back');
  await otherFrame.click('#pay-button');
  const oop = await wait((e) => e.kind === 'click' && e.name === 'Pay now' && e.url?.includes('127.0.0.1'), 'the click in the out-of-process frame');
  // Frames inside an element never described: one of the page's own
  // origin, which can look up to it, and one of another, which cannot.
  const hiddenFrames = ['-hidden', '-cross'].map((end) => page.frames().find((f) => f.url().includes(`/agent-frame?token=${token}${end}`)));
  const hiddenClicks = [];
  for (const [i, frame] of hiddenFrames.entries()) {
    await frame.click('#pay-button');
    hiddenClicks.push(await wait((e) => e.kind === 'click' && e.url?.includes(`token=${token}${['-hidden', '-cross'][i]}`), `the click in the ${['same-origin', 'cross-origin'][i]} frame never described`));
  }
  const hiddenAgents = (await agents(tabId)).filter((f) => f.url.includes('-hidden') || f.url.includes('-cross'));
  // An excluded frame's own frames that are not of the web: a click in
  // each has no event to wait for, and the window gives it time to arrive.
  const innerFrames = await h.waitFor(() => {
    const found = page.frames().filter((f) => f.parentFrame()?.url().includes('/agent-excluded') && ['about:srcdoc', 'data:'].some((u) => f.url().startsWith(u)));
    return found.length === 2 ? found : null;
  }, { what: "the excluded frame's srcdoc and data: frames" });
  for (const frame of innerFrames) await frame.click('#inner');
  await h.observationWindow(1500);
  const innerAgents = (await agents(tabId)).filter((f) => f.url.startsWith('about:srcdoc') || f.url.startsWith('data:'));

  // --- another site ----------------------------------------------------------------------
  // The tab of another site, open before Start, which was given no agent
  // then, loads its page again: the agent registered for every frame runs
  // there, and asks to be armed, in the page and in a frame on its first
  // click, and stays dormant.
  await other.reload();
  await ready(other);
  await other.bringToFront();
  const otherLoaded = await h
    .waitFor(async () => {
      const frames = await agents(otherTab);
      return frames.length > 1 && frames.every((f) => f.agent) ? frames : null;
    }, { what: 'the agent in every frame of the tab of another site' })
    .catch(() => agents(otherTab));
  await other.click('#save');
  await other.click('#title');
  await other.keyboard.press('Enter');
  await other.frames().find((f) => f.url().startsWith(site.url('/agent-frame', 'pay')))?.click('#pay-button');
  // A click on another site has no event to wait for: the window gives one
  // time to arrive, as the clicks above did within it.
  await h.observationWindow(1500);
  await page.bringToFront();
  const otherAgents = await agents(otherTab);

  t.check(
    'a click is an event at its pointerdown, with the button, the count, the position and the target',
    save.top === true &&
      save.tab === tabId &&
      save.url === agentUrl &&
      save.button === 0 &&
      save.count === 1 &&
      Number.isInteger(save.x) &&
      Number.isInteger(save.y) &&
      save.role === 'button' &&
      save.t >= before - 100 &&
      save.t <= Date.now(),
    JSON.stringify(save),
  );
  t.check('a right click is button 2; a double click two clicks, the second count 2', right.button === 2 && h.canonical(doubles.map((c) => c.count)) === h.canonical([1, 2]), JSON.stringify({ right, doubles }));
  t.check('a click Enter makes on a button is count 0, with no position', enterClick.x === undefined && enterClick.y === undefined, JSON.stringify(enterClick));

  const events = await ext.capturedEvents({ server: ref, project: PROJECT });
  const keys = events.filter((e) => e.kind === 'key');
  t.check(
    'keys are the named ones and chords, never a typed character, and in a password only Enter and Tab',
    h.canonical(keys.map((k) => [k.key, k.mods ?? [], k.name])) ===
      h.canonical([
        ['Enter', [], 'Save'],
        ['Escape', [], 'Title'],
        ['k', ['ctrl'], 'Title'],
        ['Enter', [], 'Title'],
        ['Tab', [], 'Password'],
      ]),
    JSON.stringify(keys.map((k) => [k.key, k.mods, k.name])),
  );
  const [first, second] = submits;
  t.check(
    "a submit names its form, method, action (masked) and the _method it asks for, with its submitter, by Enter or by the button",
    implicit.id === first.id &&
      [first, second].every(
        (s) => s.name === 'Edit post' && s.method === 'POST' && s.action === `/agent-post?token=${token}&password=%5Bmasked%3Apassword%5D` && s.override === 'PATCH',
      ),
    JSON.stringify(submits),
  );
  const labelClicks = events.filter((e) => e.kind === 'click' && ['Title', 'Remember me'].includes(e.name)).map((e) => [e.name, e.role ?? null, e.detail?.target?.tag]);
  t.check(
    'a click on a label is one click, the label\'s, not also one on the field it passes the click to',
    h.canonical(labelClicks) === h.canonical([['Title', 'textbox', 'input'], ['Title', null, 'label'], ['Remember me', null, 'label']]),
    JSON.stringify(labelClicks),
  );
  // Chrome submits a form for Enter in its field by clicking its default
  // button, a click it marks trusted: count 0, as a key makes it.
  const updateClicks = events.filter((e) => e.kind === 'click' && e.name === 'Update').map((e) => e.count);
  t.check(
    'Enter in a field submits its form with a click on its default button, count 0; the button clicked is count 1',
    h.canonical(updateClicks) === h.canonical([0, 1]),
    JSON.stringify(updateClicks),
  );
  const shadowClicks = events.filter((e) => e.kind === 'click' && ['Open inner', 'Closed inner', 'Slotted label'].includes(e.name)).map((e) => e.name);
  t.check('clicks in open, closed and slotted shadow DOM name the element inside', h.canonical(shadowClicks) === h.canonical(['Open inner', 'Closed inner', 'Slotted label']), JSON.stringify(shadowClicks));
  const ignored = events.filter((e) => e.kind === 'click' && e.top && !e.role && !e.name && e.x !== undefined);
  t.check('a click on an element never described is recorded without what it says', ignored.length === 1, JSON.stringify(ignored));
  t.check(
    'a scroll gives where the scroller came to rest and how far it goes: an element, and the page',
    inner.y > 0 && inner.maxY === 2000 - 80 && outer.y > 0 && outer.maxY > outer.y,
    JSON.stringify({ inner, outer }),
  );
  t.check(
    'a submit and a scroll in shadow roots are recorded, though their events stop at the root: a form in an open one, a scroller in a closed one',
    shadowSubmit.method === 'POST' &&
      shadowSubmit.action === '/agent-post' &&
      shadowSubmit.detail?.target?.shadow === 'open' &&
      shadowSubmit.detail?.submitter?.name === 'Find' &&
      shadowScroll.y > 0 &&
      shadowScroll.maxY === 2000 - 80 &&
      shadowScroll.detail?.target?.shadow === 'closed',
    JSON.stringify({ shadowSubmit, shadowScroll }),
  );
  t.check(
    'nothing of a tab of another site is recorded: its agents, loaded since Start, stay dormant there, holding nothing, also after a click in a frame',
    !events.some((e) => e.tab === otherTab) &&
      otherLoaded.length > 1 &&
      otherLoaded.every((f) => f.agent) &&
      otherAgents.every((f) => f.agent?.state === 'dormant' && !f.agent.port && f.agent.held === 0),
    JSON.stringify({ events: events.filter((e) => e.tab === otherTab), loaded: otherLoaded, agents: otherAgents }),
  );
  const clicksOnSave = events.filter((e) => e.kind === 'click' && e.name === 'Save');
  t.check("a click the page's script made is not recorded", clicksOnSave.length === 2, JSON.stringify(clicksOnSave.map((e) => [e.count, e.t])));

  // --- scrolls held for their second -------------------------------------------------------
  // A scroller that comes to rest again within a second of its last
  // scroll sent sends where it rests when the second is up, or sooner:
  // before the next action, and when the page goes away.
  await page.evaluate(() => {
    const el = document.getElementById('scroller');
    el.addEventListener('scrollend', () => (el.dataset.ended = String(Number(el.dataset.ended || 0) + 1)));
  });
  const scrollOnce = async (deltaY) => {
    const ends = () => page.evaluate(() => Number(document.getElementById('scroller').dataset.ended || 0));
    const before = await ends();
    await page.mouse.wheel({ deltaY });
    await h.waitFor(async () => (await ends()) > before || null, { what: `the scroller at rest after ${deltaY}` });
    return page.evaluate(() => document.getElementById('scroller').scrollTop);
  };
  await page.hover('#scroller');
  const firstRest = await scrollOnce(-150);
  const heldRest = await scrollOnce(-100);
  const editAt = Date.now();
  await page.click('#row-edit');
  const afterHeld = await wait((e) => e.kind === 'click' && e.name === 'Edit' && e.t >= editAt - 50, 'the click after the held scroll');
  await page.hover('#scroller');
  const goneRest = await scrollOnce(-100);
  // The server's web UI refuses to be framed, so the frame shows its root,
  // a plain-text page, in which the agent would run if it were not left out.
  await page.goto(site.url(`/server-frame?port=${new URL(ref.url).port}&frame=root`));
  const lastScroll = await wait((e) => e.kind === 'scroll' && e.name === 'Log' && e.y === goneRest, 'the scroll held when the page went away');
  const held = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'scroll' && e.name === 'Log' && [firstRest, heldRest].includes(e.y));
  const order = (e) => Number(e.id.split('.')[1]);
  t.check(
    'a scroll held for its second goes before the next action, where the scroller came to rest, and one still held goes when the page goes away',
    held.length === 2 && held.find((e) => e.y === heldRest) && order(held.find((e) => e.y === heldRest)) < order(afterHeld) && Boolean(lastScroll),
    JSON.stringify({ firstRest, heldRest, goneRest, held, afterHeld: [afterHeld.id, afterHeld.t], lastScroll }),
  );

  // --- the netcapture server ------------------------------------------------------------
  // The page above went to it.
  await h.pageDone(page);
  const serverFrame = page.frames().find((f) => f.url().startsWith(ref.url));
  if (!serverFrame) throw new Error(`no frame of the server in the page: ${page.frames().map((f) => f.url())}`);
  await serverFrame.click('body');
  const serverAgents = await agents(tabId);
  await h.observationWindow(1000);
  const afterServer = await ext.capturedEvents({ server: ref, project: PROJECT });
  const inServer = serverAgents.filter((f) => f.url.startsWith(ref.url));
  t.check(
    "no agent runs in the netcapture server's frame, and nothing of it is recorded",
    inServer.length > 0 && inServer.every((f) => f.agent === null) && !afterServer.some((e) => e.url?.startsWith(ref.url)),
    JSON.stringify({ agents: serverAgents, events: afterServer.filter((e) => e.url?.startsWith(ref.url)) }),
  );

  // --- a page loaded at a view left out ------------------------------------------------------
  // A single-page app that loads at a view the exclude filter leaves out, as
  // at its sign-in, and moves on within its document: its top frame's agent,
  // turned away at the load, is armed at the view the page moves to.
  const baseUrl = site.url(`/agent-base?token=${token}`);
  const signInUrl = `${baseUrl}&view=excluded-view`;
  await page.goto(signInUrl);
  await ready(page);
  // The window gives the agent's hello at the load time to be answered.
  await h.observationWindow(1000);
  const atSignIn = (await agents(tabId)).find((f) => f.url === signInUrl);
  await page.evaluate((url) => history.pushState({}, '', url), baseUrl);
  const entered = await h
    .waitFor(async () => (await agents(tabId)).find((f) => f.url === baseUrl && f.agent?.state === 'armed' && f.agent.ready), { what: 'the agent armed at the view the page moved to' })
    .catch(() => null);
  t.check(
    'a page loaded at a view the exclude filter leaves out has its agent armed once it moves on, within its document, to one it does not',
    atSignIn?.agent?.state === 'dormant' && Boolean(entered),
    JSON.stringify({ atSignIn, entered }),
  );
  // Without it, the form below is loaded again, for its own checks.
  if (!entered) {
    await page.goto(baseUrl);
    await ready(page);
  }

  // --- a form with no action ------------------------------------------------------------------
  // Sent to the document's URL, whatever a <base> says, as Chrome sends it.
  await page.click('#send');
  const plainSubmit = await wait((e) => e.kind === 'submit' && e.name === 'No action', 'the submit of a form with no action');
  await page.click('#send-here');
  const hereSubmit = await wait((e) => e.kind === 'submit' && e.detail?.submitter?.name === 'Send here', 'the submit by a button with an empty formaction');
  const path = `/agent-base?token=${token}`;
  t.check(
    "a form with no action, or a button's empty formaction, is sent to the document's URL, not the <base>",
    plainSubmit.action === path && plainSubmit.detail?.target?.form?.action === baseUrl && hereSubmit.action === path,
    JSON.stringify({ plain: [plainSubmit.action, plainSubmit.detail?.target?.form], here: [hereSubmit.action, hereSubmit.detail?.target?.form] }),
  );

  // --- a worker restart and an extension reload --------------------------------------------
  await page.goto(agentUrl);
  await ready(page);
  await h.waitFor(async () => (await agents(tabId)).find((f) => f.url === agentUrl && f.agent?.ready), { what: 'the agent armed again' });
  await ext.closePopup();
  await ext.waitForPersisted();
  await ext.restartWorker();
  const resumed = await wait((e) => e.kind === 'session' && e.resumed === true, 'the resumed session');
  await page.click('#publish');
  const afterRestart = await wait((e) => e.kind === 'click' && e.name === 'Publish' && e.id.startsWith(`${resumed.boot}.`), 'a click after the restart');
  // The resumed capture injects the agent into the tab again, where the live
  // one keeps its place. The window gives that injection time to be done
  // before a second click, and a second agent, were it armed beside the
  // first, time to send each click again.
  await h.observationWindow(1000);
  const secondAt = Date.now();
  await page.click('#publish');
  await wait((e) => e.kind === 'click' && e.name === 'Publish' && e.t >= secondAt - 50 && e.id.startsWith(`${resumed.boot}.`), 'a second click after the restart');
  await h.observationWindow(1000);
  const restartClicks = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'click' && e.name === 'Publish' && e.id.startsWith(`${resumed.boot}.`));
  t.check(
    'after a worker restart the agent reconnects, its clicks are recorded by the new worker, and each once: the agent injected again leaves the live one in place',
    Boolean(afterRestart) && restartClicks.length === 2,
    JSON.stringify({ afterRestart, restartClicks: restartClicks.map((e) => [e.id, e.t]) }),
  );

  await ext.waitForPersisted();
  await ext.reloadExtension();
  const reloaded = await wait((e) => e.kind === 'session' && e.resumed === true && e.boot !== resumed.boot, 'the session after the reload');
  await ext.waitForAttached([tabId]);
  const afterReloadAgents = await h.waitFor(
    async () => {
      const frames = await agents(tabId);
      return frames.find((f) => f.url === agentUrl && f.agent?.ready) ? frames : null;
    },
    { what: 'an agent armed after the reload' },
  );
  await page.click('#close');
  const afterReload = await wait((e) => e.kind === 'click' && e.name === 'Close dialog' && e.id.startsWith(`${reloaded.boot}.`), 'a click after the reload');
  const reloadClicks = (await ext.capturedEvents({ server: ref, project: PROJECT })).filter((e) => e.kind === 'click' && e.name === 'Close dialog' && e.t >= afterReload.t - 1);
  t.check(
    'after an extension reload a new agent replaces the orphaned one, and each click is recorded once',
    Boolean(afterReload) && reloadClicks.length === 1,
    JSON.stringify({ afterReload, reloadClicks, frames: afterReloadAgents }),
  );

  // --- Stop ---------------------------------------------------------------------------------
  const stopped = await ext.stopCapture();
  const atStop = await agents(tabId);
  const scriptsAfter = await ext.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  // A click in the page, and one in a frame, whose agent says hello on it.
  await page.click('#save');
  await page.frames().find((f) => f.url().startsWith(site.url('/agent-frame', 'pay')))?.click('#pay-button');
  // The window gives an agent the clicks would have woken time to send them.
  await h.observationWindow(1000);
  const afterClick = await agents(tabId);
  const json = JSON.parse(await h.cli(['events', captureId, '--project', PROJECT, '--format', 'json'], { url: ref.url }));
  const lines = await h.cli(['events', captureId, '--project', PROJECT, '--kind', 'click,submit,key,scroll'], { url: ref.url });
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const stored = await ext.storedText();
  const all = json.events;
  const endedAt = stopped.state.endedAt;
  t.check(
    'Stop disarms every agent and unregisters the script; a click after it leaves every agent dormant, without a port or anything held, and is not recorded',
    atStop.every((f) => f.agent === null || f.agent.state !== 'armed') &&
      scriptsAfter.length === 0 &&
      afterClick.length > 0 &&
      afterClick.every((f) => f.agent === null || (f.agent.state === 'dormant' && !f.agent.port && f.agent.held === 0)) &&
      typeof endedAt === 'number' &&
      !all.some((e) => e.kind === 'click' && e.t > endedAt),
    JSON.stringify({ atStop, scriptsAfter, afterClick, endedAt }),
  );
  // The index once everything is uploaded.
  const index = await h.serverIndex({ url: ref.url, captureId, project: PROJECT });
  const docRow = (match) => index.find((r) => r.url && match(r.url) && r.type === 'Document');

  const agentDoc = docRow((u) => u === agentUrl);
  t.check(
    "it is joined to the page's document by its frame and page",
    save.frame && save.frame === agentDoc?.frame && save.page === agentDoc?.page,
    JSON.stringify({ frame: save.frame, page: save.page, agentDoc, documents: index.filter((r) => r.type === 'Document').map((r) => [r.url, r.frame, r.page]) }),
  );
  // The out-of-process frame's document request went with the worker restart
  // (docs/extension.md, Limitations): its frame is the one Chrome gave
  // puppeteer, which has the debugger's ids.
  const payDoc = docRow((u) => u.startsWith(site.url('/agent-frame', 'pay')));
  t.check(
    'a frame inside an element never described, of the same origin or another, records its clicks with nothing of what it shows',
    hiddenClicks.length === 2 &&
      hiddenClicks.every((c) => h.canonical(c.detail?.target) === h.canonical({ ignored: true }) && !c.role && !c.name) &&
      hiddenAgents.length === 2 &&
      hiddenAgents.every((f) => f.agent?.state === 'armed' && f.agent.frameIgnored === true),
    JSON.stringify({ hiddenClicks, hiddenAgents }),
  );
  t.check(
    "an excluded frame's srcdoc and data: frames are excluded with it: their agents stay dormant and their clicks are not recorded",
    !events.some((e) => /^(about|data):/.test(e.url ?? '') || e.url?.includes('cdn.example.test') || e.name?.startsWith('Inner') || e.name?.startsWith('Data')) &&
      innerAgents.length === 2 &&
      innerAgents.every((f) => f.agent && f.agent.state === 'dormant'),
    JSON.stringify({ innerAgents, events: events.filter((e) => /^(about|data):/.test(e.url ?? '')) }),
  );
  const payClicks = events.filter((e) => e.kind === 'click' && e.name === 'Pay now' && e.url?.startsWith(site.origin('pay')));
  t.check(
    "a click in a frame's view the exclude filter leaves out is not recorded, though the frame's URL is not; one at its next route is, with that route",
    !events.some((e) => e.url?.includes('excluded-view')) && h.canonical(payClicks.map((e) => e.url)) === h.canonical([pay.url, routedBack.url]) && routedBack.frame === pay.frame,
    JSON.stringify(payClicks.map((e) => [e.id, e.url, e.frame])),
  );
  // A frame says hello on its first click, and that click, described
  // before arming brought the ignore list, is described again with it.
  t.check(
    "a frame's first click, made before it was armed, leaves out what the ignore list keeps out",
    [pay, oop].every((click) => h.canonical(click.detail?.target?.context) === h.canonical(['listitem "Pay now"'])),
    JSON.stringify([pay.detail?.target, oop.detail?.target]),
  );
  t.check(
    "a click in a frame is the frame's, joined to its document by frame id, the same site and an out-of-process frame of another",
    !pay.top && pay.frame && pay.frame === payDoc?.frame && pay.frame === payFrameId && !oop.top && oop.frame && oop.frame === oopFrameId && save.frame === topFrameId,
    JSON.stringify({ pay: [pay.frame, pay.url], payDoc: payDoc?.frame, payFrameId, oop: [oop.frame, oop.url], oopFrameId, top: [save.frame, topFrameId] }),
  );
  const bytes = (e) => Buffer.byteLength(JSON.stringify(e));
  t.check('every row is within 2,048 bytes, and every event, with its target, within 16 KB', all.every((e) => bytes(e) <= 2048), String(Math.max(...all.map(bytes))));
  const whole = har.log._events ?? [];
  t.check('the HAR download carries the targets', whole.some((e) => e.kind === 'click' && e.detail?.target?.testId === 'save-post') && whole.every((e) => bytes(e) <= 16_384), String(whole.length));
  // A password and a card number: nowhere at all. What else was typed is
  // in input events, and in no other: the page's own text, its form's
  // unmasked action and its editor's draft, is in the HTML the network
  // recorded, and in no descriptor.
  const places = [JSON.stringify(har), stored, lines].map((text) => [PASSWORD, CARD, '4242424242424242'].filter((secret) => text.includes(secret)));
  const notInputs = whole.filter((e) => e.kind !== 'input');
  const inEvents = [TYPED, `fixture-${token}`, 'draft written', ...typedText, ...privateText].filter((text) => JSON.stringify(notInputs).includes(text));
  const typedInputs = whole.filter((e) => e.kind === 'input' && e.state === 'commit').map((e) => [e.field ?? e.name, e.value]);
  t.check(
    "no password and no card number is anywhere in the extension or on the server, and no event but an input has what was typed, the unmasked action or the editors' text",
    places.every((found) => found.length === 0) && inEvents.length === 0,
    JSON.stringify({ places, inEvents }),
  );
  // The card number typed into the pay frame is committed by the click that
  // follows the frame's route to a view the exclude filter leaves out, and
  // is not recorded: page-inputs checks a card frame's commits.
  t.check(
    'what was typed is in input events: the title as typed, the password masked, the editor its text',
    typedInputs.some(([f, v]) => f === 'post[title]' && v === TYPED) &&
      typedInputs.some(([f, v]) => f === 'password' && v?.masked === 'password') &&
      !typedInputs.some(([f]) => f === 'cardnumber') &&
      // Typed where the click put the caret, inside the draft.
      typedInputs.some(([, v]) => typeof v === 'string' && v.replace(` more ${TYPED}`, '') === `draft written in ${token}`),
    JSON.stringify(typedInputs),
  );
  t.check(
    'events prints each action on one line, with its target',
    lines.includes('click     button "Save"') && lines.includes('submit    form "Edit post"') && lines.includes('key       Enter') && lines.includes('scroll'),
    lines.split('\n').slice(0, 12).join(' | '),
  );
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
