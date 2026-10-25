// What a person types, chooses, picks, drops and drags, as the page agent
// records it in real Chrome (extension/page/agent.js), and credential
// masking on screen and in the network data that carries what was typed.
//
//   node test/e2e/scenarios/page-inputs.mjs
//
// With Actions on, on the fixture site's /inputs page: a field named in
// each way a field is named (a label for it, around it, aria-label,
// aria-labelledby, a placeholder, a title), a select chosen by typing, a
// checkbox and radios, a file picked and one dropped, a search box whose
// typing the page sends as it goes (typeahead), an editable region the page
// saves while it changes (autosave), a custom combobox's option, and one of
// a combobox whose choices are credentials, an HTML5
// drag between lists and a pointer drag between two elements. Then the
// credentials: a password typed on both sides of a Show button that makes
// it text, which an API that echoes what it is sent gives back, a PIN by
// its field's name, a security answer by its label, a card number typed
// into a note, one split over four boxes with its security code, a
// password a script filled in with events it made itself
// (as a password manager does), a card frame of pay.example.test, and a
// one-time code in six boxes, sent as JSON, in an X-Verify header and in a
// GET form's URL, which redirects to the next page keeping its query, whose
// page loads an image with it as its Referer and has a form without an
// action, which is sent to that URL; and a one-time code the page sends by
// itself, over a WebSocket and with fetch, the moment its last digit is
// typed, or the moment it spreads one dropped on its boxes.
// The page sends each under a name that says nothing of it wherever it can.
//
// Typed values are recorded; with Mask credentials on, as a fresh profile
// has it, those of credentials are {masked: reason} on screen, and are in
// no place the extension or the server keeps: the extension's IndexedDB,
// what the server stored from the uploads, the HAR it returns, and what
// netcapture events prints. The site keeps what each request brought, so
// that the masked bytes can be told from bytes the page never sent. Then
// the same with Mask credentials off: values as typed, requests as sent.

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { joinChannel } from '../../../cli/lib/normalise.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';

/** A card number of `length` digits starting with `prefix`, random in between, that passes the Luhn check. */
function cardNumber(prefix, length = 16) {
  let body = prefix;
  while (body.length < length - 1) body += String(Math.floor(Math.random() * 10));
  for (let check = 0; check < 10; check++) {
    const candidate = body + check;
    let sum = 0;
    for (let i = candidate.length - 1, double = false; i >= 0; i--, double = !double) {
      let d = Number(candidate[i]);
      if (double && (d *= 2) > 9) d -= 9;
      sum += d;
    }
    if (sum % 10 === 0) return candidate;
  }
  throw new Error('unreachable');
}
const grouped = (n) => n.match(/.{1,4}/g).join(' ');
const digits = (n) => Array.from({ length: n }, (_, i) => String((i === 0 ? 1 : 0) + Math.floor(Math.random() * (i === 0 ? 9 : 10)))).join('');

/** The secrets of a run, which a capture with Mask credentials on must hold nowhere. */
function secretsFor(token) {
  const secrets = {
    password: `pw-${token}`,
    passwordMore: '-shown',
    pin: digits(8),
    answer: `answer-${token}`,
    note: grouped(cardNumber('4')),
    letterCard: grouped(cardNumber('4')),
    memo: grouped(cardNumber('4')),
    // What the memo holds while its last digit is still to be typed.
    memoStart: '',
    card: cardNumber('4'),
    card2: cardNumber('4'),
    cvc: digits(3),
    filled: `filled-${token}`,
    loose: `loose-${token}`,
    pan: cardNumber('51'),
    exp: '12/31',
    csc: digits(3),
    otp: digits(6),
    otpTyped: digits(6),
    otpDropped: digits(6),
    billing: cardNumber('52'),
    sectionCsc: digits(3),
    confirm: `confirm-${token}`,
  };
  secrets.memoStart = secrets.memo.slice(0, -1);
  return secrets;
}

/**
 * Where a secret shows in `text`: as it is, or URI-encoded. A number is
 * looked for between non-digits only, since a capture is full of digits,
 * and a security code of three digits not at all: any timing or size can be
 * one. The requests that send those are checked one by one.
 */
function leaksIn(text, secrets) {
  const found = [];
  for (const [name, value] of Object.entries(secrets)) {
    if (/^\d{1,3}$/.test(value)) continue;
    for (const form of new Set([value, encodeURIComponent(value), value.replace(/ /g, '+')])) {
      const escaped = form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = /^\d+$/.test(form) ? new RegExp(`(?<!\\d)${escaped}(?!\\d)`) : new RegExp(escaped);
      if (re.test(text)) found.push(`${name} (${form})`);
    }
  }
  return found;
}

/** Every file under `dir`, as text, gunzipped when it is gzip: what the server stored. */
async function storedOnServer(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const bytes = await readFile(join(entry.parentPath ?? entry.path, entry.name));
    out.push(bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes).toString('utf8') : bytes.toString('utf8'));
  }
  return out.join('\n');
}

