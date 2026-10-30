// A sweep beside a real recording: `netcapture gc` against a reference server
// with the blobs feature, while the extension records to the same project,
// its bodies stored once, chosen as Custom (All, No limit) in the popup.
//
//   node test/e2e/scenarios/blob-sweep.mjs
//
// What a sweep has to get right here is a capture that refers to blobs it never
// uploaded. A page is recorded, its capture deleted, and its blobs made two days
// old, which leaves a project of old blobs no capture refers to. The same page
// is then recorded again: the bytes are the same, `have` finds them present,
// and the extension sends chunks that refer to blobs a sweep is about to remove,
// without uploading a thing. gc runs through a proxy here that holds it at a
// chosen request, so that each capture lands at the moment it is meant to: once
// between two pages of gc's walk, and once with the walk done, before it
// removes anything. Each time gc must stop and say so, and the capture must
// read back whole.
//
// Then, with nothing recording, gc removes what no capture refers to, keeps
// what one does, and with the last capture deleted leaves no blob and no
// directory.

import { createHash, randomUUID } from 'node:crypto';
import { readdir, stat, utimes } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { noise, randomJson } from '../../site/server.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const TEXT = 200_000;
const BINARY = 200_000;
const POST = 200_000;
const FRAME = 1000;
const DAY = 86_400_000;

/**
 * A proxy in front of `target` for gc alone, which holds back the first
 * request `when` picks until the gate is opened. `held` resolves once it has
 * one, and `log` lists what it passed on, as "METHOD status".
 */
async function gcGate(target, when) {
  const held = h.deferred();
  const opened = h.deferred();
  const log = [];
  let holding = false;
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const url = new URL(req.url, target);
    if (!holding && when(req.method, url)) {
      holding = true;
      held.resolve();
      await opened.promise;
    }
    const upstream = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: { 'x-netcapture-secret': req.headers['x-netcapture-secret'] ?? '' },
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(pieces),
    });
    if (url.searchParams.get('view') === 'blobs') log.push(`${req.method} ${upstream.status}`);
    const headers = { 'content-type': upstream.headers.get('content-type') ?? 'application/json' };
    if (upstream.headers.has('retry-after')) headers['retry-after'] = upstream.headers.get('retry-after');
    res.writeHead(upstream.status, headers);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });
  await new Promise((done) => server.listen(0, h.HOST, done));
  return {
    url: `http://${h.HOST}:${server.address().port}`,
    held: held.promise,
    open: () => opened.resolve(),
    log,
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}

/** Every file below `dir`, by its path. */
const filesUnder = async (dir) => {
  const items = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return items.filter((item) => item.isFile()).map((item) => join(item.parentPath, item.name));
};

