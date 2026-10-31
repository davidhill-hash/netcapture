// The background stream in real Chrome (design 16.2 step 23): the browser's
// own log messages, Web Storage, the schemas of IndexedDB databases and the
// attributes of cookies, chosen as Custom in the popup (Console: Browser
// messages, and Storage), since the Full site preset stays hidden until step
// 24, against the reference server.
//
//   node test/e2e/scenarios/background-stream.mjs
//
// The fixture site's /storage page writes localStorage and sessionStorage, a
// database of three records, its cookies, two console messages, and an
// image of another origin its CSP refuses, whose URL carries a password; a
// person types a password, which the page stores as it is typed, as it is,
// URL-encoded in a path, in JSON that escapes what is not ASCII and as
// JSON.stringify() writes it, its first three characters read on their own, the worker restarts and the
// agent reads storage again, the person changes what is stored, and creates and
// deletes a second database. The capture is
// read back with the HAR download, `events` and `timeline`: what was
// recorded, masked; and nowhere the capture is kept, on the server or in the
// extension, a value masking must hide or one never recorded (a database's
// records, what the page's scripts log). A second capture starts over a
// page holding a password typed before it, which the page stored. Then
// what reading storage costs
// the page's main thread, on pages holding 1 and 2 million characters of it, as is and
// with the CPU slowed four times, and on one with a password typed before
// Start whose three large values full of escapes the page writes again at
// each change, one of them holding the password, which the agent masks
// there; and how long the agent's count of a
// store of 500,000 records and of one of 20,000 holds each, both past
// what it counts, written to background-cost.json and given in
// docs/extension.md.

import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as h from '../lib/index.mjs';
import { storageCookie, storageFrameSecret, storageSecrets } from '../../site/server.mjs';

const PROJECT = 'blog';
/** How long the agent reads a heavy page's storage for, in milliseconds. */
const COST_MS = Number(process.env.BACKGROUND_COST_MS) || 12_000;
/**
 * The records of the heavy pages' databases, which a count of Chrome's walks
 * one by one: the first's, and the second's, 25 times fewer, twice as many
 * as the agent counts (page/storage.js LIMITS.countKeys).
 */
const RECORDS = 500_000;
const FEWER = 20_000;
/** The characters of each of the three values full of escapes the third heavy page writes again at each change. */
const ESCAPED = 200_000;