await h.scenario('page-inputs', async (t) => {
  const serverDir = await h.newDir('server');
  const ref = await h.startReferenceServer({ dataDir: serverDir });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  // Never describe: what is typed in there is not recorded at all.
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, pageIgnore: ['.private'] });
  const token = h.token('inp');
  const S = secretsFor(token);
  const TYPED = {
    title: `Spring update ${token}`,
    summary: `Summary of ${token}`,
    tags: `tag-${token}`,
    slug: `slug-${token}`,
    author: `Ada ${token}`,
    tz: 'Europe/London',
    query: 'spring',
    body: `Body text ${token}`,
    iban: `DE89-${token}`,
    footprint: `footprint-${token}`,
    // A number the card rule takes, typed where it is an identifier.
    order: cardNumber('4'),
  };
  // A file to pick and drop: its name is recorded, its path and contents never are.
  const filesDir = await h.newDir('files');
  const fileName = `cover-${token}.txt`;
  const filePath = join(filesDir, fileName);
  const fileContents = `contents of ${token}`;
  await writeFile(filePath, fileContents);

  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const count = (p, name) => p.evaluate((n) => Number(document.body.dataset[n] || 0), name);
  const waitCount = (p, name, n = 1) => p.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 10_000 }, name, n);

  const page = await h.openPage(browser, site.url(`/inputs?token=${token}`));
  await ready(page);
  const tabId = await ext.tabIdOf(page);
  await ext.chooseRecording({ actions: true });
  const started = await ext.startCapture({ label: 'page inputs', project: PROJECT });
  const { captureId } = started.state;
  await ext.waitForAttached([tabId]);
  t.check('the capture masks credentials, as a fresh profile does', started.state.policy?.maskCredentials === true, JSON.stringify(started.state.policy));
  const armed = () =>
    ext.evaluate(async (id) => {
      const results = await chrome.scripting.executeScript({ target: { tabId: id }, func: () => globalThis.__netcapture?.state?.() ?? null });
      return results[0]?.result;
    }, tabId);
  await h.waitFor(async () => (await armed())?.ready, { what: 'the agent armed on /inputs' });
  const wait = (match, what) => ext.waitForEvent(match, { server: ref, project: PROJECT, what });
  const blur = () => page.click('h1');

  // --- the post form ----------------------------------------------------------------
  await page.click('#title');
  await page.keyboard.type(TYPED.title);
  await page.keyboard.press('Tab');
  await page.keyboard.type(TYPED.summary);
  for (const id of ['tags', 'slug', 'author']) {
    await page.click(`#${id}`);
    await page.keyboard.type(TYPED[id]);
  }
  // A shortcut pressed in the field being edited, as a page that saves on Ctrl+S has.
  await page.keyboard.down('Control');
  await page.keyboard.press('s');
  await page.keyboard.up('Control');
  await page.focus('#status');
  await page.keyboard.type('P');
  await page.click('#featured');
  await page.click('#featured');
  await page.click('#vis-private');
  // Chosen again after another of its group: a choice again.
  await page.click('#vis-public');
  await page.click('#vis-private');
  const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 10_000 }), page.click('#cover')]);
  await chooser.accept([filePath]);
  await wait((e) => e.kind === 'file' && e.via === 'picker', 'the file picked');
  // Fields in shadow roots, where change, which is not composed, stops at the root.
  await page.click('pierce/#notify');
  await page.focus('pierce/#size');
  await page.keyboard.type('L');
  const colour = await page.evaluateHandle(() => window.closedFields.colour);
  await colour.focus();
  await page.keyboard.type('B');
  const attach = await page.evaluateHandle(() => window.closedFields.attach);
  const [shadowChooser] = await Promise.all([page.waitForFileChooser({ timeout: 10_000 }), attach.click()]);
  await shadowChooser.accept([filePath]);
  await wait((e) => e.kind === 'file' && e.field === 'attach', 'the file picked in a closed shadow root');
  // Typed into, then Save clicked: the field still has the focus at the pointerdown.
  await page.click('#tz');
  await page.keyboard.type(TYPED.tz);
  const beforeSave = Date.now();
  await page.click('#save');
  await waitCount(page, 'saved');
  const saveClick = await wait((e) => e.kind === 'click' && e.name === 'Save', 'the click on Save');
  // A press on a field that moves: a slider's thumb dragged, the text of a field selected past its edge. Neither is a drag.
  const pressAndMove = async (sel, dx, dy) => {
    await page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center' }), sel);
    const b = await (await page.$(sel)).boundingBox();
    const start = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(start.x + (dx * i) / 10, start.y + (dy * i) / 10);
      await h.sleep(30);
    }
    await page.mouse.up();
  };
  await pressAndMove('#volume', 250, 15);
  await wait((e) => e.kind === 'input' && e.field === 'volume', 'the slider moved');
  await pressAndMove('#title', 400, 20);

  // --- typeahead, the editor and its autosave, the combobox --------------------------------
  await page.click('#q');
  for (const c of TYPED.query) {
    await page.keyboard.type(c);
    await h.sleep(150);
  }
  await waitCount(page, 'looked');
  // The same message sent twice: the page clears the field after each.
  for (let i = 1; i <= 2; i++) {
    await page.click('#say');
    await page.keyboard.type('ok');
    await page.keyboard.press('Enter');
    await waitCount(page, 'said', i);
  }
  await blur();
  await page.click('#body');
  await page.keyboard.type(TYPED.body);
  await site.waitFor((row) => row.path.startsWith('/api/sink?kind=autosave') && row.body?.includes(TYPED.body));
  await blur();
  await page.click('#category');
  await page.click('#opt-travel');
  const option = await wait((e) => e.kind === 'input' && e.via === 'option', 'the option chosen');
  // From the keyboard: the arrows move aria-activedescendant, Enter chooses.
  await page.focus('#category');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await wait((e) => e.kind === 'input' && e.via === 'option' && e.value === 'News', 'the option chosen with Enter');
  // An option holding text never described, and a listbox inside an element never described.
  await page.click('#account');
  await page.click('#acct-checking');
  const account = await wait((e) => e.kind === 'input' && e.via === 'option' && e.name === 'Account', 'the account chosen');
  await page.click('#payee');
  await page.click('#payee-1');
  // An editable region holding text never described: typed beside it, then inside it.
  const caret = (sel, offset) =>
    page.evaluate(
      (s, o) => {
        const node = document.querySelector(s).firstChild;
        document.querySelector('#message').focus();
        getSelection().setBaseAndExtent(node, o, node, o);
      },
      sel,
      offset,
    );
  await caret('#message', 3);
  await page.keyboard.type('ok ');
  await blur();
  await caret('#message .private', 2);
  await page.keyboard.type('zz');
  await blur();
  // A listbox whose choices are credentials, by its combobox's name.
  await page.click('#word-pick');
  await page.click('#word-2');
  const word = await wait((e) => e.kind === 'input' && e.via === 'option' && e.name === 'Memorable word', 'the memorable word chosen');

  await page.click('#iban');
  await page.keyboard.type(TYPED.iban);
  await blur();
  for (const [id, value] of [['billing-card', S.billing], ['section-csc', S.sectionCsc], ['confirm', S.confirm], ['footprint', TYPED.footprint], ['order-id', TYPED.order]]) {
    await page.click(`#${id}`);
    await page.keyboard.type(value);
  }
  await blur();

  // --- credentials ------------------------------------------------------------------
  await page.click('#note');
  await page.keyboard.type(S.note);
  // A card number typed into a field that says nothing of it, with a pause of over a second before its last digit.
  await page.click('#memo');
  await page.keyboard.type(S.memoStart);
  await wait((e) => e.kind === 'input' && e.state === 'commit' && e.field === 'memo', 'the memo committed after a second alone');
  await page.keyboard.type(S.memo.slice(-1));
  // A card number at the start of a text longer than the card rule reads in a field's value (4 KB).
  await page.click('#letter');
  await page.keyboard.sendCharacter(`Please charge ${S.letterCard} for the order.\n${'and more. '.repeat(480)}`);
  await page.click('#user');
  await page.keyboard.type('ada');
  await page.click('#f7');
  await page.keyboard.type(S.password);
  await page.click('#show-pw');
  await page.click('#f7');
  await page.keyboard.press('End');
  await page.keyboard.type(S.passwordMore);
  await page.click('#pin');
  await page.keyboard.type(S.pin);
  // An arrow in a credential field is not recorded; Tab is.
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Tab');
  await page.keyboard.type(S.answer);
  await page.click('#sign-in');
  await waitCount(page, 'signedIn');
  await page.click('#g1');
  await page.keyboard.type(S.card);
  await page.click('#cvc');
  await page.keyboard.type(S.cvc);
  await page.click('#pay');
  await waitCount(page, 'paid');
  // Four boxes that say nothing of a card: a card by the number they hold together.
  // A listener of the extension's world on the last box, which runs after the
  // agent's on the window and before any the page could add there, reads how
  // many live values still wait to go to the service worker at each input.
  await ext.evaluate(async (id) => {
    await chrome.scripting.executeScript({
      target: { tabId: id },
      func: () => {
        const waiting = (globalThis.__cardLiveWaiting = []);
        document.getElementById('h4').addEventListener('input', () => waiting.push(globalThis.__netcapture?.state?.().live ?? null));
      },
    });
  }, tabId);
  await page.click('#h1');
  await page.keyboard.type(S.card2);
  const card2Waiting = await ext.evaluate(async (id) => {
    const results = await chrome.scripting.executeScript({ target: { tabId: id }, func: () => globalThis.__cardLiveWaiting ?? null });
    return results[0]?.result;
  }, tabId);
  await page.click('#pay2');
  await waitCount(page, 'paid2');
  // Filled in by the page's script while the agent records, as a password manager does, and sent as it is.
  await page.evaluate(() => window.fillAccount());
  await page.waitForFunction(() => document.getElementById('af-pw').value !== '', { polling: 50, timeout: 10_000 });
  await page.click('#continue');
  await waitCount(page, 'continued');
  // And a password field outside any form, sent by a button beside it.
  await page.click('#loose-go');
  await waitCount(page, 'loose');

  // --- drags and a drop ----------------------------------------------------------------
  const box = async (sel) => {
    const b = await (await page.$(sel)).boundingBox();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  await page.evaluate(() => document.getElementById('board').scrollIntoView({ block: 'center' }));
  const cardA = await page.$('#card-a');
  const done = await page.$('#done');
  await cardA.drag(done);
  await done.drop(cardA);
  const moved = await count(page, 'moved');
  const from = await box('#item-1');
  const to = await box('#slot-3');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / 10, from.y + ((to.y - from.y) * i) / 10);
    await h.sleep(30);
  }
  await page.mouse.up();
  await waitCount(page, 'sorted');
  const zone = await box('#dropzone');
  const cdp = await page.createCDPSession();
  const data = { items: [], files: [filePath], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: zone.x, y: zone.y, data });
  await waitCount(page, 'dropped');
  // Dropped on a file input, which takes the files and changes.
  await page.evaluate(() => document.getElementById('upload').scrollIntoView({ block: 'center' }));
  const upload = await box('#upload');
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: upload.x, y: upload.y, data });
  await page.waitForFunction(() => document.getElementById('upload').files.length === 1, { polling: 50, timeout: 10_000 });
  // And on one whose drop the page takes itself: the input does not change.
  const own = await box('#upload-own');
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: own.x, y: own.y, data });
  await cdp.detach();
  await waitCount(page, 'ownDropped');

  // --- the card frame ------------------------------------------------------------------
  // At the top of the page first: headless Chrome hit tests an
  // out-of-process frame against its window, smaller than the viewport.
  await page.evaluate(() => document.getElementById('pay-frame').scrollIntoView({ block: 'start' }));
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const payFrame = page.frames().find((f) => f.url().startsWith(site.url('/inputs-pay', 'pay')));
  await payFrame.click('#pan');
  await page.keyboard.type(S.pan);
  await payFrame.click('#exp');
  await page.keyboard.type(S.exp);
  await payFrame.click('#csc');
  await page.keyboard.type(S.csc);
  await payFrame.click('#frame-pay');
  await payFrame.waitForFunction(() => document.body.dataset.paid === 'yes', { polling: 50, timeout: 10_000 });

  // --- the one-time code ------------------------------------------------------------------
  await page.goto(site.url(`/inputs-otp?token=${token}`));
  await ready(page);
  await h.waitFor(async () => (await armed())?.ready, { what: 'the agent armed on /inputs-otp' });
  await page.click('#d1');
  await page.keyboard.type(S.otp);
  await Promise.all([page.waitForNavigation(), page.click('#verify')]);
  await h.pageDone(page);
  // The page the code led to: its form has no action, so it is sent to that page's URL, the code in it.
  await h.waitFor(async () => (await armed())?.ready, { what: 'the agent armed on /welcome' });
  await page.click('#again-button');
  const again = await wait((e) => e.kind === 'submit' && e.name === 'Resend', 'the submit of the form on /welcome');

  // --- a one-time code that sends itself --------------------------------------------------------
  // On its last digit, typed at once, and dropped as text the page spreads over the boxes itself.
  await page.goto(site.url(`/otp-auto?token=${token}`));
  await ready(page);
  await h.waitFor(async () => (await armed())?.ready, { what: 'the agent armed on /otp-auto' });
  await page.click('#d1');
  await page.keyboard.type(S.otpTyped);
  await waitCount(page, 'sent', 1);
  {
    const d1 = await box('#d1');
    const dropCdp = await page.createCDPSession();
    const text = { items: [{ mimeType: 'text/plain', data: `${S.otpDropped.slice(0, 3)} ${S.otpDropped.slice(3)}` }], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await dropCdp.send('Input.dispatchDragEvent', { type, x: d1.x, y: d1.y, data: text });
    await dropCdp.detach();
  }
  await waitCount(page, 'sent', 2);

  await ext.waitForAllRecorded(['kind=post', 'kind=autosave', '/api/lookup?q=s', 'kind=login', 'kind=login-echo', 'kind=card', 'kind=card2', 'kind=filled', 'kind=loose', 'kind=frame-pay', 'kind=otp', '/verified?c=', '/welcome?c=', '/image.png', 'token=welcome', 'how=typed', 'how=dropped'], {
    server: ref,
    project: PROJECT,
  });
  const queued = await ext.storedText();
  // Typed into, and Stop pressed before the field is left or has been alone for a second.
  await page.click('#later');
  const typedAt = Date.now();
  await page.keyboard.type(`later-${token}`);
  const stopped = await ext.stopCapture();
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const events = har.log._events ?? [];
  const lines = await h.cli(['events', captureId, '--project', PROJECT], { url: ref.url });
  const onServer = await storedOnServer(serverDir);
  const inputs = events.filter((e) => e.kind === 'input');
  const commits = inputs.filter((e) => e.state === 'commit');
  const commitOf = (field) => commits.filter((e) => e.field === field);
  const lastCommit = (field) => commitOf(field).at(-1);

  // --- what is typed --------------------------------------------------------------------------
  t.section('what is typed and chosen');
  const title = lastCommit('post[title]');
  const titleStart = inputs.find((e) => e.state === 'start' && e.field === 'post[title]');
  t.check(
    'typing begins an input start, with no value, and ends in a commit with the value typed',
    titleStart && !('value' in titleStart) && title?.value === TYPED.title && titleStart.t <= title.t && title.role === 'textbox' && title.name === 'Title',
    JSON.stringify({ titleStart, title }),
  );
  const named = Object.fromEntries(['summary', 'tags', 'slug', 'author', 'tz'].map((id) => [id, lastCommit(`post[${id}]`)]));
  t.check(
    'a field is named however the page names it: a label around it, aria-label, aria-labelledby, a placeholder, a title',
    h.canonical(Object.values(named).map((e) => [e?.name, e?.detail?.target?.nameFrom, e?.value])) ===
      h.canonical([
        ['Summary', 'label', TYPED.summary],
        ['Tags', 'aria-label', TYPED.tags],
        ['Slug', 'labelledby', TYPED.slug],
        ['Author', 'placeholder', TYPED.author],
        ['Time zone', 'title', TYPED.tz],
      ]),
    JSON.stringify(named),
  );
  t.check(
    'a field typed into and left by a click is committed before the click, at its pointerdown',
    named.tz &&
      named.tz.t <= saveClick.t + 1 &&
      saveClick.t - named.tz.t < 5 &&
      Number(named.tz.id.split('.')[1]) < Number(saveClick.id.split('.')[1]) &&
      saveClick.t >= beforeSave - 100,
    JSON.stringify({ tz: [named.tz?.id, named.tz?.t], save: [saveClick.id, saveClick.t] }),
  );
  const seq = (e) => Number(e?.id.split('.')[1]);
  const tabKey = events.find((e) => e.kind === 'key' && e.key === 'Tab' && e.name === 'Title');
  const saveKey = events.find((e) => e.kind === 'key' && e.key === 's' && e.mods?.includes('ctrl') && e.name === 'Author');
  t.check(
    'a key recorded in the field being edited comes after its commit: Tab, and Ctrl+S',
    seq(title) < seq(tabKey) && title.t <= tabKey.t && seq(named.author) < seq(saveKey) && named.author.t <= saveKey.t && commitOf('post[author]').length === 1,
    JSON.stringify({ title: [title?.id, title?.t], tab: [tabKey?.id, tabKey?.t], author: [named.author?.id, named.author?.t], save: [saveKey?.id, saveKey?.t] }),
  );
  const status = lastCommit('post[status]');
  const featured = commitOf('post[featured]');
  const vis = lastCommit('post[vis]');
  t.check(
    'a select commits its value and the name of its choice; a checkbox whether it is checked, each time; a radio its value',
    status?.value === 'published' &&
      h.canonical(status.selected) === h.canonical(['Published']) &&
      h.canonical(featured.map((e) => [e.value, e.checked ?? false])) === h.canonical([['on', true], ['on', false]]) &&
      vis?.value === 'private' &&
      vis.checked === true,
    JSON.stringify({ status, featured, vis }),
  );
  t.check(
    'a radio chosen again after another of its group commits again, and the same text typed again in a new edit is committed again',
    h.canonical(commitOf('post[vis]').map((e) => e.value)) === h.canonical(['private', 'public', 'private']) &&
      h.canonical(inputs.filter((e) => e.field === 'say').map((e) => [e.state, e.value])) === h.canonical([['start', undefined], ['commit', 'ok'], ['start', undefined], ['commit', 'ok']]),
    JSON.stringify({ vis: commitOf('post[vis]').map((e) => e.value), say: inputs.filter((e) => e.field === 'say').map((e) => [e.state, e.value]) }),
  );
  const shadowed = Object.fromEntries(['notify', 'size', 'colour'].map((f) => [f, commitOf(f).map((e) => [e.value, e.checked ?? false, e.detail?.target?.shadow])]));
  const attached = events.filter((e) => e.kind === 'file' && e.field === 'attach');
  t.check(
    'a checkbox and a select in an open shadow root, and a select and a file input in a closed one, commit and pick once each',
    h.canonical(shadowed) === h.canonical({ notify: [['on', true, 'open']], size: [['l', false, 'open']], colour: [['blue', false, 'closed']] }) &&
      attached.length === 1 &&
      attached[0].via === 'picker' &&
      attached[0].files?.[0]?.name === fileName &&
      attached[0].detail?.target?.shadow === 'closed',
    JSON.stringify({ shadowed, attached }),
  );
  const keyed = commits.filter((e) => e.via === 'option' && e.name === 'Category');
  t.check(
    "a custom listbox's option chosen with Enter through aria-activedescendant is committed via option, after the click's",
    h.canonical(keyed.map((e) => [e.value, e.optionValue])) === h.canonical([['Travel', 'cat-travel'], ['News', 'cat-news']]),
    JSON.stringify(keyed),
  );
  const memoStart = inputs.find((e) => e.state === 'start' && e.field === 'memo');
  const memoIdle = commitOf('memo')[0];
  const afterMemo = events.find((e) => seq(e) > seq(memoStart) && (e.kind === 'click' || e.kind === 'key'));
  t.check(
    'a field left alone for a second is committed then, with no other action',
    memoIdle && memoIdle.t - memoStart.t >= 1000 && seq(memoIdle) < seq(afterMemo),
    JSON.stringify({ start: memoStart?.t, idle: [memoIdle?.id, memoIdle?.t], next: [afterMemo?.id, afterMemo?.kind] }),
  );
  const later = lastCommit('later');
  const laterStart = inputs.find((e) => e.state === 'start' && e.field === 'later');
  t.check(
    'a field still being edited when Stop is pressed is committed by Stop, before a second alone',
    later?.value === `later-${token}` && commitOf('later').length === 1 && later.t - laterStart.t < 1000 && later.t >= typedAt,
    JSON.stringify({ later, start: laterStart?.t, typedAt }),
  );
  const query = lastCommit('q');
  const lookups = har.log.entries.filter((e) => e.request.url.includes('/api/lookup?q='));
  t.check(
    'a search box typed into commits what was typed; the typeahead requests it made as it went are recorded',
    query?.value === TYPED.query && query.role === 'searchbox' && lookups.length >= 2 && lookups.some((e) => e.request.url.endsWith('q=spring')),
    JSON.stringify({ query, lookups: lookups.map((e) => e.request.url) }),
  );
  const editor = commits.find((e) => e.via === 'editable');
  const autosaves = har.log.entries.filter((e) => e.request.url.includes('kind=autosave'));
  t.check(
    "an editable region commits its text, via editable; the autosave that sent it is recorded",
    editor?.value === TYPED.body && editor.name === 'Body' && autosaves.some((e) => e.request.postData?.text?.includes(TYPED.body)),
    JSON.stringify({ editor, autosaves: autosaves.map((e) => e.request.postData?.text) }),
  );
  const iban = events.filter((e) => e.field === 'iban' || JSON.stringify(e).includes(TYPED.iban));
  t.check('nothing typed into an element never described is recorded, not even that it was', iban.length === 0, JSON.stringify(iban));
  const message = inputs.filter((e) => e.name === 'Message');
  t.check(
    "an option's name and an editable region's text leave out what is never described: a choice in a listbox inside it, and an edit made inside it, are not recorded",
    account.value === 'Checking' &&
      account.optionValue === 'acct-1' &&
      !inputs.some((e) => e.name === 'Payee') &&
      h.canonical(message.map((e) => [e.state, e.value])) === h.canonical([['start', undefined], ['commit', 'Hi ok']]) &&
      !JSON.stringify(events).includes(`acct-${token}`) &&
      !JSON.stringify(events).includes(`payee-${token}`),
    JSON.stringify({ account, payee: inputs.filter((e) => e.name === 'Payee'), message }),
  );
  t.check(
    "a custom listbox's option is committed via option, with its name and value, named by its combobox",
    option.value === 'Travel' &&
      option.optionValue === 'cat-travel' &&
      option.role === 'combobox' &&
      option.name === 'Category' &&
      h.canonical(events.find((e) => e.id === option.id)?.detail?.option) === h.canonical({ role: 'option', name: 'Travel' }),
    JSON.stringify(events.find((e) => e.id === option.id)),
  );

  // --- drags ------------------------------------------------------------------------------------
  t.section('drags and files');
  const drags = events.filter((e) => e.kind === 'drag');
  const volume = lastCommit('volume');
  t.check(
    "a slider's thumb dragged and a text field's text selected past its edge are no drag; the slider commits where it was left",
    !drags.some((e) => ['Volume', 'Title'].includes(e.detail?.from?.name)) && Number(volume?.value) > 50,
    JSON.stringify({ volume, drags: drags.map((e) => [e.via, e.detail?.from?.name, e.detail?.to?.name]) }),
  );
  const html = drags.find((e) => e.via === 'html');
  const pointer = drags.find((e) => e.via === 'pointer');
  t.check(
    'an HTML5 drag is one drag event, from the card to the list it was dropped on',
    moved === 1 && html && h.canonical(html.detail?.from) === h.canonical({ role: 'listitem', name: 'Draft A', testId: 'card-a' }) && html.detail?.to?.name === 'Done' && Number.isInteger(html.dx),
    JSON.stringify({ moved, html }),
  );
  const sorterClicks = events.filter((e) => e.kind === 'click' && e.t >= (pointer?.t ?? 0) - 1 && e.t <= (pointer?.t ?? 0) + 2000 && ['Sorter', 'Item one', 'Slot three'].includes(e.name));
  t.check(
    'a pointer drag between two elements is one drag event, by how far, and no click',
    pointer &&
      pointer.detail?.from?.name === 'Item one' &&
      pointer.detail?.to?.name === 'Slot three' &&
      Math.abs(pointer.dx - Math.round(to.x - from.x)) <= 2 &&
      sorterClicks.length === 0,
    JSON.stringify({ pointer, sorterClicks }),
  );

  const files = events.filter((e) => e.kind === 'file');
  const [picked, dropped] = [files.find((e) => e.via === 'picker' && e.field === 'post[cover]'), files.find((e) => e.via === 'drop' && e.name === 'Drop files here')];
  const fileJson = JSON.stringify(files);
  t.check(
    'a file picked and one dropped name the file, its size and type, and neither its path nor its contents',
    h.canonical(picked?.files) === h.canonical([{ name: fileName, size: fileContents.length, type: 'text/plain' }]) &&
      picked.field === 'post[cover]' &&
      picked.name === 'Cover image' &&
      h.canonical(dropped?.files) === h.canonical(picked.files) &&
      dropped.name === 'Drop files here' &&
      !fileJson.includes(filesDir) &&
      !JSON.stringify(events).includes(fileContents) &&
      !JSON.stringify(events).includes(filesDir),
    fileJson,
  );

  const uploads = files.filter((e) => e.field === 'upload' || e.field === 'upload-own');
  t.check(
    'files dropped on a file input are one file event, via drop, whether the input took them or the page did',
    h.canonical(uploads.map((e) => [e.field, e.via, e.name])) === h.canonical([['upload', 'drop', 'Upload'], ['upload-own', 'drop', 'Upload here']]) &&
      uploads.every((e) => h.canonical(e.files) === h.canonical(picked?.files)),
    JSON.stringify(uploads),
  );

  // --- credentials -----------------------------------------------------------------------------
  t.section('credentials on screen');
  const masked = (e) => e?.value?.masked;
  const login = { password: lastCommit('k2'), pin: lastCommit('userPin'), answer: lastCommit('sa'), note: lastCommit('note'), letter: lastCommit('letter') };
  t.check(
    'a card number typed into a field that says nothing of it is masked also in the commit made while its last digit was still to come, after a second alone',
    commitOf('memo').length === 2 && commitOf('memo').every((e) => masked(e) === 'card'),
    JSON.stringify(commitOf('memo')),
  );
  t.check(
    "a password, a PIN by its field's name, a security answer by its label, and a card number typed into a note or at the start of a long letter are masked, with no length",
    h.canonical(Object.values(login).map((e) => [masked(e), Object.keys(e?.value ?? {}).length])) ===
      h.canonical([
        ['password', 1],
        ['pin', 1],
        ['credential', 1],
        ['card', 1],
        ['card', 1],
      ]),
    JSON.stringify(login),
  );
  t.check(
    'a password stays masked after a Show button made it text, with nothing else saying it is one, and the user name beside it is not',
    commitOf('k2').length >= 2 && commitOf('k2').every((e) => masked(e) === 'password') && lastCommit('user')?.value === 'ada',
    JSON.stringify(commitOf('k2')),
  );
  const classified = Object.fromEntries(['x1', 'x2', 'passwordConfirm', 'footprint', 'orderId'].map((f) => [f, lastCommit(f)?.value]));
  t.check(
    'autocomplete is read token by token (billing cc-number, section-a cc-csc), a name word by word (passwordConfirm, not footprint), and a card number under an identifier\'s name is kept',
    h.canonical(classified) ===
      h.canonical({ x1: { masked: 'card' }, x2: { masked: 'card-security-code' }, passwordConfirm: { masked: 'password' }, footprint: TYPED.footprint, orderId: TYPED.order }),
    JSON.stringify(classified),
  );
  const card = lastCommit('g1');
  t.check(
    'a card number over four boxes is one field: one commit of the first box, masked as a card, with how many boxes; its security code by autocomplete',
    masked(card) === 'card' && card.detail?.boxes === 4 && ['g2', 'g3', 'g4'].every((f) => commitOf(f).length === 0) && masked(lastCommit('cvc')) === 'card-security-code',
    JSON.stringify({ card, others: ['g2', 'g3', 'g4'].map(commitOf), cvc: lastCommit('cvc') }),
  );
  const filledInputs = inputs.filter((e) => e.field === 'k' || e.field === 'u');
  t.check('what a script filled in, with events it made itself, is no input', filledInputs.length === 0, JSON.stringify(filledInputs));
  const frameCommits = ['pan-field', 'e', 'cvc'].map((f) => commits.find((e) => e.field === f && e.url?.includes('pay.example.test')));
  t.check(
    "a card frame's number, expiry and code are masked by their autocomplete, in the frame",
    h.canonical(frameCommits.map((e) => [masked(e), e?.top ?? false])) === h.canonical([['card', false], ['card', false], ['card-security-code', false]]),
    JSON.stringify(frameCommits),
  );
  const otp = commits.find((e) => e.url?.includes('/inputs-otp'));
  t.check(
    'a one-time code over six one-digit boxes is one field, masked as a one-time code',
    masked(otp) === 'one-time-code' && otp.detail?.boxes === 6 && commits.filter((e) => e.url?.includes('/inputs-otp')).length === 1,
    JSON.stringify(commits.filter((e) => e.url?.includes('/inputs-otp'))),
  );
  const wordClick = events.filter((e) => e.kind === 'click' && e.role === 'option' && e.t <= word.t && e.t >= word.t - 5000).at(-1);
  const words = [`rose-${token}`, `tulip-${token}`];
  t.check(
    'a choice of a listbox whose choices are credentials is masked, its option named by its role only, in its commit and in the click on it, and its text is in no event',
    h.canonical(word.value) === h.canonical({ masked: 'credential' }) &&
      h.canonical(events.find((e) => e.id === word.id)?.detail?.option) === h.canonical({ role: 'option' }) &&
      !('optionValue' in word) &&
      wordClick &&
      !('name' in wordClick) &&
      h.canonical(Object.keys(wordClick.detail?.target ?? {}).sort()) === h.canonical(['rect', 'role', 'tag']) &&
      !words.some((w) => JSON.stringify(events).includes(w) || lines.includes(w)),
    JSON.stringify({ word: events.find((e) => e.id === word.id), click: wordClick }),
  );
  const keys = events.filter((e) => e.kind === 'key' && ['Key', 'PIN', 'Security answer'].includes(e.name));
  t.check(
    'in a credential field no key but Enter and Tab is recorded',
    h.canonical(keys.map((e) => [e.name, e.key])) === h.canonical([['PIN', 'Tab']]),
    JSON.stringify(keys.map((e) => [e.name, e.key])),
  );

  // --- the network ---------------------------------------------------------------------------------
  t.section('credentials in the network');
  const entry = (match) => har.log.entries.find((e) => match(e.request.url));
  const row = (match) => site.requests.find((r) => match(r.path));
  const header = (e, name) => e?.request.headers.find((x) => x.name.toLowerCase() === name)?.value;
  const loginEntry = entry((u) => u.includes('kind=login'));
  const loginSent = row((p) => p.includes('kind=login'))?.body;
  t.check(
    'the sign-in body is what was sent but for the password, PIN and answer, masked whatever their names: p and sa by what was typed into them',
    loginSent === JSON.stringify({ user: 'ada', p: S.password + S.passwordMore, userPin: S.pin, sa: S.answer }) &&
      loginEntry?.request.postData?.text === JSON.stringify({ user: 'ada', p: '[masked:password]', userPin: '[masked:pin]', sa: '[masked:credential]' }),
    JSON.stringify({ sent: loginSent, recorded: loginEntry?.request.postData?.text }),
  );
  const cardEntry = entry((u) => u.endsWith('kind=card'));
  const cardSent = row((p) => p.endsWith('kind=card'))?.body;
  const groups = S.card.match(/.{4}/g);
  t.check(
    "the card form's body keeps its names; each box's digits and the code are masked",
    cardSent === `g1=${groups[0]}&g2=${groups[1]}&g3=${groups[2]}&g4=${groups[3]}&cvc=${S.cvc}` &&
      cardEntry?.request.postData?.text === ['g1', 'g2', 'g3', 'g4'].map((g) => `${g}=%5Bmasked%3Acard%5D`).join('&') + '&cvc=%5Bmasked%3Acard-security-code%5D',
    JSON.stringify({ sent: cardSent, recorded: cardEntry?.request.postData?.text }),
  );
  const card2 = lastCommit('h1');
  const card2Groups = S.card2.match(/.{4}/g);
  const card2Entry = entry((u) => u.endsWith('kind=card2'));
  t.check(
    'four boxes of four digits whose names, ids and labels say nothing are one field, a card by the number they hold together, each group masked where the page sends it',
    masked(card2) === 'card' &&
      card2.detail?.boxes === 4 &&
      ['h2', 'h3', 'h4'].every((f) => commitOf(f).length === 0) &&
      row((p) => p.endsWith('kind=card2'))?.body === card2Groups.map((g, i) => `h${i + 1}=${g}`).join('&') &&
      card2Entry?.request.postData?.text === ['h1', 'h2', 'h3', 'h4'].map((f) => `${f}=%5Bmasked%3Acard%5D`).join('&'),
    JSON.stringify({ card2, recorded: card2Entry?.request.postData?.text }),
  );
  t.check(
    "and the agent hands the number to the service worker at the input that makes it one, before the page's own listeners could send it: nothing waits to go after its last digit",
    Array.isArray(card2Waiting) && card2Waiting.length === 4 && card2Waiting.at(-1) === 0,
    JSON.stringify(card2Waiting),
  );
  const looseEntry = entry((u) => u.endsWith('kind=loose'));
  t.check(
    'a password filled in by script outside any form is read at a click on a button, and masked where the page sends it',
    row((p) => p.endsWith('kind=loose'))?.body === JSON.stringify({ v: S.loose }) && looseEntry?.request.postData?.text === JSON.stringify({ v: '[masked:password]' }),
    looseEntry?.request.postData?.text,
  );
  const filledEntry = entry((u) => u.includes('kind=filled'));
  t.check(
    'a password filled in by script is read from its form when the form is submitted, and masked where the page sends it',
    row((p) => p.includes('kind=filled'))?.body === JSON.stringify({ u: 'ada', k: S.filled }) && filledEntry?.request.postData?.text === JSON.stringify({ u: 'ada', k: '[masked:password]' }),
    filledEntry?.request.postData?.text,
  );
  const frameEntry = entry((u) => u.includes('kind=frame-pay'));
  t.check(
    "the card frame's request has the number and expiry masked by what was typed, the code by its name",
    frameEntry?.request.postData?.text === JSON.stringify({ number: '[masked:card]', exp: '[masked:card]', cvc: '[masked:card-security-code]' }),
    frameEntry?.request.postData?.text,
  );
  const otpEntry = entry((u) => u.endsWith('kind=otp'));
  const welcome = entry((u) => u.includes('/welcome?c='));
  const images = har.log.entries.filter((e) => e.request.url.endsWith('/image.png'));
  const OTP_URL = '%5Bmasked%3Aone-time-code%5D';
  t.check(
    "a one-time code joined from its boxes is masked in a JSON body, an X-Verify header, the next page's URL, and the Referer of what that page loads, whose page is titled with its document's title",
    otpEntry?.request.postData?.text === '{"code":"[masked:one-time-code]"}' &&
      header(otpEntry, 'x-verify') === '[masked:one-time-code]' &&
      welcome?.request.url.endsWith(`/welcome?c=${OTP_URL}`) &&
      ['loading', 'done'].includes(har.log.pages.find((p) => p.id === welcome.pageref)?.title) &&
      images.length >= 1 &&
      images.every((e) => header(e, 'referer')?.endsWith(`/welcome?c=${OTP_URL}`)) &&
      row((p) => p === `/welcome?c=${S.otp}`),
    JSON.stringify({ otp: otpEntry?.request.postData?.text, verify: header(otpEntry, 'x-verify'), welcome: welcome?.request.url, referers: images.map((e) => header(e, 'referer')) }),
  );

  const echoEntry = entry((u) => u.includes('kind=login-echo'));
  t.check(
    'an API that gives the password back has it masked in its response body, and nothing else of the body changed',
    echoEntry?.request.postData?.text === '{"p":"[masked:password]"}' &&
      echoEntry.response.content?.text === JSON.stringify({ method: 'POST', received: { p: '[masked:password]' } }) &&
      echoEntry._masked?.some((m) => m.at === 'response.body:$.received.p'),
    JSON.stringify({ body: echoEntry?.response.content?.text, masked: echoEntry?._masked }),
  );
  const verified = entry((u) => u.includes('/verified?c='));
  t.check(
    'a redirect that keeps the query has the code masked in its URL, its Location and its redirectURL',
    verified?.request.url.endsWith(`/verified?c=${OTP_URL}`) &&
      verified.response.status === 302 &&
      header({ request: verified.response }, 'location') === `/welcome?c=${OTP_URL}` &&
      verified.response.redirectURL === `/welcome?c=${OTP_URL}` &&
      verified._masked?.some((m) => m.at === 'response.header:location') &&
      row((p) => p === `/verified?c=${S.otp}`),
    JSON.stringify({ url: verified?.request.url, headers: verified?.response.headers, redirectURL: verified?.response.redirectURL, masked: verified?._masked }),
  );
  const autoSent = site.sockets.find((l) => l.path.includes(`token=${token}-otp`));
  // The socket's handshake entry and segments, read as one.
  const autoSocket = joinChannel(har.log.entries.filter((e) => e._resourceType === 'WebSocket' && e.request.url.includes(`token=${token}-otp`)));
  const autoPosts = ['typed', 'dropped'].map((how) => entry((u) => u.endsWith(`kind=otp-auto&how=${how}`)));
  const CODE_MASKED = '{"code":"[masked:one-time-code]"}';
  t.check(
    'a one-time code the page sends the moment its last digit is typed, or the moment it spreads one dropped on its boxes, is masked in the frame and the request that carry it',
    h.canonical((autoSocket?._webSocketMessages ?? []).filter((m) => m.type === 'send').map((m) => m.data)) === h.canonical([CODE_MASKED, CODE_MASKED]) &&
      autoPosts.every((e) => e?.request.postData?.text === CODE_MASKED) &&
      h.canonical(autoSent?.frames.filter((f) => f.dir === 'in').map((f) => f.data)) === h.canonical([JSON.stringify({ code: S.otpTyped }), JSON.stringify({ code: S.otpDropped })]),
    JSON.stringify({ frames: autoSocket?._webSocketMessages?.map((m) => [m.type, m.data]), posts: autoPosts.map((e) => e?.request.postData?.text) }),
  );
  const againClick = events.find((e) => e.kind === 'click' && e.name === 'Send again');
  t.check(
    "on the page the code led to, a form without an action names that page's URL with the code masked, in a click's target and its submit's action",
    againClick?.detail?.target?.form?.action?.endsWith(`/welcome?c=${OTP_URL}`) &&
      again.action === `/welcome?c=${OTP_URL}` &&
      again.detail?.target?.form?.action?.endsWith(`/welcome?c=${OTP_URL}`),
    JSON.stringify({ click: againClick?.detail?.target?.form, submit: [again.action, again.detail?.target?.form] }),
  );

  // --- nowhere ------------------------------------------------------------------------------------------
  const places = { indexeddb: queued, 'stored at stop': await ext.storedText(), server: onServer, har: JSON.stringify(har), events: lines };
  const found = Object.fromEntries(Object.entries(places).map(([where, text]) => [where, leaksIn(text, S)]));
  t.check(
    'no password, PIN, answer, card number, code or one-time code is anywhere: IndexedDB, what the server stored, its HAR, netcapture events',
    Object.values(found).every((list) => list.length === 0) && onServer.includes(TYPED.title),
    JSON.stringify(found),
  );
  t.check(
    'netcapture events prints what was typed, a masked value as such, a file and a drag',
    lines.includes(`input     textbox "Title"  [field=post[title]]  = "${TYPED.title}"`) &&
      lines.includes('input     textbox "Key"  [field=k2]  = <masked password>') &&
      lines.includes(`file      "Cover image"  [field=post[cover]]  "${fileName}"`) &&
      /drag\s+\(html\)  by /.test(lines),
    lines
      .split('\n')
      .filter((l) => /input|file|drag/.test(l))
      .slice(0, 12)
      .join(' | '),
  );
  const rowBytes = (e) => {
    const { detail, ...row } = e;
    return Buffer.byteLength(JSON.stringify(row));
  };
  const oversized = events.filter((e) => rowBytes(e) > 2048 || Buffer.byteLength(JSON.stringify(e)) > 16_384);
  t.check(
    'every row is within 2,048 bytes and every event within 16 KB',
    events.length > 0 && oversized.length === 0,
    JSON.stringify({ events: events.length, largestRow: Math.max(...events.map(rowBytes)), oversized: oversized.map((e) => e.id) }),
  );

  // --- Mask credentials off -------------------------------------------------------------------------
  t.section('masking off');
  await ext.setSettings({ maskCredentials: false });
  const token2 = h.token('off');
  const S2 = secretsFor(token2);
  await page.goto(site.url(`/inputs?token=${token2}`));
  await ready(page);
  const off = await ext.startCapture({ label: 'page inputs, masking off', project: PROJECT });
  await ext.waitForAttached([tabId]);
  await h.waitFor(async () => (await armed())?.ready, { what: 'the agent armed with masking off' });
  await page.click('#f7');
  await page.keyboard.type(S2.password);
  await page.click('#pin');
  await page.keyboard.type(S2.pin);
  await page.click('#sign-in');
  await waitCount(page, 'signedIn');
  await page.click('#g1');
  await page.keyboard.type(S2.card);
  await page.click('#pay');
  await waitCount(page, 'paid');
  await page.goto(site.url(`/inputs-otp?token=${token2}`));
  await ready(page);
  await h.waitFor(async () => (await armed())?.ready, { what: 'the agent armed on /inputs-otp with masking off' });
  await page.click('#d1');
  await page.keyboard.type(S2.otp);
  await Promise.all([page.waitForNavigation(), page.click('#verify')]);
  await h.pageDone(page);
  await ext.waitForAllRecorded(['kind=login', 'kind=login-echo', 'kind=card', 'kind=otp', '/verified?c=', '/welcome?c='], { server: ref, project: PROJECT });
  await ext.stopCapture();
  const harOff = await h.cliGetHar(off.state.captureId, { url: ref.url, project: PROJECT });
  const offCommits = (harOff.log._events ?? []).filter((e) => e.kind === 'input' && e.state === 'commit');
  const offValue = (field) => offCommits.filter((e) => e.field === field).at(-1)?.value;
  t.check(
    'with Mask credentials off, a password, a PIN, a card over boxes and a one-time code are recorded as typed',
    offValue('k2') === S2.password && offValue('userPin') === S2.pin && offValue('g1') === S2.card && offCommits.find((e) => e.url?.includes('/inputs-otp'))?.value === S2.otp,
    JSON.stringify(offCommits.map((e) => [e.field, e.value])),
  );
  const offLogin = harOff.log.entries.find((e) => e.request.url.includes('kind=login'));
  const offOtp = harOff.log.entries.find((e) => e.request.url.endsWith('kind=otp'));
  t.check(
    'and the network as it was sent',
    offLogin?.request.postData?.text === JSON.stringify({ user: '', p: S2.password, userPin: S2.pin, sa: '' }) &&
      offOtp?.request.postData?.text === JSON.stringify({ code: S2.otp }) &&
      harOff.log.entries.find((e) => e.request.url.includes('kind=login-echo'))?.response.content?.text === JSON.stringify({ method: 'POST', received: { p: S2.password } }) &&
      harOff.log.entries.some((e) => e.request.url.endsWith(`/welcome?c=${S2.otp}`)) &&
      harOff.log.entries.some((e) => e.request.url.endsWith(`/verified?c=${S2.otp}`) && e.response.redirectURL === `/welcome?c=${S2.otp}`) &&
      !('maskCredentials' in (harOff.log._capture?.policy ?? {}) && harOff.log._capture.policy.maskCredentials !== false),
    JSON.stringify({ login: offLogin?.request.postData?.text, otp: offOtp?.request.postData?.text }),
  );
  t.check('Stop left nothing recording', stopped.state.recording === false, JSON.stringify(stopped.state.recording));
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
