// A Full-site walkthrough in real Chrome: the Full site preset chosen in
// the popup (design 2.2: every body with no limit, Actions, Outlines, Page
// snapshots, Screenshots, Console, Storage and Reload open tabs at Start),
// against the reference server with the blobs feature.
//
//   node test/e2e/scenarios/full-site.mjs
//
// The popup offers Full site, says what it records and costs, that
// screenshots are not masked, and with uploading off that snapshots and
// screenshots are not recorded; a switch changed makes it Custom, and Full
// site picked again sets it back. The snapshot cases page of the fixture
// site (/snapshot/cases) is open
// before Start, and reloaded by it, so that its first page is recorded
// whole. Its load is snapshotted once it settles, with a screenshot; a
// person shows a dialog, which changes what the page shows by removing a
// class, and is snapshotted after it; a script changes the stylesheet a
// redirect moved, and Snapshot now takes one, its frames' answers held
// past the second the worker waits for them, as a loaded machine's can be;
// Stop one more. The capture is read back with `netcapture events`, `snapshot` and
// `screenshot`: the folder holds the page stitched from its frames by
// their index paths, the card frame of pay.example.test with its fields
// masked, the ad-like frames left as placeholders, its stylesheets, an
// image behind a redirect resolved through it, a stylesheet a redirect
// moved to another directory with its image and @import resolved against
// where it was served from, and a CSP in every document; opened from disk,
// and served by a local HTTP server, it shows the page styled, the card
// frame's text inside it, and loads nothing from the network. Exported as a
// WACZ, each snapshot's documents are records at urn:netcapture:dom:, their
// resources absolute again, the page's first screenshot its thumbnail and
// its text what the latest snapshot showed; `screen` reads the page from
// its snapshots too, `coverage --resources` what they named, and `export
// --format bundle` writes the page's folder with its snapshot, screenshot
// and outline, and its stylesheets and images. No credential the page
// holds, and not the netcapture secret, is anywhere the capture is stored
// or exported. Then Full site against a server without blobs, as Vercel's
// default is, with a request limit of 4,000,000 bytes: the popup says it
// stores no snapshots or screenshots and the body limit that sets, and a
// capture pins them off, records none, and marks a body over the limit too
// large for the server, and Snapshot now, clicked over the page while a
// window opened after it is the current one, as every new window is on
// Linux, takes the page's outline; and the same with uploading off, its
// outlines kept in this browser.
//
//   FULL_SITE_FIXTURE=1 node test/e2e/scenarios/full-site.mjs
//
// also writes test/replay/fixtures/full-site.json, the capture as
// test/replay/replaywebpage.mjs opens it: its HAR download, its load's
// snapshot and screenshot and its other events, and those two's blobs.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCdx, plainOf, readWacz, recordAt } from '../../../cli/tests/wacz-read.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';

