// WACZ export in real Chrome: the fixture site's archive page (/archive on
// blog.example.test) recorded with every body kept, and exported with
// `netcapture export <id> --format wacz` (cli/wacz.mjs).
//
//   node test/e2e/scenarios/wacz.mjs
//
// The page gives Chrome's responses in each form a WARC record must undo
// (see pages.archive in test/site/server.mjs): a stylesheet revalidated on
// the second visit, a 304 Chrome reports with the body it kept; a script
// sent gzip-compressed and a text in windows-1252, both of which Chrome
// hands over decoded; an image through a redirect, and one inlined as
// data:; a session cookie the later requests send back; a JSON POST and a
// urlencoded PUT, a POST to another origin that needs a preflight, a
// beacon, and an aborted request; and a sign-in form whose password the
// extension masks, answered with a page loaded by POST.
//
// Read back from the WACZ: every index line's offset and length a gzip
// member holding one complete record with its digests, the revalidated
// stylesheet as the 200 it stands for, the script's and the text's bodies
// as the bytes of their decoded text in UTF-8 and the image's as its bytes,
// with the headers that say so, the redirect, the lookup keys of the POST
// and the PUT as ReplayWeb.page computes them from what the site received,
// what was left out and why, the pages (not the one loaded by POST), the
// cookie and the password nowhere, and netcapture's secret nowhere; the
// cookie kept with --secrets keep; and the same records exported from the
// capture's HAR with --file.

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ARCHIVE_LEGACY_TEXT, PNG, archiveCookie, archiveScript, archiveStyle } from '../../site/server.mjs';
import { lookupKey } from '../../../cli/wacz.mjs';
import { digestsHold, parseCdx, parseHttp, plainOf, readWacz, recordAt } from '../../../cli/tests/wacz-read.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const TOKEN = 'wacz';
const PASSWORD = 'wacz-password-41';

