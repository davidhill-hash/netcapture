// Page activity a server does not keep stays in the browser: recorded with
// Actions on to release 1.0.0's reference server, which has no events
// feature, and to a server whose operator turns the feature off while the
// capture records. Requests go to the server either way; events go only
// while it keeps them, and Save .har carries the rest as log._events.
//
//   node test/e2e/scenarios/events-held.mjs
//
// Both servers sit behind the ingest proxy, which logs the top-level fields
// of every upload, to tell what the extension sent from what a server kept.

import { join } from 'node:path';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const HELD = 'This server stores network only; page activity stays in this browser (Save .har).';
const REFUSED = "The server did not keep this capture's page activity; it stays in this browser (Save .har).";

await h.scenario('events-held', async (t) => {
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.allowDownloads(await h.newDir('downloads'));
  const ready = (p) => p.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });

  // --- release 1.0.0's reference server, which has no events feature ---------------
  const release = await h.exportRelease(await h.newDir(h.PREVIOUS_RELEASE), ['reference-server']);
  const old = await h.startReferenceServer({ dataDir: await h.newDir('old-server'), script: join(release, 'reference-server', 'server.mjs') });
  const oldProxy = await h.startIngestProxy({ target: old.url });
  await ext.setSettings({ serverBase: oldProxy.url, ingestSecret: h.SECRET, project: PROJECT });
  const token = h.token('held');
  const page = await h.openPage(browser, site.url(`/activity?token=${token}`));
  await ready(page);
  await ext.chooseRecording({ actions: true });
  const before = await ext.waitForPopup((p) => p.pageNote !== null, { what: 'the note before Start' });
  t.check('before Start the popup says page activity would stay in this browser', before.pageNote === HELD, JSON.stringify(before.pageNote));

  const started = await ext.startCapture({ label: 'held', project: PROJECT });
  const heldId = started.state.captureId;
  await Promise.all([page.waitForNavigation(), page.click('#next')]);
  await ready(page);
  await ext.waitForEvent((e) => e.kind === 'navigate' && e.how === 'load', { what: 'the navigation' });
  await ext.mark('kept in the browser');
  const during = await ext.waitForPopup((p) => p.pageNote !== null && p.events >= 4, { what: 'the note while recording' });
  t.check(
    'while recording the policy says the server keeps no events, and the popup says so',
    started.state.policy?.server?.events === false && during.pageNote === HELD,
    JSON.stringify({ server: started.state.policy?.server, note: during.pageNote }),
  );
  await ext.pushNow();
  const stopped = await ext.stopCapture();
  // Stop's answer paints all of the popup, not only its title and counts.
  t.check(
    'when Stop answers, the popup shows the capture stopped throughout: the project picker enabled, no Mark, the note kept',
    stopped.popup.projectDisabled === false && stopped.popup.mark === false && stopped.popup.pageNote === HELD,
    JSON.stringify({ projectDisabled: stopped.popup.projectDisabled, mark: stopped.popup.mark, note: stopped.popup.pageNote }),
  );
  // The popup repaints once a second: the list shows the capture kept once it has caught up.
  const waiting = (
    await ext.waitForPopup((p) => p.waiting.some((w) => w.captureId === heldId && w.text.includes('kept in this browser')), {
      what: 'the capture in the waiting list, kept',
    })
  ).waiting.find((w) => w.captureId === heldId);
  const counts = await ext.queueCounts();
  const chunks = oldProxy.rows.filter((r) => r.op === 'chunk' && r.captureId === heldId);
  const finish = oldProxy.rows.find((r) => r.op === 'finish' && r.captureId === heldId);
  t.check(
    'no chunk and no finish carries events to a server without the feature, and every request reached it',
    chunks.length > 0 && chunks.every((r) => !r.fields.includes('events')) && finish && !finish.fields.includes('events') && stopped.state.pending === 0,
    JSON.stringify({ chunks: chunks.map((r) => r.fields), finish: finish?.fields, pending: stopped.state.pending }),
  );
  const listed = h.parseList(await h.cli(['list', '--project', PROJECT], { url: old.url })).find((r) => r.id === heldId);
  t.check('the capture is finished on the server, with its requests', listed && !listed.recording && listed.requests === stopped.state.uploaded, JSON.stringify(listed));
  const refused = await h.cli(['events', heldId, '--project', PROJECT], { url: old.url, allowFail: true });
  t.check(
    'netcapture events says the server does not store page activity',
    refused.code === 1 && refused.stderr.includes('this server does not store page activity'),
    JSON.stringify(refused),
  );
  t.check(
    'the events stay in the browser, listed as kept with Save .har and Discard',
    counts.byCapture[heldId]?.finished === true &&
      counts.byCapture[heldId].events === stopped.state.events &&
      counts.byCapture[heldId].entries === 0 &&
      waiting?.text === `${stopped.state.events} events from ${heldId} kept in this browser: the server does not store page activity.`,
    JSON.stringify({ queue: counts.byCapture[heldId], waiting }),
  );
  const saved = await ext.saveHar({ captureId: heldId });
  const kinds = (saved.har?.log._events ?? []).map((e) => (e.kind === 'navigate' ? `navigate ${e.how}` : e.kind));
  t.check(
    'Save .har carries them as log._events, with the policy, and no request, which the server has',
    // The link's click too, which the page agent records.
    h.canonical(kinds) === h.canonical(['session', 'navigate existing', 'click', 'navigate load', 'mark']) &&
      saved.har.log._events.find((e) => e.kind === 'mark').text === 'kept in the browser' &&
      saved.har.log._capture.policy?.actions === true &&
      saved.har.log.entries.length === 0,
    JSON.stringify({ kinds, entries: saved.har?.log.entries.length }),
  );

  // The next Start discards them, as a capture recorded with uploads off.
  const current = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  const proxy = await h.startIngestProxy({ target: current.url });
  await ext.setSettings({ serverBase: proxy.url });
  const next = await ext.startCapture({ label: 'after-held', project: PROJECT });
  const afterNext = await ext.queueCounts();
  t.check('the next Start leaves none of them', !afterNext.byCapture[heldId], JSON.stringify(afterNext.byCapture));
  // So does Start's: the note of the capture before is gone at once. Left to
  // the popup's next refresh, up to a second later, it moved Mark away from
  // under a click meant for it.
  t.check(
    'when Start answers, the popup shows the new capture throughout: no note, as its server keeps events, Mark, and the project picker disabled',
    next.popup.pageNote === null && next.popup.mark === true && next.popup.projectDisabled === true,
    JSON.stringify({ note: next.popup.pageNote, mark: next.popup.mark, projectDisabled: next.popup.projectDisabled }),
  );

  // --- a server whose operator turns the events feature off meanwhile --------------
  const { captureId } = next.state;
  await ext.waitForEvent((e) => e.kind === 'session', { server: current, project: PROJECT, what: 'the session' });
  await ext.mark('first');
  const pushed = await ext.pushNow();
  const kept = await h.cli(['events', captureId, '--project', PROJECT, '--format', 'json'], { url: current.url });
  const firstCount = JSON.parse(kept).count;
  t.check('a server that keeps events gets them', pushed.pending === 0 && firstCount >= 3, `${firstCount} events on the server`);

  await current.stop();
  const without = await h.startReferenceServer({ dataDir: current.dataDir, port: current.port, env: { NETCAPTURE_FEATURES: 'policy' } });
  await ext.mark('second');
  await page.goto(site.url(`/activity?token=${token}`));
  await ready(page);
  await page.click('#push');
  await ext.waitForEvent((e) => e.kind === 'navigate' && e.how === 'same-document', { what: 'the route' });
  await ext.pushNow();
  const gap = await ext.waitForEvent((e) => e.kind === 'gap', { what: 'the gap' });
  const note = await ext.waitForPopup((p) => p.pageNote !== null, { what: 'the note' });
  // More recorded after the refusal, a page and a mark, and pushed: the
  // chunks that carry it are the ones sent after the gap.
  await page.goto(site.url(`/activity?token=${token}&after=gap`));
  await ready(page);
  await ext.waitForEvent((e) => e.kind === 'navigate' && e.url?.endsWith('&after=gap'), { what: 'the page after the gap' });
  await ext.mark('third');
  await ext.pushNow();
  const sentAfter = proxy.rows.filter((r) => r.op === 'chunk' && r.captureId === captureId && r.at > (gap.t ?? 0));
  t.check(
    'a reply that does not count the events keeps them here, records a gap, and none is sent to that server again',
    gap.reason === 'server-unsupported' && sentAfter.length > 0 && sentAfter.every((r) => !r.fields.includes('events')) && note.pageNote === REFUSED,
    JSON.stringify({ gap, after: sentAfter.map((r) => r.fields), note: note.pageNote }),
  );
  await ext.stopCapture();
  const savedRefused = await ext.saveHar({ captureId });
  const local = savedRefused.har?.log._events ?? [];
  t.check(
    'Save .har has what the server did not keep: the second mark, the route, the gap, and what came after',
    local.some((e) => e.kind === 'mark' && e.text === 'second') &&
      local.some((e) => e.kind === 'navigate' && e.how === 'same-document') &&
      local.some((e) => e.kind === 'gap' && e.reason === 'server-unsupported') &&
      local.some((e) => e.kind === 'mark' && e.text === 'third') &&
      !local.some((e) => e.kind === 'mark' && e.text === 'first'),
    JSON.stringify(local.map((e) => e.kind)),
  );
  await without.stop();
  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