await h.scenario('full-site', async (t) => {
  const dataDir = await h.newDir('server');
  const ref = await h.startReferenceServer({ dataDir, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' } });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT });
  // The run's token holds the start of the card frame's number and its security code, as a port or a token can by chance: a check for them looks where the page's values are written, never in a URL.
  const token = `${h.token('fs')}-4111-737`;
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });
  const page = await h.openPage(browser, site.url(`/snapshot/cases?token=${token}`));
  await ready(page);
  const tabId = await ext.tabIdOf(page);

  t.section('Full site');
  await ext.chooseRecording({ preset: 'full' });
  const chosen = await ext.waitForPopup((p) => p.record?.preset === 'full' && p.record.presetNote !== null, { what: 'Full site chosen' });
  t.check(
    'the popup offers Full site, which switches on every stream and the reload with every body kept, and says what it stores an hour and that screenshots are not masked',
    chosen.record.presets.includes('full') && chosen.record.bodies === 'all' && chosen.record.cap === 'none' && chosen.record.snapshots === true && chosen.record.screenshots === true &&
      chosen.record.console === 'browser' && chosen.record.storage === true && chosen.record.reloadAtStart === true &&
      chosen.record.summary === 'Requests and responses, all bodies with no size limit, WebSocket frames up to 1 MiB, actions, outlines, snapshots, screenshots, console, storage, open tabs reloaded at Start' &&
      /about 50–150 MB stored per hour of use/i.test(chosen.record.presetNote) && /Screenshots are not masked/.test(chosen.record.presetNote) && chosen.record.screenshotNote === true && chosen.record.reloadNote === false && chosen.record.blobsNote === null,
    JSON.stringify(chosen.record),
  );
  // With uploading off, snapshots and screenshots stay off, which the popup says under the Record choice.
  await ext.setSettings({ uploadEnabled: false });
  const offline = await ext.waitForPopup((p) => p.record?.blobsNote !== null, { what: 'the note with uploading off' });
  t.check(
    'with uploading off, the popup says under Full site that snapshots and screenshots are not recorded, and why',
    offline.record.preset === 'full' && /^Uploading is off: snapshots and screenshots are not recorded, since this browser keeps them only on their way to the server/.test(offline.record.blobsNote),
    JSON.stringify({ note: offline.record.blobsNote, streamsOpen: offline.record.streamsOpen }),
  );
  await ext.setSettings({ uploadEnabled: true });
  await ext.waitForPopup((p) => p.record?.preset === 'full' && p.record.blobsNote === null, { what: 'the note gone with uploading on' });
  await ext.chooseRecording({ reloadAtStart: false });
  const unreloaded = await ext.waitForPopup((p) => p.record?.preset === 'custom' && p.record.reloadAtStart === false, { what: 'Full site without the reload' });
  await ext.chooseRecording({ preset: 'full' });
  const again = await ext.waitForPopup((p) => p.record?.preset === 'full' && p.record.reloadAtStart === true, { what: 'Full site picked again' });
  t.check(
    'a switch changed makes the choice Custom, with no preset note, and the reload off says the first page of open tabs is incomplete; Full site picked again sets every switch back',
    unreloaded.record.presetNote === null && unreloaded.record.reloadNote === true && again.record.reloadNote === false && again.record.presetNote !== null && again.record.blobsNote === null,
    JSON.stringify({ unreloaded: unreloaded.record, again: again.record }),
  );
  const navigations = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  const started = await ext.startCapture({ label: 'full site', project: PROJECT });
  const { captureId, policy } = started.state;
  await ext.waitForAttached([tabId]);
  t.check(
    'the capture pins Full site: every body with no limit, snapshots, screenshots, console, storage and the reload on the site of the tab, nothing turned off',
    policy?.preset === 'full' && policy.bodies === 'all' && policy.maxBodyBytes === null && policy.snapshots === true && policy.screenshots === true && policy.console === 'browser' && policy.storage === 'changes' &&
      policy.reloadAtStart === true && policy.server?.blobs === true && !policy.off && h.canonical(policy.pages) === h.canonical(['blog.example.test']),
    JSON.stringify(policy),
  );

  t.section('walk');
  const eventOf = (match, what, timeout = 30_000) => ext.waitForEvent((e) => e.tab === tabId && match(e), { server: ref, project: PROJECT, what, timeout });
  // Reloaded by Start: its first page recorded whole, its stylesheet with it.
  await h.waitFor(() => navigations.length > 0, { what: 'the tab open at Start reloaded', timeout: 20_000 });
  await ready(page);
  const load = await eventOf((e) => e.kind === 'snapshot' && e.reason === 'load' && !e.skipped, 'the snapshot of the load');
  const loadShot = await eventOf((e) => e.kind === 'screenshot' && e.reason === 'load', 'the screenshot after it');
  // A person's pause after the page answered: a tab is snapshotted at most once in two seconds.
  await h.sleep(2200);
  await page.click('#show');
  await page.waitForFunction(() => document.body.dataset.shown === '1', { polling: 50, timeout: 10_000 });
  const click = await eventOf((e) => e.kind === 'click' && e.name === 'Show details', 'the click on Show details');
  const action = await eventOf((e) => e.kind === 'snapshot' && e.reason === 'action' && !e.skipped && e.t > click.t - 50, 'the snapshot after the dialog');
  await h.sleep(500);
  const popup = await ext.waitForPopup((p) => p.recording && p.snapshots >= 2 && p.screenshots >= 1, { what: 'the popup counting snapshots and screenshots' });
  // A script changes the sheet a redirect moved: Snapshot now writes it from its rules.
  await page.evaluate(() => window.changeMoved());
  // A loaded machine can keep a frame's agent from answering within the
  // second the worker waits once the top frame has: Snapshot now's frames
  // are held past it, so that one snapshot is taken without them.
  await ext.evaluate(() => {
    const run = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = async (injection, ...rest) => {
      const results = await run(injection, ...rest);
      const first = results?.[0]?.result?.results?.[0];
      if (globalThis.__e2eLateFrames && injection?.func?.name === 'serializeFrame' && first?.path?.length > 0) await new Promise((resolve) => setTimeout(resolve, 2500));
      return results;
    };
    globalThis.__e2eLateFrames = true;
  });
  await ext.snapshotNow('the dialog');
  const manual = await eventOf((e) => e.kind === 'snapshot' && e.reason === 'manual' && !e.skipped, 'the snapshot of Snapshot now');
  await ext.evaluate(() => {
    globalThis.__e2eLateFrames = false;
  });
  const stopped = await ext.stopCapture();
  const events = await ext.capturedEvents({ server: ref, project: PROJECT, captureId });
  const stop = events.find((e) => e.kind === 'snapshot' && e.reason === 'stop' && e.tab === tabId);

  t.check(
    "Reload open tabs at Start reloaded the page, and its stylesheet and image were recorded",
    navigations.length >= 1 && load.url.includes(`/snapshot/cases?token=${token}`),
    JSON.stringify(navigations),
  );
  t.check(
    'the load is snapshotted once the page settled, with a screenshot of the visible tab after it, of the same trigger',
    load.top === true && load.nodes > 100 && typeof load.ms === 'number' && loadShot.of === load.of && loadShot.w > 0 && loadShot.h > 0 && !loadShot.skipped,
    JSON.stringify({ load, loadShot }),
  );
  t.check(
    'showing the dialog by removing a class, which adds no element, is an action whose snapshot names the click',
    action.of === click.id,
    JSON.stringify({ action, click: click.id }),
  );
  t.check(
    'Snapshot now and Stop each take one; the popup counted them while recording',
    Boolean(manual) && Boolean(stop) && popup.snapshots >= 2 && popup.screenshots >= 1,
    JSON.stringify({ manual: manual?.reason, stop: stop?.reason, popup: [popup.snapshots, popup.screenshots] }),
  );
  t.check(
    'no tab is snapshotted twice within two seconds but by Snapshot now and Stop',
    events
      .filter((e) => e.kind === 'snapshot' && !e.skipped && e.reason !== 'manual' && e.reason !== 'stop')
      .sort((a, b) => a.t - b.t)
      .every((e, i, all) => i === 0 || e.t - all[i - 1].t >= 1990),
    JSON.stringify(events.filter((e) => e.kind === 'snapshot').map((e) => [e.reason, e.t, e.skipped ?? null])),
  );

  t.section('read back');
  const ids = new Map(events.map((e) => [e.id, e.n]));
  const listed = await h.cli(['events', captureId, '--project', PROJECT, '--kind', 'snapshot,screenshot'], { url: ref.url });
  t.note(listed.trim().split('\n').slice(0, 8).join(' | '));
  const lineOf = (e) => listed.split('\n').find((line) => line.trim().startsWith(`e${ids.get(e.id)} `)) ?? '';
  t.check(
    "`events --kind snapshot,screenshot` says of a snapshot its nodes, its size and what it followed, of a screenshot its size, and of one not taken why",
    /\d+ nodes\s+[\d.]+[BKM]\s+\(load(?:, after e\d+)?/.test(lineOf(load)) &&
      new RegExp(`${loadShot.w}x${loadShot.h}\\s+\\(load`).test(lineOf(loadShot)) &&
      events.filter((e) => (e.kind === 'snapshot' || e.kind === 'screenshot') && e.skipped).every((e) => lineOf(e).includes(`skipped (${e.skipped})`)),
    [lineOf(load), lineOf(loadShot)].join(' | '),
  );
  const out = join(await h.newDir('folder'), 'snap');
  const wrote = await h.cli(['snapshot', captureId, `e${ids.get(load.id)}`, '--project', PROJECT, '--out', out], { url: ref.url });
  t.note(wrote.trim().split('\n')[0]);
  const files = new Map();
  for (const sub of ['s', 'r']) for (const name of await readdir(join(out, sub)).catch(() => [])) files.set(`${sub}/${name}`, await readFile(join(out, sub, name)));
  const docs = [...files].filter(([path]) => path.endsWith('.html')).map(([path, bytes]) => [path, bytes.toString('utf8')]);
  const topDoc = docs.find(([path]) => path === /wrote \S+ · (s\/[0-9a-f]{64}\.html)/.exec(wrote)?.[1])?.[1] ?? '';
  const urls = JSON.parse(await readFile(join(out, 'urls.json'), 'utf8'));
  const all = docs.map(([, text]) => text).join('\n');
  t.check(
    "the folder's top document is the page stitched from its frames: the frames of its host, srcdoc, about:blank and sandboxed ones, and the card frame of another site shown large, by their documents; the small ad-like frames are placeholders",
    docs.length >= 6 && Object.values(urls).some((u) => /pay\.example\.test:\d+\/snapshot\/card/.test(String(u.url))) &&
      (topDoc.match(/<iframe [^>]*src="[0-9a-f]{64}\.html"/g) ?? []).length >= 5 &&
      (topDoc.match(/src="about:blank" data-nc-missing=""[^>]*data-nc-frame-url="http:\/\/cdn\.example\.test/g) ?? []).length === 2,
    JSON.stringify({ docs: docs.length, frames: Object.values(urls).filter((u) => u.frame).map((u) => [u.frame, u.url]) }),
  );
  const card = docs.find(([, text]) => text.includes('Pay with card'))?.[1] ?? '';
  t.check(
    'inside the card frame, the card number and its security code are masked; no credential of the page is in any document',
    /id="number"[^>]*data-nc-masked="card"|data-nc-masked="card"[^>]*id="number"/.test(card) &&
      !all.includes('4111111111111111') && !h.withoutUrls(all).includes('4111') && !h.withoutUrls(all).includes('737') && !all.includes('Tr0ub4dor') && !all.includes(`csrf-${token}`),
    /<input[^>]*id="number"[^>]*>/.exec(card)?.[0] ?? 'no card frame',
  );
  const resourceUrls = Object.values(urls).flatMap((u) => u.urls ?? []);
  t.check(
    'its stylesheets and images are files of the folder: a linked sheet with a query, one with no extension, an image behind a redirect through its hop',
    resourceUrls.some((u) => u?.includes(`/snapshot/plain.css?v=3&token=${token}`)) && resourceUrls.some((u) => u?.includes(`/snapshot/style?token=${token}`)) && resourceUrls.some((u) => u?.endsWith('/redirect?to=/image.png')) &&
      /<img id="redirected"[^>]*src="\.\.\/r\/[0-9a-f]{64}\.png"/.test(topDoc),
    JSON.stringify(resourceUrls),
  );
  const loadEvent = (await (await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=event&n=${ids.get(load.id)}`, { headers: { 'x-netcapture-secret': h.SECRET } })).json()).event;
  const movedResource = (loadEvent?.detail?.resources ?? []).find((r) => r.url.includes(`/snapshot/moved.css?token=${token}`));
  const movedFile = Object.entries(urls).find(([, u]) => (u.urls ?? []).some((v) => v.includes(`/snapshot/moved.css?token=${token}`)))?.[0];
  const movedText = movedFile ? (files.get(movedFile)?.toString('utf8') ?? '') : '';
  const missingText = await readFile(join(out, 'missing.txt'), 'utf8');
  t.check(
    "a stylesheet a redirect served from another directory names where in the resource map (`final`), and in the folder its @import and image are the files of what Chrome loaded relative to that, as a browser resolves them, none missing; urls.json says where it was recorded",
    movedResource?.final?.endsWith(`/snapshot/moved/sheet.css?token=${token}`) &&
      /@import "[0-9a-f]{64}\.css";/.test(movedText) && /url\("[0-9a-f]{64}\.png"\)/.test(movedText) &&
      urls[movedFile]?.url?.endsWith(`/snapshot/moved/sheet.css?token=${token}`) &&
      !/\/snapshot\/(?:more\.css|img\/dot\.png\?v=10)$/m.test(missingText),
    JSON.stringify({ movedResource, movedFile, said: urls[movedFile], movedText, missing: missingText.split('\n').filter((l) => l.includes('/snapshot/')) }),
  );
  // A sheet the page links names an @import and a font, each behind a redirect, that no document names; the sheet it imports is the linked moved one's bytes, one file for both.
  const importedFile = Object.entries(urls).find(([, u]) => (u.urls ?? []).some((v) => v.endsWith('/snapshot/moved.css?from=import')))?.[0];
  const importedText = importedFile ? (files.get(importedFile)?.toString('utf8') ?? '') : '';
  const fontFile = Object.entries(urls).find(([, u]) => (u.urls ?? []).some((v) => v.endsWith('/redirect?to=/snapshot/font.woff2')))?.[0];
  t.check(
    "an @import and a font that only a linked sheet names, each behind a redirect, are files of the folder, the imported sheet's own @import and image resolved against where it was served from, none missing",
    /\/snapshot\/moved\/sheet\.css\?/.test(urls[importedFile]?.url ?? '') && /@import "[0-9a-f]{64}\.css";/.test(importedText) && /url\("[0-9a-f]{64}\.png"\)/.test(importedText) &&
      /^r\/[0-9a-f]{64}\.woff2$/.test(fontFile ?? '') && files.has(fontFile) && urls[fontFile]?.url?.endsWith('/snapshot/font.woff2') &&
      !/\/snapshot\/(?:moved\.css\?from=import|moved\/more\.css|moved\/img\/dot\.png\?v=10)$|\/redirect\?to=\/snapshot\/font\.woff2$/m.test(missingText),
    JSON.stringify({ importedFile, said: urls[importedFile], importedText, fontFile, font: urls[fontFile], missing: missingText.split('\n').filter((l) => l.includes('/snapshot/') || l.includes('/redirect')) }),
  );
  const manualEvent = (await (await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=event&n=${ids.get(manual.id)}`, { headers: { 'x-netcapture-secret': h.SECRET } })).json()).event;
  const manualTop = manualEvent?.detail?.doc?._blob?.digest
    ? Buffer.from(await (await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=blob&digest=${manualEvent.detail.doc._blob.digest}`, { headers: { 'x-netcapture-secret': h.SECRET } })).arrayBuffer()).toString('utf8')
    : '';
  const movedStyle = new RegExp(`<style data-nc-from="[^"]*/snapshot/moved\\.css\\?token=${token}">([^<]*)</style>`).exec(manualTop)?.[1] ?? '';
  const blogHost = new URL(site.origin('blog')).host;
  t.check(
    "the sheet a redirect moved, once a script changed it, is written from its rules with its own url() and @import resolved where the redirect served it from, which the worker told the agent",
    movedStyle.includes(`url("../w/http/${blogHost}/snapshot/moved/img/dot.png%3Fv=10")`) && movedStyle.includes(`@import url("../w/http/${blogHost}/snapshot/moved/more.css")`),
    movedStyle || manualTop.slice(0, 300),
  );
  t.check(
    'every document carries the folder\'s own CSP',
    docs.every(([, text]) => text.includes('<meta http-equiv="Content-Security-Policy" content="default-src \'none\';')),
    docs.filter(([, text]) => !text.includes('Content-Security-Policy')).map(([path]) => path).join(', ') || 'all',
  );

  // Opened from disk, then from a local HTTP server: styled, the card frame inside it, nothing from the network.
  const open = async (url, own) => {
    const seen = [];
    const viewer = await browser.newPage();
    viewer.on('request', (req) => seen.push(req.url()));
    const before = site.requests.length;
    await viewer.goto(url);
    await viewer.waitForFunction(() => location.pathname.includes('/s/'), { polling: 50, timeout: 10_000 });
    await h.sleep(1000);
    const shown = await viewer.evaluate(() => ({
      color: getComputedStyle(document.getElementById('plain')).color,
      extensionless: getComputedStyle(document.querySelector('.extensionless')).color,
      moved: getComputedStyle(document.getElementById('moved')).color,
      movedImage: getComputedStyle(document.getElementById('moved')).backgroundImage,
      scripts: document.scripts.length,
    }));
    const cardText = await Promise.all(viewer.frames().map((frame) => frame.evaluate(() => document.body?.innerText ?? '').catch(() => '')));
    await viewer.close();
    const away = seen.filter((u) => !own(u) && !u.startsWith('data:'));
    return {
      ok:
        shown.color === 'rgb(128, 128, 128)' && shown.extensionless === 'rgb(0, 0, 0)' && shown.moved === 'rgb(128, 0, 0)' && /\/r\/[0-9a-f]{64}\.png"\)$/.test(shown.movedImage) &&
        shown.scripts === 0 && cardText.some((text) => text.includes('Pay with card')) && !away.length && site.requests.length === before,
      said: JSON.stringify({ shown, requests: seen.length, away, site: site.requests.length - before }),
    };
  };
  const fromDisk = await open(pathToFileURL(join(out, 'index.html')).href, (u) => u.startsWith('file:'));
  t.check('opened from disk, the snapshot shows the page styled by its sheets, the one a redirect moved and the sheet it imports included, the card frame inside it, runs no script, and requests nothing but files of the folder', fromDisk.ok, fromDisk.said);
  const folderServer = await serveFolder(out);
  try {
    const fromServer = await open(`${folderServer.url}/index.html`, (u) => u.startsWith(`${folderServer.url}/`));
    t.check('served by a local HTTP server, the folder shows the same, and requests nothing but files of the folder from it', fromServer.ok && folderServer.missed.length === 0, `${fromServer.said} not found: ${folderServer.missed.join(', ') || 'none'}`);
  } finally {
    await folderServer.close();
  }

  const shotFile = join(await h.newDir('shot'), 'load.webp');
  const shotSaid = await h.cli(['screenshot', captureId, `e${ids.get(loadShot.id)}`, '--project', PROJECT, '--out', shotFile], { url: ref.url });
  const image = await readFile(shotFile);
  t.check(
    "`netcapture screenshot` writes the screenshot, a WebP Chrome encoded, of what the viewport showed",
    image.subarray(0, 4).toString('latin1') === 'RIFF' && image.subarray(8, 12).toString('latin1') === 'WEBP' && shotSaid.includes(`(${loadShot.w}x${loadShot.h}`),
    shotSaid.trim(),
  );

  t.section('what is stored');
  const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
  // What every snapshot of the capture stored, its documents and parts, as the server keeps them.
  const blobText = async (digest) =>
    Buffer.from(await (await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=blob&digest=${digest}`, { headers: { 'x-netcapture-secret': h.SECRET } })).arrayBuffer()).toString('utf8');
  const shotBlobs = [];
  // Each snapshot's hoisted sheets: the top document's and the same-origin frame's, each over 16 KB, by the blob its link names.
  const hoisted = [];
  const sheetOf = async (doc, id) => {
    const hex = new RegExp(`<link rel="stylesheet" id="${id}" href="\\.\\./b/([0-9a-f]{64})\\.css">`).exec(doc)?.[1];
    return { hex, text: hex ? await blobText(`sha256:${hex}`) : '' };
  };
  for (const e of events.filter((ev) => ev.kind === 'snapshot' && !ev.skipped)) {
    const whole = (await (await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=event&n=${e.n}`, { headers: { 'x-netcapture-secret': h.SECRET } })).json()).event;
    for (const holder of [whole.detail.doc, ...(whole.detail.frames ?? []).map((f) => f.doc), ...(whole.detail.parts ?? [])]) shotBlobs.push(await blobText(holder._blob.digest));
    const frameDoc = whole.detail.frames?.find((f) => h.canonical(f.path) === h.canonical([0]))?.doc;
    const top = await sheetOf(await blobText(whole.detail.doc._blob.digest), 'big');
    const frame = frameDoc ? await sheetOf(await blobText(frameDoc._blob.digest), 'frame-big') : null;
    hoisted.push({
      id: e.id,
      reason: e.reason,
      top: top.hex,
      topOwn: top.text.includes('.big-599 {') && !top.text.includes('.frame-big-'),
      frame: frame?.hex ?? (frameDoc ? null : 'not in it'),
      frameOwn: frame ? frame.text.includes('.frame-big-399 {') && !frame.text.includes('.big-599') : undefined,
    });
  }
  // A frame that answered too late is not in its snapshot: only those it is in are judged by it, and the load's must be one.
  const judged = hoisted.filter((s) => s.frameOwn !== undefined);
  const first = hoisted.find((s) => s.reason === 'load');
  t.check(
    "the top document and the same-origin frame each hoist a sheet first; in every snapshot, the load's and those after it whose agents named their sheets from the cache, each document's sheet is its own, judged in the snapshots the frame is in",
    first?.frameOwn !== undefined && hoisted.every((s) => s.topOwn) && judged.every((s) => s.frameOwn) &&
      judged.some((s) => s !== first && s.top === first.top && s.frame === first.frame),
    JSON.stringify({ judged: judged.map((s) => [s.reason, s.top?.slice(0, 8), s.frame?.slice(0, 8), s.topOwn, s.frameOwn]), withoutFrame: hoisted.filter((s) => s.frameOwn === undefined).map((s) => s.reason) }),
  );
  const late = hoisted.find((s) => s.id === manual.id);
  t.check(
    "a snapshot whose frames answer more than a second after its top frame, as a loaded machine's can, is recorded without them, its top document's sheet still its own",
    late?.frame === 'not in it' && late.topOwn,
    JSON.stringify(late),
  );
  // The page's credentials are in its own source, which a body keeps as it was (docs/extension.md, What is not masked): they are looked for in the snapshots and events.
  const credentials = ['Tr0ub4dor', '4111111111111111', '4111 1111 1111 1111', `csrf-${token}`, `meta-${token}`];
  t.check(
    'no credential the page held is in any document or part of its snapshots, nor in an event',
    shotBlobs.length >= 8 && credentials.every((c) => !shotBlobs.some((b) => b.includes(c)) && !JSON.stringify(events).includes(c)),
    credentials.filter((c) => shotBlobs.some((b) => b.includes(c))).join(', ') || `${shotBlobs.length} blobs read`,
  );
  // The reference server stores what it is sent as it is: chunks, events and blobs.
  const serverText = await readBlobs(dataDir);
  t.check('the netcapture secret is nowhere in the HAR or on the server', !JSON.stringify(har).includes(h.SECRET) && !serverText.includes(h.SECRET), 'checked');
  const sheet = har.log.entries.find((e) => e.request.url.includes(`/snapshot/plain.css?v=3&token=${token}`));
  t.check(
    "with snapshots on, a stylesheet's body is a blob however small, put back by the HAR download",
    sheet?.response?.content?._blob?.digest?.startsWith('sha256:') && sheet.response.content.text?.includes('.plain'),
    JSON.stringify(sheet?.response?.content ?? null).slice(0, 300),
  );
  // --- the WACZ, the screens and the bundle --------------------------------------------
  t.section('WACZ');
  const waczFile = join(await h.newDir('wacz'), 'full.wacz');
  const waczSaid = await h.cli(['export', captureId, '--project', PROJECT, '--format', 'wacz', '--out', waczFile], { url: ref.url });
  t.note(waczSaid.trim().split('\n').filter((l) => /extras|responses/.test(l)).join(' | '));
  const wacz = readWacz(await readFile(waczFile));
  const urnLines = wacz.index.map(parseCdx).filter((l) => l.json.url.startsWith('urn:'));
  const pageLine = wacz.pages.find((p) => p.url?.includes('/snapshot/cases'));
  const loadDom = urnLines.filter((l) => l.json.url === `urn:netcapture:dom:${load.url}`).map((l) => recordAt(wacz.warc, l));
  const domText = loadDom.map((r) => r.block.toString('utf8')).find((text) => text.includes('Snapshot cases')) ?? '';
  const taken = events.filter((e) => e.kind === 'snapshot' && !e.skipped && e.top !== false).length;
  t.check(
    "the WACZ holds each snapshot's documents at urn:netcapture:dom:, their resources named by their absolute URLs again and the card frame by its record's URN",
    loadDom.length === taken && urnLines.filter((l) => l.json.url.startsWith('urn:netcapture:dom:')).length === taken &&
      urnLines.some((l) => /^urn:netcapture:frame:1:http:\/\/pay\.example\.test:\d+\/snapshot\/card/.test(l.json.url)) &&
      !domText.includes('../w/') && domText.includes(`/snapshot/plain.css?v=3&amp;token=${token}`) && /<iframe [^>]*src="urn:netcapture:frame:1:http:\/\/pay\.example\.test/.test(domText),
    JSON.stringify({ urns: urnLines.length, taken, dom: loadDom.length, sample: domText.slice(0, 160) }),
  );
  const thumb = urnLines.find((l) => pageLine && l.json.url === `urn:thumbnail:${pageLine.url}`);
  const thumbBytes = thumb ? recordAt(wacz.warc, thumb).block : Buffer.alloc(0);
  t.check(
    "the page's first screenshot is its thumbnail, a WebP Chrome encoded, and its line in pages.jsonl has the text its latest snapshot showed",
    Boolean(thumb) && thumbBytes.subarray(0, 4).toString('latin1') === 'RIFF' && thumbBytes.subarray(8, 12).toString('latin1') === 'WEBP' &&
      wacz.pages[0].hasText === true && pageLine.text?.includes('Snapshot cases') && pageLine.text.includes('Show details') && /extras {5}\d+ DOM snapshots? \(urn:netcapture:dom\), the text of 1 page · 1 thumbnail/.test(waczSaid),
    JSON.stringify({ thumb: thumb?.json.url ?? null, text: pageLine?.text?.slice(0, 120) ?? null }),
  );
  // The page's own HTML holds its credentials, which a response body keeps as it was (docs/extension.md, What is not masked): they are looked for in what the WACZ adds of the page.
  const waczPlain = plainOf(wacz).toString('latin1');
  const added = [
    ...urnLines.map((l) => recordAt(wacz.warc, l).block.toString('latin1')),
    ...['pages/pages.jsonl', 'netcapture/events.jsonl', 'netcapture/capture.json'].map((name) => wacz.files.get(name)?.toString('latin1') ?? ''),
  ].join('\n');
  const waczEvents = (wacz.files.get('netcapture/events.jsonl')?.toString('utf8') ?? '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  t.check(
    'no credential of the page is in its snapshots, thumbnail, text or events in the WACZ, the netcapture secret nowhere, and its events leave out storage and log events',
    credentials.every((c) => !added.includes(c)) && !waczPlain.includes(h.SECRET) && waczEvents.length > 0 && !waczEvents.some((e) => ['storage', 'idb', 'log'].includes(e.kind)),
    credentials.filter((c) => added.includes(c)).join(', ') || `${waczEvents.length} events`,
  );

  // With FULL_SITE_FIXTURE=1, the capture as test/replay/replaywebpage.mjs
  // exports and opens it in ReplayWeb.page: its HAR download, its events
  // but for the snapshots and screenshots other than the load's, and the
  // blobs of those two, by digest, in base64.
  if (process.env.FULL_SITE_FIXTURE === '1') {
    const kept = (har.log._events ?? []).filter((e) => !['snapshot', 'screenshot'].includes(e.kind) || e.id === load.id || e.id === loadShot.id);
    const digests = new Set();
    for (const e of kept) {
      const d = e.detail ?? {};
      for (const holder of [d.doc, ...(d.frames ?? []).map((f) => f.doc), ...(d.parts ?? []), d.image]) if (holder?._blob?.digest) digests.add(holder._blob.digest);
    }
    const blobs = {};
    for (const digest of [...digests].sort()) {
      const res = await fetch(`${ref.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=blob&digest=${encodeURIComponent(digest)}`, { headers: { 'x-netcapture-secret': h.SECRET } });
      if (!res.ok) throw new Error(`blob ${digest}: ${res.status}`);
      blobs[digest] = Buffer.from(await res.arrayBuffer()).toString('base64');
    }
    const fixture = { log: { ...har.log, _events: kept }, blobs };
    const text = `${JSON.stringify(fixture, null, 1)}\n`;
    if (text.includes(h.SECRET)) throw new Error('the fixture holds the netcapture secret');
    const path = join(h.REPO, 'test', 'replay', 'fixtures', 'full-site.json');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
    t.log(`wrote ${path}: ${kept.length} events, ${digests.size} blobs, ${(text.length / 1024).toFixed(0)} KB`);
  }

  t.section('screens and bundle');
  const screenSaid = await h.cli(['screen', 'GET /snapshot/cases', '--project', PROJECT], { url: ref.url });
  t.check(
    "`screen` reads the page from its HTML and from its snapshots' documents, read from their blobs",
    /read from the HTML of \d+ documents?, \d+ snapshots?/.test(screenSaid) && screenSaid.includes('"Sign in"'),
    screenSaid.split('\n').slice(0, 4).join(' | '),
  );
  const resourcesSaid = await h.cli(['coverage', '--resources', '--project', PROJECT], { url: ref.url });
  t.note(resourcesSaid.trim().split('\n').slice(0, 6).join(' | '));
  t.check(
    '`coverage --resources` reads the snapshots and says what they named that no capture stored, or that every one was',
    /^blog · resources never stored, of \d+ screens? in \d+ captures? · [1-9]\d* screens? snapshotted$/.test(resourcesSaid.split('\n')[0]) && !credentials.some((c) => resourcesSaid.includes(c)),
    resourcesSaid.split('\n')[0],
  );
  const bundleDir = join(await h.newDir('bundle'), 'blog');
  const bundleSaid = await h.cli(['export', '--project', PROJECT, '--format', 'bundle', '--out', bundleDir], { url: ref.url });
  t.note(bundleSaid.trim().split('\n').join(' | '));
  const bundled = new Map();
  const walkBundle = async (at, prefix) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      if (entry.isDirectory()) await walkBundle(join(at, entry.name), `${prefix}${entry.name}/`);
      else bundled.set(`${prefix}${entry.name}`, await readFile(join(at, entry.name)));
    }
  };
  await walkBundle(bundleDir, '');
  const caseDir = [...bundled.keys()].find((p) => /^screens\/GET_blog\.example\.test_\d+_snapshot_cases\/screen\.json$/.test(p))?.replace(/screen\.json$/, '');
  t.check(
    "the bundle has the page's folder, with its snapshot to open, its screenshot and its outline, the OpenAPI, channels and coverage, its stylesheets by their paths and its images by digest",
    Boolean(caseDir) && bundled.has(`${caseDir}snapshot/index.html`) && bundled.has(`${caseDir}screenshot.webp`) && bundled.has(`${caseDir}outline.txt`) && bundled.has(`${caseDir}endpoints.json`) &&
      bundled.has('coverage.json') && bundled.has('channels.json') && bundled.has('urls.json') &&
      [...bundled.keys()].some((p) => /^styles\/blog\.example\.test_\d+\/snapshot\/plain\.css\.q[0-9a-f]{8}$/.test(p)) && [...bundled.keys()].some((p) => /^assets\/[0-9a-f]{64}\.png$/.test(p)),
    `${bundled.size} files: ${[...bundled.keys()].filter((p) => !p.includes('/snapshot/')).slice(0, 12).join(', ')}`,
  );
  t.check(
    'no credential of the page is in the bundle, nor the netcapture secret',
    [...bundled.values()].every((bytes) => credentials.every((c) => !bytes.includes(c)) && !bytes.includes(h.SECRET)),
    [...bundled].filter(([, b]) => credentials.some((c) => b.includes(c))).map(([p]) => p).join(', ') || 'checked',
  );

  // --- the web UI's Snapshots tab, when the application is built -------------------
  t.section('web UI');
  if (!existsSync(join(h.REPO, '.next', 'BUILD_ID'))) {
    t.note('the application is not built (npm run build): its Snapshots tab is not checked');
  } else {
    // Both servers keep one layout on disk: the application reads what the reference server stored.
    const appDir = await h.newDir('app');
    await cp(dataDir, appDir, { recursive: true });
    const app = await h.startApp({ dataDir: appDir, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' } });
    const ui = await h.openPage(browser);
    const downloads = await h.newDir('downloads');
    const session = await ui.createCDPSession();
    await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    const findText = async (p, selector, text) =>
      (await p.waitForFunction((sel, want) => [...document.querySelectorAll(sel)].find((el) => el.textContent.includes(want)) ?? null, { polling: 50, timeout: 15_000 }, selector, text)).asElement();
    await ui.goto(`${app.url}/captures`);
    await ui.waitForSelector('form input[type=password]', { timeout: 15_000 });
    await ui.type('form input[type=password]', h.SECRET);
    await ui.click('form button');
    await (await findText(ui, 'button', PROJECT)).click();
    await (await findText(ui, 'button', 'full site')).click();
    await (await findText(ui, '[role=tab]', 'Snapshots')).click();
    await ui.waitForSelector('[data-snapshots] tbody tr', { timeout: 15_000 });
    const tabRows = await ui.$$eval('[data-snapshots] tbody tr', (trs) => trs.map((tr) => tr.textContent));
    const rendered = await ui.evaluate(() => ({ frames: document.querySelectorAll('iframe').length, said: document.body.innerText.includes('Snapshot cases') }));
    await ui.click(`[data-download="${ids.get(load.id)}"]`);
    const zipPath = join(downloads, `${captureId}-e${ids.get(load.id)}.zip`);
    await h.waitFor(() => existsSync(zipPath) && !existsSync(`${zipPath}.crdownload`), { what: 'the ZIP downloaded', timeout: 20_000 });
    const unzipped = join(downloads, 'unzipped');
    execFileSync('unzip', ['-q', zipPath, '-d', unzipped]);
    const zipped = new Map();
    for (const sub of ['s', 'r']) for (const name of await readdir(join(unzipped, sub)).catch(() => [])) zipped.set(`${sub}/${name}`, await readFile(join(unzipped, sub, name)));
    t.check(
      "the web UI's Snapshots tab lists the capture's snapshots, renders none of them, and Download folder saves the folder `netcapture snapshot` writes, as a ZIP",
      tabRows.length === events.filter((e) => e.kind === 'snapshot').length && tabRows.some((r) => r.includes('load') && r.includes('screenshot')) && rendered.frames === 0 &&
        zipped.size === files.size && [...files].every(([path, bytes]) => zipped.get(path)?.equals(bytes)),
      JSON.stringify({ rows: tabRows.length, rendered, zipped: zipped.size, folder: files.size }),
    );
    await ui.close();
    await app.stop?.();
  }

  // --- Full site where snapshots and screenshots cannot be kept ------------------------
  // A server without blobs, as a Vercel deployment is by default (decision
  // 6), with a request limit of 4,000,000 bytes, about Vercel's: the popup
  // says so under Full site, with the body limit that server's limit sets,
  // and a capture pins snapshots and screenshots off, records none, and
  // marks a body over the limit, as Network only would against it.
  t.section('no blobs');
  const plain = await h.startReferenceServer({ dataDir: await h.newDir('server-plain'), env: { NETCAPTURE_FEATURES: 'policy,events', NETCAPTURE_MAX_CHUNK_BYTES: '4000000' } });
  await ext.setSettings({ serverBase: plain.url });
  const plainNote = await ext.waitForPopup((p) => p.record?.preset === 'full' && /^This server/.test(p.record.blobsNote ?? ''), { what: 'the note of a server without blobs' });
  t.check(
    'against a server without blobs, the popup says under Full site that it stores no snapshots or screenshots, and the body limit its request limit sets',
    plainNote.record.blobsNote === 'This server does not store snapshots or screenshots, and bodies are limited to about 3.9 MB (2.9 MB binary); the server operator can enable blobs.',
    JSON.stringify(plainNote.record.blobsNote),
  );
  /**
   * Start a capture of Full site, walk `path` in the tab until `settled`,
   * take Snapshot now, wait for its outline (`server` the one it reaches,
   * or none) and stop: { policy, events, captureId, manual }, `manual` the
   * event that outline followed and whether another window was current
   * then. Start and Snapshot now are clicked in the toolbar popup over the
   * page, as a person clicks them: the page the harness opened last, the
   * web UI's, is closed, and a popup in a window of its own is over no tab.
   */
  const walkWithout = async (label, path, { server = null, recorded = [], settled = (p) => h.pageDone(p, { timeout: 60_000 }) } = {}) => {
    const begun = await ext.startCapture({ label, project: PROJECT, activePage: page });
    await ext.waitForAttached([tabId]);
    await page.goto(site.url(path));
    await settled(page);
    if (recorded.length) await ext.waitForAllRecorded(recorded, { server, project: PROJECT, timeout: 30_000 });
    const where = { server, project: PROJECT };
    await ext.waitForEvent((e) => e.kind === 'outline' && e.reason === 'load' && e.tab === tabId, { ...where, what: 'the outline of the load', timeout: 30_000 });
    // Snapshot now, which takes an outline where a snapshot cannot be taken,
    // while a window opened after the page's is the current one, as every
    // new window is on Linux: it is taken of the tab the popup was clicked
    // over, whichever window Chrome calls current. The window is one of the
    // extension's pages, which no capture records.
    const other = await ext.evaluate(async (id) => {
      const opened = await chrome.windows.create({ url: chrome.runtime.getURL('icons/icon16.png'), type: 'popup', focused: true, width: 240, height: 240 });
      const current = await chrome.windows.getLastFocused();
      return { id: opened.id, current: current.id === opened.id && current.id !== (await chrome.tabs.get(id)).windowId };
    }, tabId);
    await ext.snapshotNow('', { page });
    const manual = await ext.waitForEvent((e) => e.kind === 'outline' && e.reason === 'manual' && e.tab === tabId, { ...where, what: 'the outline of Snapshot now', timeout: 30_000 });
    await ext.evaluate((w) => chrome.windows.remove(w), other.id);
    await ext.stopCapture();
    const captureId = begun.state.captureId;
    return { policy: begun.state.policy, captureId, manual: { elsewhere: other.current, of: manual.of ?? null }, events: await ext.capturedEvents({ server, project: PROJECT, captureId }) };
  };
  const plainToken = h.token('fs-plain');
  const bare = await walkWithout('full site, no blobs', `/blobs-page?token=${plainToken}&text=5000000&binary=100&post=100&frame=100`, { server: plain, recorded: [`${plainToken}-text`, `${plainToken}-small`] });
  const bareHar = await h.cliGetHar(bare.captureId, { url: plain.url, project: PROJECT });
  const tooLarge = bareHar.log.entries.find((e) => e.request.url.includes(`${plainToken}-text`))?.response.content ?? null;
  const pinnedOff = (policy) => h.canonical(policy?.off) === h.canonical({ snapshots: 'server', screenshots: 'server' }) && policy.snapshots === false && policy.screenshots === false && policy.bodies === 'all' && policy.maxBodyBytes === null && policy.outlines === true;
  t.check(
    'a Full-site Start against it pins snapshots and screenshots off for the server, with its request limit, every body with no limit and outlines on',
    pinnedOff(bare.policy) && bare.policy.server?.blobs === false && bare.policy.server.maxChunkBytes === 4_000_000,
    JSON.stringify(bare.policy),
  );
  t.check(
    'Snapshot now, clicked over the page while a window opened after it is the current one, takes the outline of the page, after its mark of the moment',
    bare.manual.elsewhere && bare.events.some((e) => e.kind === 'mark' && e.id === bare.manual.of && e.tab === tabId),
    JSON.stringify({ manual: bare.manual, marks: bare.events.filter((e) => e.kind === 'mark').map(({ id, tab }) => ({ id, tab })) }),
  );
  t.check(
    'the capture records no snapshot or screenshot, its outlines reach the server, and a body over the limit is marked too large for it',
    !bare.events.some((e) => e.kind === 'snapshot' || e.kind === 'screenshot') && bare.events.some((e) => e.kind === 'outline') &&
      tooLarge?._bodySkipped === 'too-large-for-server' && (tooLarge.text ?? '').length < 1000,
    JSON.stringify({ kinds: [...new Set(bare.events.map((e) => e.kind))], tooLarge: tooLarge && { ...tooLarge, text: tooLarge.text?.slice(0, 40) } }),
  );

  // With uploading off, which leaves no server to keep a snapshot's blobs on their way to.
  t.section('uploading off');
  await ext.setSettings({ uploadEnabled: false });
  await ext.waitForPopup((p) => p.record?.preset === 'full' && /^Uploading is off/.test(p.record.blobsNote ?? ''), { what: 'the note with uploading off' });
  const offToken = h.token('fs-off');
  const kept = await walkWithout('full site, uploading off', `/snapshot/cases?token=${offToken}`, { settled: ready });
  t.check(
    'a Full-site capture with uploading off pins snapshots and screenshots off, with no server, and records none, its outlines kept in this browser',
    pinnedOff(kept.policy) && kept.policy.server === null && !kept.events.some((e) => e.kind === 'snapshot' || e.kind === 'screenshot') && kept.events.filter((e) => e.kind === 'outline').length >= 2,
    JSON.stringify({ policy: kept.policy, kinds: [...new Set(kept.events.map((e) => e.kind))] }),
  );
  await ext.setSettings({ uploadEnabled: true, serverBase: ref.url });

  const ms = events.filter((e) => e.kind === 'snapshot' && typeof e.ms === 'number').map((e) => e.ms);
  t.note(`snapshots ${ms.length}, serializer ms ${ms.join(', ')}; ${stopped.state.uploaded} requests uploaded`);
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});

/** Every file under `dir`, as one text, to look for what must not be there. */
async function readBlobs(dir) {
  const out = [];
  const walk = async (at) => {
    for (const entry of await readdir(at, { withFileTypes: true }).catch(() => [])) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.push((await readFile(path)).toString('latin1'));
    }
  };
  await walk(dir);
  return out.join('\n');
}

/**
 * A folder served as static files on 127.0.0.1, as a person would serve a
 * snapshot to open it over HTTP: its url, the paths it could not find, and
 * close().
 */
async function serveFolder(dir) {
  const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.txt': 'text/plain' };
  const missed = [];
  const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname)).replace(/^[/\\]+/, '');
    const file = join(dir, path);
    try {
      if (!file.startsWith(dir + sep)) throw new Error('outside');
      const bytes = await readFile(file);
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(bytes);
    } catch {
      // A browser asks a server for its icon unprompted; it is not something the folder names.
      if (path !== 'favicon.ico') missed.push(path);
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Every connection is closed with the server: a socket Chrome opened ahead and never sent a request on would hold close() up for a minute.
  const close = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  return { url: `http://127.0.0.1:${server.address().port}`, missed, close };
}