await h.scenario('wacz', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, bodies: 'all', maxBodyBytes: 5_000_000 });
  const page = await h.openPage(browser, site.url('/blank'));
  const tabId = await ext.tabIdOf(page);
  const started = await ext.startCapture({ label: 'archive', project: PROJECT });
  const id = started.state.captureId;
  await ext.waitForAttached([tabId]);
  const ready = () => page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });

  await page.goto(site.url(`/archive?token=${TOKEN}&visit=1`));
  await ready();
  await page.click('#user');
  await page.keyboard.type('ada');
  await page.click('#password');
  await page.keyboard.type(PASSWORD);
  await Promise.all([page.waitForNavigation(), page.click('#go')]);
  await ready();
  await Promise.all([page.waitForNavigation(), page.click('#back')]);
  await ready();
  await ext.stopCapture();

  // --- what Chrome recorded ---------------------------------------------------------
  const har = await h.cliGetHar(id, { url: ref.url, project: PROJECT });
  const entries = har.log.entries;
  const all = (part) => entries.filter((e) => e.request.url.includes(part));
  const styles = all('/archive/style.css');
  t.section('the capture');
  t.check(
    'every body was kept, and the stylesheet was revalidated on the second visit: a 304 with the body Chrome kept',
    har.log._capture.policy?.bodies === 'all' && styles.length === 2 && styles[0].response.status === 200 && styles[1].response.status === 304 && styles[1].response.content.text === archiveStyle(TOKEN),
    JSON.stringify(styles.map((e) => [e.response.status, e.response.content.text])),
  );
  const script = all('/archive/app.js')[0];
  const legacy = all('/archive/legacy.txt')[0];
  t.check(
    'Chrome hands over the gzip-compressed script and the windows-1252 text decoded',
    script?.response.content.text === archiveScript(TOKEN) &&
      script.response.headers.some((x) => /^content-encoding$/i.test(x.name) && x.value === 'gzip') &&
      legacy?.response.content.text === ARCHIVE_LEGACY_TEXT,
    JSON.stringify([script?.response.content.text?.slice(0, 40), legacy?.response.content.text]),
  );
  const preflights = entries.filter((e) => e._resourceType === 'Preflight' || (e.request.method === 'OPTIONS' && e.request.url.includes('/archive/api')));
  const dataUrls = all('data:image/gif');
  if (!preflights.length) t.note('Chrome reported no preflight entry for the cross-origin POST');
  if (!dataUrls.length) t.note('Chrome reported no request for the data: image');

  // --- the export -----------------------------------------------------------------------
  t.section('export --format wacz');
  const dir = await h.newDir('wacz');
  const file = join(dir, 'archive.wacz');
  const said = await h.cli(['export', id, '--format', 'wacz', '--project', PROJECT, '--out', file], { url: ref.url });
  const bytes = await readFile(file);
  const wacz = readWacz(bytes);
  const lines = wacz.index.map(parseCdx);
  t.log(said);
  t.check(
    'the export reads the capture through the chunk views and writes the WACZ',
    /^reading \d+ requests in \d+ chunks?\nwrote .*archive\.wacz \([\d.]+K\)\n/.test(said) && wacz.datapackage.wacz_version === '1.1.1' && wacz.datapackage.netcapture.captureId === id,
    said.split('\n').slice(0, 2).join(' / '),
  );
  const unzip = spawnSync('unzip', ['-v']).status === 0 ? spawnSync('unzip', ['-t', file], { encoding: 'utf8' }) : null;
  if (unzip) t.check('unzip -t finds no error', unzip.status === 0, unzip.stdout.split('\n').slice(-2).join(' '));
  else t.note('no unzip on this machine: the ZIP is checked by the tests\' reader only');
  const holds = lines.every((line) => {
    const record = recordAt(wacz.warc, line);
    return record.rest.length === 0 && record.headers.get('warc-type') === 'response' && record.headers.get('warc-target-uri') === line.json.url && record.headers.get('warc-payload-digest') === line.json.digest;
  });
  t.check(
    'each index line\'s offset and length is a gzip member holding one complete response record; every record\'s digests hold',
    holds && wacz.records.every(digestsHold) && wacz.records.length === lines.length * 2,
    `${lines.length} lines, ${wacz.records.length} records`,
  );
  /** The response record of the nth request (in time) whose URL, on the blog host, begins with `path`. */
  const response = (path, nth = 0) => {
    const line = lines.filter((l) => l.json.url.startsWith(`${site.origin('blog')}${path}`)).sort((a, b) => a.timestamp.localeCompare(b.timestamp))[nth];
    if (!line) return null;
    const record = recordAt(wacz.warc, line);
    const http = parseHttp(record.block);
    const header = (name) => http.headers.find(([n]) => n.toLowerCase() === name)?.[1];
    return { line, record, http, header };
  };
  const css = [response('/archive/style.css', 0), response('/archive/style.css', 1)];
  t.check(
    'the revalidated stylesheet is written as the 200 it stands for, saying it was a 304, typed and as UTF-8',
    css.every((r) => r?.http.line === 'HTTP/1.1 200 OK' && r.http.body.toString() === archiveStyle(TOKEN) && r.header('content-type') === 'text/css; charset=utf-8') &&
      css[1].record.headers.get('warc-json-metadata') === '{"origStatus":304}' &&
      css[0].record.headers.get('warc-json-metadata') === undefined,
    JSON.stringify(css.map((r) => r && [r.http.line, r.header('content-type'), r.record.headers.get('warc-json-metadata')])),
  );
  const js = response('/archive/app.js');
  t.check(
    'the script\'s body is its decoded text, its Content-Encoding kept as x-orig-content-encoding, its Content-Length the payload\'s',
    js?.http.body.toString() === archiveScript(TOKEN) && js.header('x-orig-content-encoding') === 'gzip' && js.header('content-encoding') === undefined && js.header('content-length') === String(js.http.body.length),
    JSON.stringify(js && js.http.headers),
  );
  const text = response('/archive/legacy.txt');
  t.check(
    'the windows-1252 text is written as UTF-8, and its Content-Type says so',
    text?.http.body.equals(Buffer.from(ARCHIVE_LEGACY_TEXT, 'utf8')) && text.header('content-type') === 'text/plain; charset=utf-8',
    JSON.stringify(text && [text.http.body.toString('hex'), text.header('content-type')]),
  );
  const hop = response('/redirect?to=/archive/logo.png');
  const png = response('/archive/logo.png');
  t.check(
    'the redirect is written as a 302 with no body, and the image it led to as its bytes',
    hop?.http.line === 'HTTP/1.1 302 Found' && hop.http.body.length === 0 && hop.header('location') === '/archive/logo.png' && png?.http.body.equals(PNG) && png.line.json.mime === 'image/png',
    JSON.stringify([hop?.http.line, hop?.header('location'), png?.http.body.length, png?.line.json.mime]),
  );
  // The bodies the site received, which a page replayed sends again.
  const received = (method, n) => site.requests.find((r) => r.method === method && r.path.startsWith('/archive/api') && r.host === 'blog' && r.body?.includes(n));
  const keyed = (method, visit) => lines.filter((l) => l.json.method === method && l.json.url === `${site.origin('blog')}/archive/api?token=${TOKEN}`)[visit - 1];
  const post = keyed('POST', 1);
  const put = keyed('PUT', 1);
  const expectPost = lookupKey({ method: 'POST', url: post?.json.url ?? '', contentType: 'application/json', body: received('POST', '"n":1')?.body ?? '' });
  const expectPut = lookupKey({ method: 'PUT', url: put?.json.url ?? '', contentType: 'application/x-www-form-urlencoded', body: received('PUT', 'visit=1')?.body ?? '' });
  t.check(
    'the POST and the PUT are keyed by what the site received, as ReplayWeb.page looks them up',
    post?.json.requestBody === 'q=tea+cups&n=1&tags=green&tags.2_=black' && post.urlkey === expectPost.urlkey && put?.json.requestBody === 'name=Ada Lovelace&visit=1' && put.urlkey === expectPut.urlkey,
    JSON.stringify([post?.urlkey, put?.urlkey]),
  );
  const skipped = wacz.files.get('netcapture/skipped.jsonl').toString().trim().split('\n').map((l) => JSON.parse(l));
  const reasonOf = (part) => skipped.filter((s) => s.url.includes(part)).map((s) => s.reason);
  t.check(
    'left out and listed: the beacons, the aborted requests, the preflights and the data: image when Chrome reports them, nothing else',
    JSON.stringify(reasonOf('/archive/beacon')) === '["ping","ping"]' &&
      JSON.stringify(reasonOf('/slow?ms=10000')) === '["failed","failed"]' &&
      skipped.filter((s) => s.reason === 'failed').every((s) => /ERR_ABORTED/.test(s.detail)) &&
      skipped.filter((s) => s.reason === 'preflight').length === preflights.length &&
      skipped.filter((s) => s.reason === 'scheme').length === dataUrls.length &&
      skipped.length === 4 + preflights.length + dataUrls.length,
    JSON.stringify(skipped.map((s) => [s.reason, s.url.slice(0, 60)])),
  );
  const cross = lines.filter((l) => l.json.url.startsWith(`${site.origin('app')}/archive/api`));
  t.check('the POST to another origin is written, and keyed by its body', cross.length === 2 && cross.every((l) => l.json.method === 'POST' && /^cross=\d$/.test(l.json.requestBody)), JSON.stringify(cross.map((l) => l.json.requestBody)));
  const signIn = lines.find((l) => l.json.url.includes('/archive/sign-in'));
  const signInRequest = signIn && wacz.records[wacz.records.findIndex((r) => r.offset === Number(signIn.json.offset)) + 1];
  t.check(
    'the sign-in POST is written with the password masked, the page it loaded is not listed, and both visits are',
    signIn?.json.method === 'POST' &&
      parseHttp(signInRequest.block).body.toString() === 'user=ada&password=%5Bmasked%3Apassword%5D' &&
      JSON.stringify(wacz.pages.slice(1).map((p) => p.url)) === JSON.stringify([1, 2].map((v) => `${site.origin('blog')}/archive?token=${TOKEN}&visit=${v}`)) &&
      wacz.pages.slice(1).every((p) => p.title === `Archive ${TOKEN}`),
    JSON.stringify(wacz.pages),
  );
  const plain = plainOf(wacz);
  t.check(
    'the session cookie, the password and netcapture\'s secret are nowhere in the WACZ',
    !plain.includes(archiveCookie(TOKEN)) && !plain.includes(PASSWORD) && !plain.includes(h.SECRET),
    'searched the WARC and the index decompressed, and every other file',
  );

  const keepFile = join(dir, 'keep.wacz');
  await h.cli(['export', id, '--format', 'wacz', '--project', PROJECT, '--secrets', 'keep', '--out', keepFile], { url: ref.url });
  const kept = plainOf(readWacz(await readFile(keepFile)));
  t.check('with --secrets keep the cookie is kept, the password still masked, and the secret still nowhere', kept.includes(`archive_session=${archiveCookie(TOKEN)}`) && !kept.includes(PASSWORD) && !kept.includes(h.SECRET));

  const harFile = join(dir, `${id}.har`);
  await h.cli(['get', id, '--project', PROJECT, '--out', harFile], { url: ref.url });
  const fromFile = join(dir, 'from-file.wacz');
  await h.cli(['export', '--format', 'wacz', '--file', harFile, '--out', fromFile], { url: ref.url });
  const fileWacz = readWacz(await readFile(fromFile));
  t.check(
    'the capture\'s HAR exported with --file gives the same records, index, pages and list',
    ['archive/data.warc.gz', 'indexes/index.cdx', 'pages/pages.jsonl', 'netcapture/skipped.jsonl'].every((name) => fileWacz.files.get(name)?.equals(wacz.files.get(name))),
  );
});