await h.scenario('background-stream', async (t) => {
  const dataDir = await h.newDir('server');
  const ref = await h.startReferenceServer({ dataDir, env: { NETCAPTURE_FEATURES: 'policy,events' } });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  // The page's card frame sits inside .card-frame, never described: nothing of it is recorded.
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, pageIgnore: ['.card-frame'] });
  const token = h.token('bg');
  const secrets = storageSecrets(token);
  // Its first characters ones a URL and JSON that escapes what is not ASCII encode: every state of it is stored encoded too.
  const typed = `@#\u00e9-Typed-${token}-3k!`;
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);

  t.section('popup');
  await ext.chooseRecording({ console: 'browser', storage: true });
  const chosen = await ext.waitForPopup((p) => p.record?.storage === true && p.record.console === 'browser', { what: 'Console and Storage chosen' });
  t.check(
    'the popup offers Console and Storage under Custom, says beside Storage that tokens stored there are not masked, and offers no Full site yet',
    chosen.record.preset === 'custom' && chosen.record.storageNote === true && chosen.record.summary.endsWith('console, storage') && !chosen.record.presets.includes('full'),
    JSON.stringify(chosen.record),
  );
  const started = await ext.startCapture({ label: 'background', project: PROJECT });
  const { captureId, policy } = started.state;
  await ext.waitForAttached([tabId]);
  t.check(
    'the capture pins the console and storage, on the site of the tab, with nothing turned off',
    policy?.console === 'browser' && policy.storage === 'changes' && !policy.off && h.canonical(policy.pages) === h.canonical(['blog.example.test']),
    JSON.stringify(policy),
  );

  t.section('walk');
  const eventOf = (match, what) => ext.waitForEvent((e) => e.tab === tabId && match(e), { server: ref, project: PROJECT, what, timeout: 20_000 });
  await page.goto(site.url(`/storage?token=${token}`));
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });
  await eventOf((e) => e.kind === 'idb' && e.db === 'blog', 'the schema of blog');
  await eventOf((e) => e.kind === 'storage' && e.key === 'authToken', 'the token stored');
  // Design 18, risk 7: Chrome refuses an extension's debugger the domains
  // that would report each write, which is why the agent reads storage.
  // Should a Chrome allow them, this says so, and they are turned off again
  // on the capture's session at once.
  const domains = await ext.evaluate(async (tab) => {
    const send = (method) => new Promise((resolve) => chrome.debugger.sendCommand({ tabId: tab }, method, {}, () => resolve(chrome.runtime.lastError?.message ?? 'ok')));
    const said = { DOMStorage: await send('DOMStorage.enable'), IndexedDB: await send('IndexedDB.enable') };
    for (const [domain, answer] of Object.entries(said)) if (answer === 'ok') await send(`${domain}.disable`);
    return said;
  }, tabId);
  t.limitation(
    "Chrome refuses an extension's debugger the DOMStorage and IndexedDB domains, so the agent reads storage (docs/extension.md, Limitations)",
    domains.DOMStorage !== 'ok' && domains.IndexedDB !== 'ok',
    JSON.stringify(domains),
  );
  // A person acts in the card frame, which arms its agent, as one inside an element never described.
  const card = page.frames().find((f) => f.url().includes('/storage/frame'));
  await card.click('#in-frame');
  const cardAgent = await h.waitFor(
    async () => {
      const found = await ext.evaluate(async (tab) => {
        const all = await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, func: () => ({ url: location.href, agent: globalThis.__netcapture?.state?.() ?? null }) });
        return all.map((r) => r.result).find((r) => r?.url.includes('/storage/frame')) ?? null;
      }, tabId);
      return found?.agent?.state === 'armed' ? found.agent : null;
    },
    { what: "the card frame's agent armed", timeout: 15_000 },
  );
  // Typed as a person types, a character at a time: the page stores each
  // state. The first three, which a read of storage takes in, then the rest.
  await page.type('#pw', typed.slice(0, 3), { delay: 40 });
  await eventOf((e) => e.kind === 'storage' && e.key === 'remember', 'the first characters typed, stored');
  const typedAt = Date.now();
  await page.type('#pw', typed.slice(3), { delay: 40 });
  await eventOf((e) => e.kind === 'storage' && e.key === 'remember' && e.t >= typedAt, 'what was typed, stored');

  // The worker restarts: the agent, armed again, reads its storage afresh,
  // with what was typed in its field still stored.
  await ext.closePopup();
  await ext.waitForPersisted();
  await ext.restartWorker();
  const resumed = await ext.waitForEvent((e) => e.kind === 'session' && e.resumed === true, { server: ref, project: PROJECT, what: 'the resumed session', timeout: 20_000 });
  const rebaseline = await eventOf((e) => e.kind === 'storage' && e.op === 'baseline' && e.area === 'local' && e.id.startsWith(`${resumed.boot}.`), 'the baseline after the restart');
  await page.click('#change');
  await page.waitForFunction(() => document.body.dataset.changed === '1', { polling: 50, timeout: 10_000 });
  await eventOf((e) => e.kind === 'storage' && e.op === 'clear', 'session storage cleared');
  await page.click('#db');
  await page.waitForFunction(() => document.body.dataset.db === '1', { polling: 50, timeout: 10_000 });
  await eventOf((e) => e.kind === 'idb' && e.db === 'cache' && e.op === 'schema', 'the schema of cache');
  await page.click('#drop');
  await page.waitForFunction(() => document.body.dataset.dropped === '1', { polling: 50, timeout: 10_000 });
  await eventOf((e) => e.kind === 'idb' && e.db === 'cache' && e.op === 'deleted', 'cache deleted');
  // A page's upgrade longer than the agent waits to open the database, which the agent reads meanwhile.
  await page.click('#slow');
  await page.waitForFunction(() => document.body.dataset.slow, { polling: 50, timeout: 20_000 });
  const slow = await page.evaluate(() => document.body.dataset.slow);
  await ext.stopCapture();

  t.section('read back');
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const events = har.log._events ?? [];
  const mine = events.filter((e) => e.tab === tabId);
  const storage = mine.filter((e) => e.kind === 'storage');
  // What each area held at the end, and every value it held, from the events in order.
  const areas = { local: new Map(), session: new Map() };
  const held = { local: new Map(), session: new Map() };
  for (const e of storage) {
    const area = areas[e.area];
    if (!area) continue;
    if (e.op === 'baseline') for (const item of e.detail?.items ?? []) area.set(item.key, item.valueRef ?? item.value);
    else if (e.op === 'set') area.set(e.key, e.detail?.value ?? e.detail?.valueRef ?? e.value);
    else if (e.op === 'remove') area.delete(e.key);
    else if (e.op === 'clear') area.clear();
    for (const [key, value] of area) (held[e.area].get(key) ?? held[e.area].set(key, []).get(key)).push(value);
  }
  const local = areas.local;
  const ever = (key) => held.local.get(key) ?? [];
  t.check(
    "localStorage is recorded as the page left it: theme changed to light, draft removed, a value over 8 KB by its length and digest",
    local.get('theme') === 'light' && !local.has('draft') && ever('theme').includes('dark') && ever('draft').length > 0 &&
      local.get('big')?.bytes === 12_000 && local.get('big')?.sha256 === createHash('sha256').update('b'.repeat(12_000)).digest('hex'),
    JSON.stringify(Object.fromEntries(local)),
  );
  t.check(
    'a value stored under a credential key is masked whole, a JSON leaf of one and a card number leaf by leaf, the rest of the JSON kept',
    h.canonical(local.get('password')) === h.canonical({ masked: 'password' }) &&
      ever('draft').includes('{"title":"Spring update","password":"[masked:password]"}') &&
      local.get('checkout') === '{"card":"[masked:card]","plan":"yearly"}',
    JSON.stringify({ password: local.get('password'), draft: ever('draft'), checkout: local.get('checkout') }),
  );
  t.check(
    'what was typed into the password field, which the page stored at each input, is masked in every state the capture read, its first three characters included',
    ever('remember').length > 0 && ever('remember').every((v) => h.canonical(v) === h.canonical({ masked: 'password' })),
    JSON.stringify(ever('remember')),
  );
  t.check(
    'and so where the page stored it as JSON.stringify() writes it, quotes and all, as a hook that keeps a field in localStorage does',
    ever('quoted').length > 0 && ever('quoted').every((v) => h.canonical(v) === h.canonical({ masked: 'password' })),
    JSON.stringify(ever('quoted')),
  );
  // A leaf, of a query or of JSON, is masked by what was typed from 4 characters on (SECURITY.md).
  const leafOf = { resume: (v) => new URLSearchParams(v.split('?')[1]).get('v'), form: (v) => JSON.parse(v).v };
  const unmasked = Object.entries(leafOf).flatMap(([key, leaf]) =>
    ever(key).filter((v) => {
      const got = typeof v === 'string' ? leaf(v) : null;
      return got !== '[masked:password]' && !(typeof got === 'string' && got.length < 4 && typed.startsWith(got));
    }),
  );
  t.check(
    'and in every state stored URL-encoded in a query or JSON-escaped in JSON, masked there from 4 characters on',
    ever('resume').length > 0 && ever('form').length > 0 && unmasked.length === 0,
    JSON.stringify(unmasked.length ? unmasked : { resume: ever('resume'), form: ever('form') }),
  );
  const restated = (key) => (rebaseline.detail?.items ?? []).find((item) => item.key === key);
  t.check(
    'after a worker restart, the baseline the agent reads again has what was typed still masked, which the new worker never saw typed',
    h.canonical(restated('remember')?.value) === h.canonical({ masked: 'password' }),
    JSON.stringify(restated('remember')),
  );
  t.check(
    'and masked where the page stored it encoded: URL-encoded in the query of a path, and in JSON as an escape of what is not ASCII',
    restated('resume')?.value === '/storage?step=2&v=%5Bmasked%3Apassword%5D' && restated('form')?.value === '{"step":2,"v":"[masked:password]"}',
    JSON.stringify([restated('resume'), restated('form')]),
  );
  t.check(
    'a sign-in token stored under a neutral key is recorded as it is, as docs/extension.md says of class B values',
    local.get('authToken') === secrets.bearer,
    JSON.stringify(local.get('authToken')),
  );
  t.check(
    'sessionStorage is recorded apart, and its clear as one event',
    ever('tab').length === 0 && (held.session.get('tab') ?? []).includes('one') && areas.session.size === 0 && storage.some((e) => e.area === 'session' && e.op === 'clear'),
    JSON.stringify(storage.filter((e) => e.area === 'session').map((e) => [e.op, e.key ?? null])),
  );
  const schemas = mine.filter((e) => e.kind === 'idb');
  const blog = schemas.find((e) => e.db === 'blog' && e.op === 'schema');
  const posts = blog?.detail?.stores?.find((s) => s.name === 'posts');
  const drafts = blog?.detail?.stores?.find((s) => s.name === 'drafts');
  t.check(
    "a database's schema is recorded: its version, stores, key paths, indexes and how many records each holds",
    blog?.version === 2 && blog.stores === 2 && blog.records === 3 && posts?.keyPath === 'id' && posts.autoIncrement === true && posts.count === 2 &&
      h.canonical(posts.indexes) === h.canonical([{ name: 'by_title', keyPath: 'title', unique: false, multiEntry: false }]) && drafts?.keyPath === null && drafts.count === 1,
    JSON.stringify(blog),
  );
  t.check(
    'a database created and deleted while recording is recorded as each, its compound key path included',
    h.canonical(schemas.filter((e) => e.db === 'cache').map((e) => [e.op, e.detail?.stores?.[0]?.keyPath ?? null])) === h.canonical([['schema', ['kind', 'id']], ['deleted', null]]),
    JSON.stringify(schemas.map((e) => [e.op, e.db, e.version])),
  );
  t.check(
    'the card frame, inside an element never described, is armed as such, and nothing of its storage or databases is recorded',
    cardAgent.frameIgnored === true && cardAgent.storage === false && !mine.some((e) => (e.kind === 'storage' || e.kind === 'idb') && /cdn\.example\.test/.test(e.origin ?? '')),
    JSON.stringify({ cardAgent, origins: [...new Set(mine.filter((e) => e.kind === 'storage' || e.kind === 'idb').map((e) => e.origin))] }),
  );
  t.check(
    "a page's upgrade that outlasts the agent's wait for its database is never held up after: the page's delete then goes through, unblocked",
    slow === 'deleted',
    String(slow),
  );
  const logs = mine.filter((e) => e.kind === 'log');
  const refused = logs.find((e) => e.source === 'security' && /cdn\.example\.test.*image\.png/.test(e.text ?? ''));
  t.check(
    "the browser's message that its CSP refused the image is recorded, the password in the image's URL masked",
    refused?.level === 'error' && refused.text.includes('password=%5Bmasked%3Apassword%5D') && refused.page === har.log.entries.find((x) => x.request.url.includes(`/storage?token=${token}`))?.pageref,
    JSON.stringify(logs),
  );
  t.check(
    "no message of a failed request that is an entry already, and nothing the page's scripts logged",
    !logs.some((e) => e.source === 'network' && e.req && har.log.entries.some((x) => x._requestId === e.req)) && !logs.some((e) => (e.text ?? '').includes(token) && !e.text.includes('image.png')),
    JSON.stringify(logs.map((e) => [e.source, e.text])),
  );
  const setter = har.log.entries.find((e) => e.request.url.includes(`/storage/cookie?token=${token}`));
  const sender = har.log.entries.find((e) => e.request.url.includes(`/storage/api?token=${token}`));
  const cookie = (list, name) => (list ?? []).find((c) => c.name === name);
  t.check(
    'each cookie a response set says its SameSite, and one Chrome refused says why',
    cookie(setter?.response.cookies, 'nc_store')?.sameSite === 'Strict' && cookie(setter?.response.cookies, 'nc_store')?.httpOnly === true &&
      h.canonical(cookie(setter?.response.cookies, 'nc_refused')?._blocked) === h.canonical(['SameSiteNoneInsecure']),
    JSON.stringify(setter?.response.cookies),
  );
  t.check(
    'each cookie a request sent carries its attributes as Chrome holds it, and one it withheld is listed apart, without its value',
    h.canonical(cookie(sender?.request.cookies, 'nc_store')) ===
      h.canonical({ name: 'nc_store', value: storageCookie(token), domain: 'blog.example.test', path: '/', httpOnly: true, secure: false, sameSite: 'Strict' }) &&
      h.canonical(cookie(sender?.request._blockedCookies, 'nc_scoped')) === h.canonical({ name: 'nc_scoped', domain: 'blog.example.test', path: '/storage/scoped', httpOnly: false, secure: false, _blocked: ['NotOnPath'] }),
    JSON.stringify({ cookies: sender?.request.cookies, blocked: sender?.request._blockedCookies }),
  );

  t.section('lines');
  const listed = await h.cli(['events', captureId, '--project', PROJECT, '--kind', 'log,storage,idb'], { url: ref.url });
  t.note(listed.trim().split('\n').slice(0, 6).join(' | '));
  t.check(
    '`events --kind log,storage,idb` prints each by what it says: a message by its level, source and text, a change by its area, key and value, a schema by its database',
    /log\s+error security\s+".*image/.test(listed) &&
      /storage\s+local set\s+"password" = <masked password>\s+http:\/\/blog\.example\.test:\d+/.test(listed) &&
      /storage\s+local set\s+"big" = <11\.7K>/.test(listed) &&
      /idb\s+schema "blog" v2\s+2 stores, 3 records/.test(listed) &&
      /idb\s+deleted "cache"/.test(listed),
    listed.split('\n').filter((l) => /storage|idb|log/.test(l)).slice(0, 12).join(' | '),
  );
  const timeline = await h.cli(['timeline', captureId, '--project', PROJECT, '--limit', '400'], { url: ref.url });
  t.check(
    '`timeline` lists them in time with the requests',
    /storage\s+local set\s+"theme" = "light"/.test(timeline) && /idb\s+schema "cache" v1/.test(timeline) && /r\d+.*\/storage\/api/.test(timeline),
    timeline.split('\n').filter((l) => /storage|idb|\/storage\//.test(l)).slice(0, 10).join(' | '),
  );

  t.section('never recorded');
  const harText = JSON.stringify(har);
  const serverText = await storedOn(dataDir);
  const kept = await ext.storedText();
  const masked = { password: secrets.password, draftPassword: secrets.draftPassword, card: secrets.card, blocked: secrets.blocked, typed, cardFrame: storageFrameSecret(token) };
  // What was typed, as each state the page stored from six characters on ("@#\u00e9-Ty"), shorter ones being too common to look for.
  for (let n = 6; n < typed.length; n++) masked[`typed[0:${n}]`] = typed.slice(0, n);
  const never = { record: secrets.record, console: secrets.console };
  // As it is, URL-encoded, and as JSON writes it, what is not ASCII as escapes too; each also as it is inside the JSON these texts are.
  const json = (value) => JSON.stringify(value).slice(1, -1);
  const forms = (value) =>
    [value, encodeURIComponent(value), json(value), json(value).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)].flatMap((form) => [form, json(form)]);
  const found = Object.entries({ ...masked, ...never }).filter(([, value]) => [harText, serverText, kept].some((text) => forms(value).some((form) => text.includes(form))));
  t.check(
    "no value masking hides (stored passwords, a card number, the password typed and each state of it the page stored, as it is or encoded, the one in the refused image's URL) and nothing never recorded (a database's records, what scripts logged) is anywhere, as it is, URL-encoded or JSON-escaped: the HAR download, the server's files or the extension's store",
    found.length === 0 && harText.includes(secrets.bearer),
    found.map(([name]) => name).join(', ') || 'none found',
  );
  t.check('the netcapture secret is nowhere in the HAR or on the server', !harText.includes(h.SECRET) && !serverText.includes(h.SECRET), 'checked');
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');

  // --- what reading storage costs ------------------------------------------------------
  t.section('cost');
  const heavy = {
    '1M characters': await h.openPage(browser, site.url(`/storage/heavy?token=${token}-a&keys=1000&size=1000&records=${RECORDS}`, 'app')),
    '2M characters': await h.openPage(browser, site.url(`/storage/heavy?token=${token}-b&keys=200&size=10000&records=${FEWER}`, 'cdn')),
    'escaped values': await h.openPage(browser, site.url(`/storage/heavy?token=${token}-e&keys=100&size=1000&records=1000&escaped=${ESCAPED}`, 'pay')),
  };
  /** The pages whose databases are past what the agent counts. */
  const counted = ['1M characters', '2M characters'];
  // Writing 500,000 records takes the page 25 seconds on the Mac and on GitHub's runner alike, and twice that on a loaded machine.
  for (const p of Object.values(heavy)) await p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 90_000 });
  // A password typed before Start into the third, which the page keeps,
  // URL-encoded, in one of its values full of escapes: once its agent
  // knows it, it looks at each of them, and masks that one.
  const escTyped = `Esc@${token}#9`;
  await heavy['escaped values'].bringToFront();
  await heavy['escaped values'].type('#pw', escTyped, { delay: 5 });
  // A password typed before Start, still in its field, which the page
  // stored: the first page goes, so that this one's agent is the one that
  // reads the storage of its origin first.
  await page.close();
  const preTyped = `Pre-${token}-8m!`;
  const pre = await h.openPage(browser, site.url(`/storage?token=${token}-p`));
  await pre.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });
  await pre.type('#pw', preTyped, { delay: 20 });
  const preTab = await ext.tabIdOf(pre);
  // Chosen in the popup over the page Start is clicked over, the last opened: the sites hold while it stays open.
  const over = heavy['2M characters'];
  await ext.chooseRecording({ console: 'off', storage: true }, { page: over });
  await ext.choosePages('all', { page: over });
  const second = await ext.startCapture({ label: 'background cost', project: PROJECT, activePage: over });
  t.check('the second capture records storage on every site', second.state.policy?.storage === 'changes' && second.state.policy.pages === 'all', JSON.stringify(second.state.policy?.pages));
  const tabs = {};
  for (const [name, p] of Object.entries(heavy)) tabs[name] = await ext.tabIdOf(p);
  await ext.waitForAttached([...Object.values(tabs), preTab]);
  const agentOf = (id, reset = false) =>
    ext.evaluate(
      async (tab, again) => {
        const [top] = await chrome.scripting.executeScript({ target: { tabId: tab }, args: [again], func: (clear) => ({ state: globalThis.__netcapture?.state?.() ?? null, stats: globalThis.__netcapture?.stats?.({ reset: clear }) ?? null }) });
        return top.result;
      },
      id,
      reset,
    );
  /** read() and diff() timed in the agent's world, `n` times: the median and the slowest, in ms. */
  const bench = (id, n) =>
    ext.evaluate(
      async (tab, times) => {
        const [top] = await chrome.scripting.executeScript({
          target: { tabId: tab },
          args: [times],
          func: (count) => {
            const S = globalThis.netcaptureStorage;
            let last = S.read('local');
            const ms = [];
            for (let i = 0; i < count; i++) {
              const started = performance.now();
              const now = S.read('local');
              S.diff(last, now);
              last = now;
              ms.push(performance.now() - started);
            }
            ms.sort((a, b) => a - b);
            return { keys: last.total, p50: ms[Math.floor(ms.length / 2)], max: ms.at(-1), limits: { share: S.LIMITS.share, maxMs: S.LIMITS.maxMs } };
          },
        });
        return top.result;
      },
      id,
      n,
    );
  /** How long Chrome's own count of the heavy store holds it, `n` times, in the agent's world: the median and the slowest, in ms. */
  const fullCount = (id, n) =>
    ext.evaluate(
      async (tab, times) => {
        const [top] = await chrome.scripting.executeScript({
          target: { tabId: tab },
          args: [times],
          func: async (count) => {
            const db = await new Promise((resolve, reject) => {
              const req = indexedDB.open('heavy');
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            const ms = [];
            let records = 0;
            for (let i = 0; i < count; i++) {
              const started = performance.now();
              records = await new Promise((resolve) => {
                const req = db.transaction('rows').objectStore('rows').count();
                req.onsuccess = () => resolve(req.result);
              });
              ms.push(performance.now() - started);
            }
            db.close();
            ms.sort((a, b) => a - b);
            return { records, p50: ms[Math.floor(ms.length / 2)], max: ms.at(-1) };
          },
        });
        return top.result;
      },
      id,
      n,
    );
  /**
   * The agent's own schema read, `n` times, in its world, of an origin whose
   * only database is `heavy`: how long each count held the store, as the
   * agent measures it (the median and the slowest, in ms), and what it said
   * of the store.
   */
  const counts = (id, n) =>
    ext.evaluate(
      async (tab, times) => {
        const [top] = await chrome.scripting.executeScript({
          target: { tabId: tab },
          args: [times],
          func: async (count) => {
            const ms = [];
            let store = null;
            for (let i = 0; i < count; i++) {
              const report = await globalThis.netcaptureStorage.schema({ held: (held) => ms.push(held) });
              store = report?.databases.find((db) => db.name === 'heavy')?.stores?.[0] ?? null;
            }
            ms.sort((a, b) => a - b);
            return { n: ms.length, p50: ms[Math.floor(ms.length / 2)], max: ms.at(-1), store, cap: globalThis.netcaptureStorage.LIMITS.countKeys };
          },
        });
        return top.result;
      },
      id,
      n,
    );
  const measure = async (label) => {
    const out = {};
    for (const [name, id] of Object.entries(tabs)) {
      await heavy[name].bringToFront();
      await h.waitFor(async () => (await agentOf(id))?.state?.storage, { what: `the agent reading storage on the ${name} page`, timeout: 20_000 });
      await agentOf(id, true);
      const from = Date.now();
      // A person's change now and then, which the next read sends, and a
      // database created or deleted, which has the agent read the schemas.
      for (let at = 0; at < COST_MS; at += 3000) {
        await heavy[name].click('#touch');
        await h.sleep(3000);
      }
      const elapsed = Date.now() - from;
      const stats = (await agentOf(id)).stats ?? {};
      const read = stats.storage ?? null;
      const hold = stats['schema-hold'] ?? null;
      // Each value the agent handed the masker, and how long it took.
      const mask = stats['storage-mask'] ?? null;
      out[name] = { elapsed, read, hold, mask, bench: await bench(id, 20), share: read ? (read.mean * read.n) / elapsed : null };
      // The origin's other databases gone (touch, and the card frame's on the
      // second's origin), and the agent's read of the schemas that asks for
      // over: its count of the heavy store alone, 10 times.
      await heavy[name].evaluate(async () => {
        for (const { name: db } of await indexedDB.databases()) {
          if (db !== 'heavy') await new Promise((resolve) => (indexedDB.deleteDatabase(db).onsuccess = () => resolve()));
        }
      });
      await h.sleep(2500);
      out[name].counts = await counts(id, 10);
      out[name].fullCount = await fullCount(id, 3);
      const { counts: c, fullCount: full } = out[name];
      t.note(`${label} ${name}: ${read?.n ?? 0} reads in ${elapsed} ms, p50 ${read?.p50?.toFixed(2)} ms, p95 ${read?.p95?.toFixed(2)} ms, max ${read?.max?.toFixed(2)} ms, ${((out[name].share ?? 0) * 100).toFixed(3)}% of the main thread; read and diff alone p50 ${out[name].bench.p50.toFixed(2)} ms`);
      if (mask) t.note(`${label} ${name}: ${mask.n} values masked, each p50 ${mask.p50.toFixed(2)} ms, max ${mask.max.toFixed(2)} ms`);
      if (hold) t.note(`${label} ${name}: while recording, ${hold.n} store counts, each holding its store p50 ${hold.p50.toFixed(1)} ms, p95 ${hold.p95.toFixed(1)} ms, max ${hold.max.toFixed(1)} ms`);
      t.note(`${label} ${name}: the agent's count of the store of ${full.records} records, ${c.n} times, said ${JSON.stringify(c.store?.countOver !== undefined ? { countOver: c.store.countOver } : { count: c.store?.count })} and held it p50 ${c.p50?.toFixed(1)} ms, max ${c.max?.toFixed(1)} ms; Chrome's own count of it p50 ${full.p50.toFixed(1)} ms`);
    }
    return out;
  };
  const measured = await measure('as is');
  for (const p of Object.values(heavy)) await p.emulateCPUThrottling(4);
  const slowed = await measure('CPU slowed 4x');
  for (const p of Object.values(heavy)) await p.emulateCPUThrottling(null);
  await ext.stopCapture();
  const secondHar = await h.cliGetHar(second.state.captureId, { url: ref.url, project: PROJECT });
  const preBaseline = (secondHar.log._events ?? []).find((e) => e.tab === preTab && e.kind === 'storage' && e.op === 'baseline' && e.area === 'local');
  const preRemember = (preBaseline?.detail?.items ?? []).find((item) => item.key === 'remember');
  const secondText = JSON.stringify(secondHar);
  t.check(
    "a password typed before Start, which the page stored, is masked in the baseline of the tab's storage, and nowhere in the capture, nor the one the third heavy page keeps URL-encoded",
    h.canonical(preRemember?.value) === h.canonical({ masked: 'password' }) && [preTyped, escTyped].every((pw) => !secondText.includes(pw) && !secondText.includes(encodeURIComponent(pw))),
    JSON.stringify(preRemember),
  );
  await writeFile(join(t.dir, 'background-cost.json'), JSON.stringify({ chrome: second.state.policy?.chrome, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, measured, slowed }, null, 2));
  for (const [label, all] of Object.entries({ 'as is': measured, 'slowed 4x': slowed })) {
    for (const name of counted) {
      const m = all[name];
      t.check(
        `${label}, ${name}: the agent reads storage at most once a second, and the reads take a small share of the main thread`,
        m.read && m.read.n >= 2 && m.read.n <= Math.ceil(m.elapsed / 1000) + 2 && m.share < 0.02,
        JSON.stringify(m),
      );
    }
    // A read that masks a value of 200,000 characters costs what it costs
    // on the machine. The agent waits after a read as long as it took over
    // its share (0.4%), at most 10 s, so its reads take that share at most,
    // and beyond it a read for every 10 s and the first: no machine's speed
    // changes that, where reading once a second, as when a read costs
    // nothing, would take several times as much.
    const escaped = all['escaped values'];
    const { share: most, maxMs } = escaped.bench.limits;
    t.check(
      `${label}, escaped values: the agent reads storage at most once a second, and less often as a read costs more, so that the reads take at most ${most * 100}% of the main thread, a read every ${maxMs / 1000} s and the first apart`,
      escaped.read?.n >= 1 &&
        escaped.read.n <= Math.ceil(escaped.elapsed / 1000) + 2 &&
        escaped.share <= most + ((escaped.elapsed / maxMs + 2) * escaped.read.max) / escaped.elapsed,
      JSON.stringify(escaped),
    );
    // What the agent says of itself: of the three values full of escapes,
    // all written again at each change, it hands the masker only the one
    // that holds the password, so at most one a read; and none on a page
    // where no credential was typed.
    t.check(
      `${label}: on the page with a password typed before Start, the agent masks one value a read at most, the one that holds it, of three full of escapes written again at each change, and on the others none`,
      escaped.mask?.n >= 1 && escaped.mask.n <= escaped.read.n && counted.every((name) => !all[name].mask),
      JSON.stringify({ read: escaped.read, mask: escaped.mask }),
    );
    const big = all['1M characters'];
    const fewer = all['2M characters'];
    t.check(
      `${label}: the agent reads the schemas again as the list of databases changes`,
      Object.values(all).every((m) => m.hold && m.hold.n >= 2),
      JSON.stringify(Object.fromEntries(Object.entries(all).map(([name, m]) => [name, m.hold]))),
    );
    // What the agent says of itself: it stopped at its cap. And what it
    // costs, which no machine's speed changes the shape of: a count that
    // stops at the cap holds a store of 25 times the records no longer
    // than one of twice the cap, where Chrome's own count of every record
    // holds it longer as the store grows (the notes give both).
    const capped = (m, records) => m.fullCount?.records === records && m.counts?.n === 10 && m.counts.store?.countOver === m.counts.cap && m.counts.store.count === undefined;
    t.check(
      `${label}: the agent's count of a store of ${RECORDS} records, and of one of ${FEWER}, stops at its cap and says so, and holds the larger store no longer than the smaller: a median at most twice the smaller's and 1 ms`,
      capped(big, RECORDS) && capped(fewer, FEWER) && big.counts.p50 <= 2 * fewer.counts.p50 + 1,
      JSON.stringify({ [RECORDS]: { counts: big.counts, fullCount: big.fullCount }, [FEWER]: { counts: fewer.counts, fullCount: fewer.fullCount } }),
    );
  }
  const heavySchemas = (secondHar.log._events ?? []).filter((e) => e.kind === 'idb' && e.op === 'schema' && e.db === 'heavy');
  t.check(
    `the capture records each heavy store as holding more than the agent counts: countOver 10000, for ${RECORDS} records and for ${FEWER}`,
    counted.every((name) => heavySchemas.some((e) => e.tab === tabs[name] && e.recordsOver === true && e.detail?.stores?.[0]?.countOver === 10_000 && e.detail.stores[0].count === undefined)),
    JSON.stringify(heavySchemas.map((e) => [e.tab, e.records, e.recordsOver, e.detail?.stores])),
  );
});

/** Every file under `dir`, as one text, gzip-compressed files read uncompressed, to look for what must not be there. */
async function storedOn(dir) {
  const out = [];
  const walk = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      const bytes = await readFile(path);
      out.push((bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString('utf8'));
    }
  };
  await walk(dir);
  return out.join('\n');
}
