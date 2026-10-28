// The screens and coverage reports in real Chrome: the fixture site's blog
// admin walked through with Standard, and read back with `netcapture
// screens`, `screen` and `coverage` (cli/inventory/screens.mjs and
// coverage.mjs).
//
//   node test/e2e/scenarios/screens.mjs
//
// The dashboard (/admin on blog.example.test) links to the posts, the
// settings, two authors' pages, a help page on another site, an editor's
// address and a logout; it has two hash routes, two clickable anchors
// (`href="#"`) that one handler on their paragraph answers, as a page
// delegates its clicks, and a button its script adds, which only an outline
// sees. A person opens the #/stats route, refreshes the stats with one of
// the anchors, opens the posts, searches them (a GET form the page answers
// itself), opens a post's edit page, previews it with its anchor, types a
// title and saves it: a multipart form POSTed with `_method=patch` and a
// CSRF token, which the site redirects to the dashboard.
//
// Read back, the screens are the dashboard, its route, the posts and the
// edit page's template, each with its visits, the edit page's form with its
// override, fields and the CSRF field by name only; and coverage names what
// the walk never did: the Bulk edit anchor and the scripted button never
// clicked, each once though the dashboard's route showed them too, the
// route, the settings and the authors' pages never visited,
// the Archive form and the Delete link (marked destructive) never sent, the
// checkbox no request carried, and skips the other site, the mailto: link
// and the logout. Neither the title typed nor the CSRF token's value is in
// anything the reports print.

import { adminCsrf } from '../../site/server.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';