await h.scenario('blob-sweep', async (t) => {
  const dataDir = await h.newDir('server');
  const ref = await h.startReferenceServer({ dataDir, env: { NETCAPTURE_FEATURES: 'policy,events,blobs' } });
  const proxy = await h.startIngestProxy({ target: ref.url });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  await ext.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: PROJECT });
  const page = await h.openPage(browser, site.url('/blank'));
  const chosen = await ext.chooseRecording({ preset: 'custom', bodies: 'all', cap: null });
  t.check('Custom with every body and no limit is chosen in the popup', chosen?.bodies === 'all' && chosen.maxBodyBytes === null, JSON.stringify(chosen));
  await ext.closePopup();

  const blobsDir = join(dataDir, 'blobs', PROJECT);
  const token = h.token('sweep');
  const want = {
    text: randomJson(TEXT, `${token}-text`),
    binary: noise(BINARY, `${token}-binary`).toString('base64'),
    post: `${token}:${'p'.repeat(POST - token.length - 1)}`,
  };
  const record = async (label, { stop = true } = {}) => {
    const started = await ext.startCapture({ label, project: PROJECT });
    const { captureId } = started.state;
    await page.goto(site.url(`/blobs-page?token=${token}&text=${TEXT}&binary=${BINARY}&post=${POST}&frame=${FRAME}`));
    await h.pageDone(page, { timeout: 60_000 });
    await ext.waitForAllRecorded([`${token}-text`, `${token}-text&again=1`, `${token}-other`, `${token}-binary`, `${token}-post`, `${token}-small`], {
      server: ref,
      project: PROJECT,
      timeout: 30_000,
    });
    if (stop) await ext.stopCapture({ drain: true });
    return captureId;
  };
  /** Whether a capture reads back with every body whole, as the site sent it and was sent it. */
  const whole = async (captureId) => {
    const har = await h.cliGetHar(captureId, { url: ref.url, project: PROJECT });
    const entry = (part) => har.log.entries.find((e) => e.request.url.includes(part)) ?? null;
    const bodies = [entry(`${token}-text`)?.response.content, entry(`${token}-binary`)?.response.content, entry(`${token}-post`)?.request.postData];
    return {
      ok:
        bodies[0]?.text === want.text &&
        bodies[1]?.text === want.binary &&
        bodies[2]?.text === want.post &&
        bodies.every((body) => body?._blob && !body._blobMissing),
      detail: JSON.stringify(bodies.map((body) => [body?.text?.length, Boolean(body?._blob), body?._blobMissing ?? false])),
    };
  };
  const deleteCapture = (captureId) => h.cli(['rm', captureId, '--project', PROJECT], { url: ref.url });
  /** Makes every blob of the project look uploaded two days ago. */
  const age = async () => {
    const when = new Date(Date.now() - 2 * DAY);
    for (const file of await filesUnder(join(blobsDir, 'sha256'))) await utimes(file, when, when);
  };
  const gc = (url, ...args) => h.cli(['gc', '--project', PROJECT, ...args], { url, allowFail: true, timeout: 120_000 });
  const stoppedLine = `not swept: ${PROJECT} was written during the sweep (it may be recording); retry in 10 min`;

  t.section('a project of old blobs');
  const first = await record('first');
  t.check('the first recording reads back whole', (await whole(first)).ok, (await whole(first)).detail);
  const stored = (await filesUnder(join(blobsDir, 'sha256'))).length;
  t.check('its bodies are stored as blobs', stored >= 3, stored);
  await deleteCapture(first);
  await age();
  const dry = await gc(ref.url, '--dry-run');
  t.check('with its capture deleted and its blobs old, gc would remove them all', dry.code === 0 && dry.stdout.includes(`${stored} unreferenced and uploaded more than 24h ago`), dry.stdout + dry.stderr);

  t.section('a capture between two pages of the walk');
  {
    const gate = await gcGate(ref.url, (method, url) => method === 'GET' && url.searchParams.has('cursor'));
    const uploads = proxy.rows.length;
    const running = gc(gate.url);
    await gate.held;
    const second = await record('second');
    const sent = proxy.rows.slice(uploads);
    t.check('the second recording asks have, and uploads no blob: it refers to the old ones', sent.some((row) => row.op === 'have') && !sent.some((row) => row.op === 'blob'), JSON.stringify(sent.map((row) => row.op)));
    gate.open();
    const swept = await running;
    await gate.close();
    t.check('gc, held between two pages, stops and says the project was written', swept.code === 1 && swept.stderr.trim() === stoppedLine, `${swept.code} ${swept.stdout} ${swept.stderr}`);
    t.check('it asked to remove nothing', !gate.log.includes('DELETE 200') || gate.log.filter((line) => line.startsWith('DELETE')).length === 1, gate.log.join(', '));
    const read = await whole(second);
    t.check('the second recording reads back whole', read.ok, read.detail);
    await deleteCapture(second);
    await age();
  }

  t.section('a capture after the walk, before the removal');
  let third;
  {
    const gate = await gcGate(ref.url, (method, url) => method === 'DELETE' && url.searchParams.has('sweep'));
    const running = gc(gate.url);
    await gate.held;
    third = await record('third');
    gate.open();
    const swept = await running;
    await gate.close();
    t.check('gc, held with its walk done, stops and says the project was written', swept.code === 1 && swept.stderr.trim() === stoppedLine, `${swept.code} ${swept.stdout} ${swept.stderr}`);
    t.check('its removal was refused', gate.log.includes('DELETE 409'), gate.log.join(', '));
    const read = await whole(third);
    t.check('the third recording reads back whole', read.ok, read.detail);
  }

  t.section('while recording');
  {
    const live = await record('live', { stop: false });
    const swept = await gc(ref.url);
    t.check('gc beside a capture that has stopped writing removes nothing a capture refers to', swept.code === 0 && swept.stdout.includes('removed 0'), `${swept.stdout} ${swept.stderr}`);
    await ext.stopCapture({ drain: true });
    const read = await whole(live);
    t.check('and that capture reads back whole', read.ok, read.detail);
    await deleteCapture(live);
  }

  t.section('with nothing recording');
  {
    const extra = randomUUID();
    const digest = `sha256:${createHash('sha256').update(extra).digest('hex')}`;
    const reply = await fetch(`${ref.url}/api/ingest`, {
      method: 'POST',
      headers: { 'x-netcapture-secret': h.SECRET },
      body: JSON.stringify({ op: 'blob', captureId: 'stray', project: PROJECT, digest, bytes: Buffer.byteLength(extra), text: extra }),
    });
    t.check('a stray blob is stored', reply.ok, reply.status);
    await age();
    const swept = await gc(ref.url);
    t.check('gc removes what no capture refers to, and keeps what one does', swept.code === 0 && /removed 1 .* kept \d+/.test(swept.stdout), `${swept.stdout} ${swept.stderr}`);
    const read = await whole(third);
    t.check('the capture left reads back whole', read.ok, read.detail);
    await deleteCapture(third);
    await age();
    const last = await gc(ref.url);
    t.check('with the last capture deleted, gc removes every blob', last.code === 0 && last.stdout.includes('kept 0'), `${last.stdout} ${last.stderr}`);
    const gone = await stat(blobsDir).then(() => false, () => true);
    t.check('and leaves no directory of the project', gone, blobsDir);
    const list = await h.cli(['gc', '--list'], { url: ref.url });
    t.check('gc --list says no project has blobs', list.trim() === 'no project has blobs', list);
  }
});