await h.scenario('screens', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('sc');
  const TITLE = `Spring update ${token}`;
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const counted = (p, name, n = 1) => p.waitForFunction((k, m) => Number(document.body.dataset[k] || 0) >= m, { polling: 50, timeout: 15_000 }, name, n);
  // A person's pause after the page answered: the agent takes at most one outline a second.
  const beat = () => h.sleep(1200);

  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  const record = await ext.chooseRecording({ preset: 'standard' });
  const started = await ext.startCapture({ label: 'blog admin', project: PROJECT });
  await ext.waitForAttached([tabId]);
  const { captureId, policy } = started.state;
  t.check('the capture records Standard: actions and outlines on the blog', record.preset === 'standard' && policy?.actions === true && policy.outlines === true && h.canonical(policy.pages) === h.canonical(['blog.example.test']), JSON.stringify(policy));
  const outlineOf = (match, what) => ext.waitForEvent((e) => e.kind === 'outline' && e.tab === tabId && match(e), { server: ref, project: PROJECT, what, timeout: 20_000 });

  // --- the walk -----------------------------------------------------------------
  await page.goto(site.url(`/admin?token=${token}`));
  await ready(page);
  await outlineOf((e) => e.reason === 'load' && /\/admin\?/.test(e.url ?? ''), "the dashboard's load outline");
  await beat();
  await page.click('#stats-link');
  await counted(page, 'routed');
  // The route's outline, which the coverage checks need, whenever the page settles: no fixed pause can promise it. A
  // trigger the agent folded into a later outline is recorded as skipped (docs/events.md): the outline taken is waited for.
  await outlineOf((e) => !e.skipped && /#\/stats$/.test(e.url ?? ''), "the route's outline");
  await page.click('#refresh');
  await counted(page, 'refreshed');
  await ext.waitForEvent((e) => e.kind === 'click' && e.name === 'Refresh stats', { server: ref, project: PROJECT, what: "the refresh's click", timeout: 20_000 });
  await Promise.all([page.waitForNavigation(), page.click('#posts')]);
  await ready(page);
  await outlineOf((e) => e.reason === 'load' && /\/admin\/posts\?/.test(e.url ?? ''), "the posts' load outline");
  await page.click('#q');
  await page.keyboard.type('spring');
  await page.click('#go');
  await beat();
  await Promise.all([page.waitForNavigation(), page.click('a[href^="/admin/posts/2/edit"]')]);
  await ready(page);
  await page.click('#preview');
  await counted(page, 'previewed');
  await page.click('#title', { count: 3 });
  await page.keyboard.type(TITLE);
  await Promise.all([page.waitForNavigation(), page.click('#save')]);
  await ready(page);
  await ext.waitForAllRecorded(['/admin/api/stats', '/admin/posts/2?token=', `/admin?token=${token}&saved=2`], { server: ref, project: PROJECT, timeout: 20_000 });
  await ext.stopCapture();

  const saved = site.requests.find((r) => r.method === 'POST' && r.path.startsWith('/admin/posts/2?'));
  t.check(
    'the post was saved as the form says: multipart, with its _method, CSRF token and title, and no checkbox',
    !!saved && /name="_method"\r\n\r\npatch\r\n/.test(saved.body) && saved.body.includes(adminCsrf(token)) && saved.body.includes(TITLE) && !saved.body.includes('post[featured]'),
    saved?.body?.slice(0, 600),
  );
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  const events = har.log._events ?? [];
  const kinds = (kind) => events.filter((e) => e.kind === kind);
  t.check(
    'the capture holds the walk: its navigations, the route among them, its clicks, the search submitted, and outlines',
    kinds('navigate').some((e) => e.how === 'same-document' && /#\/stats$/.test(e.url)) &&
      kinds('click').some((e) => e.name === 'Refresh stats') &&
      kinds('click').some((e) => e.name === 'Preview') &&
      kinds('submit').some((e) => e.method === 'GET' && /\/admin\/posts/.test(e.action ?? '')) &&
      kinds('submit').some((e) => e.override === 'PATCH') &&
      kinds('outline').length >= 3,
    JSON.stringify(events.map(({ kind, how, name, url, reason }) => ({ kind, how, name, url, reason }))),
  );

  // --- the reports --------------------------------------------------------------
  const blog = site.origin('blog');
  const cli = (...args) => h.cli([...args, '--project', PROJECT], { url: ref.url });
  const screensText = await cli('screens');
  const screens = JSON.parse(await cli('screens', '--format', 'json')).screens;
  const byPath = (path) => screens.find((s) => s.origin === blog && s.path === path);
  t.section('screens');
  t.check(
    'screens: the dashboard, its #/stats route, the posts and the edit page by its template, each with its visits',
    JSON.stringify(screens.filter((s) => s.origin === blog).map((s) => [s.path, s.visits])) ===
      JSON.stringify([['/admin', 2], ['/admin#/stats', 1], ['/admin/posts', 1], ['/admin/posts/{postId}/edit', 1], ['/blank', 1]]) &&
      byPath('/admin').from.html === 2 && byPath('/admin').from.outlines >= 1 &&
      byPath('/admin').title === 'Dashboard – Blog admin',
    `${screensText}\n${JSON.stringify(screens.map((s) => [s.path, s.visits, s.from]))}`,
  );
  const edit = byPath('/admin/posts/{postId}/edit');
  const form = edit?.forms.find((f) => f.name === 'Edit post');
  t.check(
    "the edit page's form: sent as PATCH by its _method, its fields by name and type, the CSRF field by name only, submitted once",
    form?.method === 'POST' && form.override === 'PATCH' && form.action.path === '/admin/posts/{postId}' && form.enctype === 'multipart/form-data' &&
      JSON.stringify(form.fields.map((f) => `${f.name}:${f.type}`)) === JSON.stringify(['post[title]:text', 'post[body]:textarea', 'post[status]:select', 'post[featured]:checkbox', 'post[cover]:file']) &&
      JSON.stringify(form.tokens) === JSON.stringify(['_csrf']) &&
      JSON.stringify(edit.submits.map((s) => [s.method, s.path, s.count])) === JSON.stringify([['PATCH', '/admin/posts/{postId}', 1]]),
    JSON.stringify(edit),
  );
  const screenText = await cli('screen', 'GET /admin/posts/{postId}/edit');
  const screenLines = screenText.trimEnd().split('\n');
  t.check(
    'screen prints the edit page whole: its form, its CSRF field by name, the Preview anchor clicked, and the save it called',
    screenLines[0] === `GET ${blog}/admin/posts/{postId}/edit · "Edit post 2 – Blog admin" · 1 visit in 1 capture` &&
      screenLines.includes('  "Edit post"  PATCH /admin/posts/{postId} ?token  (multipart/form-data, via _method)') &&
      screenLines.includes('    tokens  _csrf  (names only)') &&
      screenLines.includes('  link "#" "Preview"  (clickable anchor)  clicked 1×') &&
      screenLines.includes('submitted  PATCH /admin/posts/{postId} 1×'),
    screenText,
  );

  t.section('coverage');
  const coverageText = await cli('coverage');
  const lines = coverageText.trimEnd().split('\n');
  const coverage = JSON.parse(await cli('coverage', '--format', 'json')).coverage;
  const has = (pattern) => lines.some((l) => pattern.test(l));
  // The route's outline shows the dashboard's controls too: each is listed once, with both screens.
  const onPaths = (name) => JSON.stringify(coverage.neverClicked.find((c) => c.name === name)?.on.map((o) => o.path));
  t.check(
    'coverage names the clickable anchor never clicked, and the button only an outline saw, once for the dashboard and its route, and not the anchors that were; the rows\' Delete buttons marked destructive',
    has(/^never clicked {4}link "#" "Bulk edit" on \/admin and 1 more screen \(clickable anchor; no click recorded\)$/) &&
      has(/^ {17}button "Export CSV" on \/admin and 1 more screen \(outline; no click recorded\)$/) &&
      has(/^ {17}button "Edit" on \/admin\/posts \(page HTML and outline; no click recorded\)$/) &&
      has(/^ {17}button "Delete" on \/admin\/posts \(page HTML and outline; no click recorded\) {2}⚠ destructive$/) &&
      coverage.neverClicked.find((c) => c.name === 'Delete')?.destructive === true &&
      onPaths('Bulk edit') === JSON.stringify(['/admin', '/admin#/stats']) &&
      !coverage.neverClicked.some((c) => c.name === 'Refresh stats' || c.name === 'Preview') &&
      coverage.clicksRecorded === 1 && coverage.controlsNotKnown === 0,
    coverageText,
  );
  // The dashboard's route was outlined with the links the dashboard has: they are on two screens, one link each.
  t.check(
    'coverage names the links never followed: a hash route, the settings, the authors\' pages by their template',
    has(/^never visited {4}GET \/admin#\/activity +link "Activity" on \/admin and 1 more screen \(1 capture\)$/) &&
      has(/^ {17}GET \/admin\/settings \?token +link "Settings" on \/admin and 1 more screen \(1 capture\)$/) &&
      has(/^ {17}GET \/admin\/users\/\{userId\} \?token +2 links on \/admin and 1 more screen, none followed$/) &&
      coverage.neverVisited.length === 3,
    coverageText,
  );
  t.check(
    'coverage names the forms and requests never sent, the Delete link marked destructive, and the checkbox the save did not carry',
    has(/^never submitted {2}DELETE \/admin\/posts\/\{postId\} +link data-method=delete "Delete" on \/admin\/posts\/\{postId\}\/edit {2}⚠ destructive$/) &&
      has(/^ {17}POST \/admin\/posts\/\{postId\}\/archive +form "Archive" on \/admin\/posts\/\{postId\}\/edit \(field: reason\)$/) &&
      has(/^partly {11}form "Edit post" on \/admin\/posts\/\{postId\}\/edit: field "post\[featured\]" never sent$/) &&
      lines.at(-1) === 'skipped 1 external, 1 mailto:, 1 logout',
    coverageText,
  );
  const everything = [screensText, JSON.stringify(screens), screenText, coverageText, JSON.stringify(coverage)].join('\n');
  t.check(
    'neither the title typed nor the CSRF token\'s value is in anything the screen reports print',
    !everything.includes(TITLE) && !everything.includes(adminCsrf(token)) && everything.includes('"_csrf"'),
    JSON.stringify({ title: everything.includes(TITLE), csrf: everything.includes(adminCsrf(token)) }),
  );
});
