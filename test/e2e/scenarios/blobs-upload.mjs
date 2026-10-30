// Bodies stored once: the extension against a server with the blobs feature,
// with every body kept and no limit, the bodies Full site keeps, chosen as
// Custom (Bodies All, Cap No limit) in the popup.
//
//   node test/e2e/scenarios/blobs-upload.mjs
//
// Each capture records /blobs-page: two JSON bodies of 3,000,000 bytes that
// do not compress, one of them fetched twice under two URLs, a binary body
// of 5 MiB (base64 of more than 4.4 million characters, which a check of
// groups of four characters ran out of stack on), a text/plain POST of
// 2,000,000 bytes (more than the 1,000,000 bytes Chrome hands over with a
// request: it hands this one over once the request is done), a small JSON,
// and a WebSocket frame of 200,000 characters (more than the 65,536 bytes
// 1.0 kept of one), echoed back. The reference server offers the blobs feature,
// behind a proxy that logs every op and can answer for it: a chunk's reply
// without its count of references, as from a server rolled back to a release
// without blobs, and 503 to every blob op, as from a storage too busy. A
// second reference server offers no blobs.
//
// Chrome keeps the extension's IndexedDB on its SQLite backend, as Chrome for
// Testing, which CI runs, does for a new profile (Google Chrome keeps it in
// LevelDB), and the service worker collects its garbage every GC_MS, until
// it is restarted: a blob whose write needed a Blob the worker had let go of
// failed then on every run (see blob-writes.mjs), where on CI it failed now
// and then, and in LevelDB never.

import { createHash } from 'node:crypto';

import { noise, randomJson } from '../../site/server.mjs';
import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const TEXT = 3_000_000;
const BINARY = 5 * 1024 * 1024;
const POST = 2_000_000;
const FRAME = 200_000;
const GC_MS = 10;
const json = (value) => JSON.stringify(value);
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** What the fixture site sends and is sent for `token`, as /blobs-page asks for it. */
function expected(token) {
  const text = randomJson(TEXT, `${token}-text`);
  const other = randomJson(TEXT, `${token}-other`);
  const binary = noise(BINARY, `${token}-binary`);
  const post = `${token}:${'p'.repeat(POST - token.length - 1)}`;
  const frame = `${token}:${'w'.repeat(FRAME - token.length - 1)}`;
  return {
    text,
    other,
    binary: binary.toString('base64'),
    post,
    frame,
    digests: {
      text: digestOf(Buffer.from(text)),
      other: digestOf(Buffer.from(other)),
      binary: digestOf(binary),
      post: digestOf(Buffer.from(post)),
    },
  };
}

await h.scenario('blobs-upload', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server'), env: { NETCAPTURE_FEATURES: 'policy,events,blobs' } });
  const answers = { stripRefs: false, busy: false };
  const proxy = await h.startIngestProxy({
    target: ref.url,
    // A server that took the chunk without counting its references.
    rewrite: (row, reply) => {
      if (!answers.stripRefs || row.op !== 'chunk' || !reply || typeof reply !== 'object') return null;
      const { refs, ...rest } = reply;
      return rest;
    },
    // A storage too busy for blobs, as Vercel Blob's rate limit makes it.
    refuse: (row) =>
      answers.busy && (row.op === 'have' || row.op === 'blob')
        ? { status: 503, headers: { 'content-type': 'application/json', 'retry-after': '1' }, body: '{"error":"storage busy"}' }
        : null,
  });
  const plain = await h.startReferenceServer({ dataDir: await h.newDir('server-plain'), env: { NETCAPTURE_FEATURES: 'policy,events' } });
  const plainProxy = await h.startIngestProxy({ target: plain.url });
  const site = await h.startFixtureSite();
  const { browser, ext, profileDir } = await h.launchChrome({ args: ['--enable-features=IdbSqliteBackingStore', '--js-flags=--expose-gc'] });
  const gc = await ext.evaluate((ms) => {
    setInterval(() => globalThis.gc(), ms);
    return typeof globalThis.gc;
  }, GC_MS);
  await ext.setSettings({ serverBase: proxy.url, ingestSecret: h.SECRET, project: PROJECT });
  const page = await h.openPage(browser, site.url('/blank'));

  // What this scenario runs on, for the writes of its blobs to be put to
  // the test: without either, Chrome writes them all (see blob-writes.mjs).
  const backend = await h.extensionIndexedDb(profileDir, ext.id);
  t.check("the extension's IndexedDB is on Chrome's SQLite backend", backend.sqlite, backend.names.join());
  t.check('and the worker collects garbage as it records', gc === 'function', gc);

  t.check(
    'the extension holds unlimitedStorage, for what waits to upload',
    await ext.evaluate(() => chrome.permissions.contains({ permissions: ['unlimitedStorage'] })),
    'chrome.permissions.contains',
  );

  const chosen = await ext.chooseRecording({ preset: 'custom', bodies: 'all', cap: null });
  t.check('Custom with every body and no limit is chosen in the popup', chosen?.bodies === 'all' && chosen.maxBodyBytes === null, json(chosen));
  await ext.closePopup();

  /**
   * Record /blobs-page as a capture labelled `label`, with `token`, and
   * stop: resolves to { captureId, policy, rows (the proxy's for it),
   * popup (what it showed while recording) }.
   */
  const record = async (label, token, { via = proxy, server = ref, drain = true } = {}) => {
    const started = await ext.startCapture({ label, project: PROJECT });
    const { captureId } = started.state;
    await page.goto(site.url(`/blobs-page?token=${token}&text=${TEXT}&binary=${BINARY}&post=${POST}&frame=${FRAME}`));
    await h.pageDone(page, { timeout: 60_000 });
    // Queued, or uploaded already: chunks go while the capture records.
    await ext.waitForAllRecorded([`${token}-text`, `${token}-text&again=1`, `${token}-other`, `${token}-binary`, `${token}-post`, `${token}-small`, `${token}-ws`], {
      server,
      project: PROJECT,
      timeout: 30_000,
    });
    const popup = await ext.readPopup();
    await ext.closePopup();
    await ext.stopCapture({ drain });
    return { captureId, policy: started.state.policy, rows: () => via.rows.filter((r) => r.captureId === captureId), popup };
  };
  /** A HAR's entry for a URL part, its body as `get` gives it. */
  const entryOf = (har, part) => har.log.entries.find((e) => e.request.url.includes(part)) ?? null;
  const framesOf = (har, token) =>
    har.log.entries
      .filter((e) => e.request.url.includes(`${token}-ws`))
      .sort((a, b) => (a._segment ?? 0) - (b._segment ?? 0))
      .flatMap((e) => e._webSocketMessages ?? []);
  /** Whether `har` holds every body of `token` whole, as the site sent it and was sent it. */
  const whole = (har, token, want) => {
    const text = entryOf(har, `${token}-text`)?.response.content;
    const again = entryOf(har, `${token}-text&again=1`)?.response.content;
    const other = entryOf(har, `${token}-other`)?.response.content;
    const binary = entryOf(har, `${token}-binary`)?.response.content;
    const post = entryOf(har, `${token}-post`)?.request.postData;
    const frames = framesOf(har, token);
    return {
      ok:
        text?.text === want.text &&
        again?.text === want.text &&
        other?.text === want.other &&
        binary?.text === want.binary &&
        binary.encoding === 'base64' &&
        post?.text === want.post &&
        frames.some((f) => f.type === 'send' && f.data === want.frame && !f._truncated) &&
        // The site echoes a message as "echo:<message>".
        frames.some((f) => f.type === 'receive' && f.data === `echo:${want.frame}` && !f._truncated),
      detail: json({
        same: {
          text: text?.text === want.text,
          again: again?.text === want.text,
          other: other?.text === want.other,
          binary: binary?.text === want.binary,
          post: post?.text === want.post,
        },
        text: [text?.text?.length, text?._blob],
        again: again?.text?.length,
        other: other?.text?.length,
        binary: [binary?.text?.length, binary?.encoding],
        post: [post?.text?.length, post?._bodySkipped],
        frames: frames.map((f) => [f.type, f.data?.length, f._truncated ?? false]),
      }),
    };
  };

  // --- a server that offers blobs -----------------------------------------------
  t.section('blobs');
  const token = h.token('blobs');
  const want = expected(token);
  const first = await record('blobs', token);
  const rows = first.rows();
  const ops = rows.map((r) => r.op);
  const blobOps = rows.filter((r) => r.op === 'blob');
  const haves = rows.filter((r) => r.op === 'have');
  const firstReferring = rows.findIndex((r) => r.op === 'chunk' && r.references?.length);
  const har = await h.cliGetHar(first.captureId, { url: ref.url, project: PROJECT });
  const countsAfter = await ext.queueCounts();
  const leftAfter = countsAfter.byCapture[first.captureId] ?? null;
  const blobRowsAfter = countsAfter.blobRows?.[first.captureId] ?? 0;

  t.check(
    'the policy pins the blobs the server offered, and frames up to 1 MiB, request bodies handed over with their requests up to 1,000,000 bytes',
    first.policy?.server?.blobs === true && first.policy.maxPostBytes === 1_000_000 && first.policy.wsFrameBytes === 1_048_576 && first.policy.maxBodyBytes === null,
    json(first.policy),
  );
  t.check('the popup counts the blobs waiting while it records', typeof first.popup.blobs === 'string' && /^\d+ \(/.test(first.popup.blobs), json(first.popup.blobs));
  t.check(
    'and says how much the extension keeps in this browser, with no warning under 2 GiB',
    typeof first.popup.local === 'string' && /^[\d.]+ (B|KB|MB|GB)$/.test(first.popup.local) && first.popup.localWarning === false,
    json([first.popup.local, first.popup.localWarning]),
  );
  t.check(
    'each large body is uploaded once as a blob, the body fetched twice once, and the small one not',
    blobOps.length === 4 &&
      blobOps.every((r) => r.status === 200 && r.reply?.ok === true) &&
      json(blobOps.map((r) => r.digest).sort()) === json(Object.values(want.digests).sort()),
    json(blobOps.map((r) => [r.digest, r.status, r.raw])),
  );
  // What the server was known to have before each chunk: what a have
  // before it found there, and what was uploaded before it.
  const unprovided = [];
  rows.forEach((row, i) => {
    if (row.op !== 'chunk' || !row.references?.length) return;
    const before = rows.slice(0, i);
    const had = new Set(before.filter((r) => r.op === 'have' && r.status === 200).flatMap((r) => r.digests.filter((d) => !r.reply.missing.includes(d))));
    const uploadedBefore = new Set(before.filter((r) => r.op === 'blob' && r.status === 200).map((r) => r.digest));
    for (const digest of row.references) if (!had.has(digest) && !uploadedBefore.has(digest)) unprovided.push([row.seq, digest]);
  });
  t.check(
    "have asks first which of a chunk's blobs the project lacks, and a chunk that refers to blobs goes once the server has them all",
    haves.length >= 1 && firstReferring > -1 && ops.indexOf('have') < ops.indexOf('blob') && unprovided.length === 0,
    `${ops.join(' ')}; referred to before the server had them: ${json(unprovided)}`,
  );
  t.check(
    'every chunk the server took counts the blobs it refers to',
    rows.filter((r) => r.op === 'chunk').every((r) => r.status === 200 && r.reply?.refs === r.references.length),
    json(rows.filter((r) => r.op === 'chunk').map((r) => [r.seq, r.references.length, r.reply?.refs])),
  );
  const sent = whole(har, token, want);
  t.check('the server gives every body back whole, the request body of 2 MB and the frame of 200,000 characters included', sent.ok, sent.detail);
  t.check(
    'a body stored as a blob keeps its _blob beside its text in the download, and the small one is inline',
    entryOf(har, `${token}-text`)?.response.content._blob?.digest === want.digests.text &&
      entryOf(har, `${token}-binary`)?.response.content._blob?.digest === want.digests.binary &&
      entryOf(har, `${token}-post`)?.request.postData._blob?.digest === want.digests.post &&
      !('_blob' in (entryOf(har, `${token}-small`)?.response.content ?? {})),
    json(['text', 'binary', 'small'].map((part) => entryOf(har, `${token}-${part}`)?.response.content._blob ?? null)),
  );
  t.check(
    'once the capture is finished, nothing of it is kept in this browser, no blob record or payload of it included',
    leftAfter === null && blobRowsAfter === 0,
    json({ leftAfter, blobRowsAfter }),
  );

  // --- the same bodies again ------------------------------------------------------
  t.section('dedupe');
  const again = await record('blobs-again', token);
  const againRows = again.rows();
  const againHar = await h.cliGetHar(again.captureId, { url: ref.url, project: PROJECT });
  t.check(
    "a capture of the same bodies asks have, and uploads none of them: the project has them",
    againRows.some((r) => r.op === 'have') && !againRows.some((r) => r.op === 'blob'),
    againRows.map((r) => r.op).join(' '),
  );
  const againWhole = whole(againHar, token, want);
  t.check('and the server gives its bodies back whole', againWhole.ok, againWhole.detail);

  // --- a server that stops counting references --------------------------------------
  t.section('refs-repair');
  answers.stripRefs = true;
  const repairToken = h.token('repair');
  const repairWant = expected(repairToken);
  const repair = await record('blobs-repair', repairToken);
  answers.stripRefs = false;
  const repairRows = repair.rows().filter((r) => r.op === 'chunk');
  const refused = repairRows.find((r) => r.references.length);
  // Sent again under its seq, inline: as many of its entries as fit the
  // batch, now that they hold their bodies, and the rest under the seqs
  // after it.
  const after = refused ? repairRows.filter((r) => r.at > refused.at) : [];
  const resent = after.filter((r) => r.seq === refused.seq);
  const carried = new Set(after.flatMap((r) => r.urls));
  const repairHar = await h.cliGetHar(repair.captureId, { url: ref.url, project: PROJECT });
  t.check(
    'a chunk whose reply does not count its references is sent again under its seq, its bodies inline, its entries in it and the chunks after',
    Boolean(refused) && resent.length === 1 && refused.urls.every((url) => carried.has(url)),
    json(repairRows.map((r) => [r.seq, r.entries, r.references.length])),
  );
  t.check('and the capture sends no reference after it', after.length > 0 && after.every((r) => r.references.length === 0), json(after.map((r) => [r.seq, r.references.length])));
  const repaired = whole(repairHar, repairToken, repairWant);
  t.check(
    'the server gives every body of the capture whole, as stored inline',
    repaired.ok && !('_blob' in (entryOf(repairHar, `${repairToken}-text`)?.response.content ?? {})),
    repaired.detail,
  );

  // --- a server without blobs -----------------------------------------------------------
  t.section('no-blobs');
  await ext.setSettings({ serverBase: plainProxy.url });
  const plainToken = h.token('plain');
  const plainWant = expected(plainToken);
  const bare = await record('no-blobs', plainToken, { via: plainProxy, server: plain });
  const bareOps = bare.rows().map((r) => r.op);
  const bareHar = await h.cliGetHar(bare.captureId, { url: plain.url, project: PROJECT });
  t.check('against a server without blobs, the policy says so, and the popup counts no blobs', bare.policy?.server?.blobs === false && bare.popup.blobs === null, json([bare.policy?.server, bare.popup.blobs]));
  t.check('nothing is asked or uploaded as a blob, and no chunk refers to one', !bareOps.includes('have') && !bareOps.includes('blob') && bare.rows().every((r) => !r.references?.length), bareOps.join(' '));
  const bareWhole = whole(bareHar, plainToken, plainWant);
  t.check('every body goes inline, the request body of 2 MB and the frame included, as before', bareWhole.ok && !JSON.stringify(bareHar).includes('"_blob"'), bareWhole.detail);
  await ext.setSettings({ serverBase: proxy.url });

  // --- Save .har of what waits ------------------------------------------------------------
  t.section('save-har');
  await ext.allowDownloads(await h.newDir('downloads'));
  answers.busy = true;
  const heldToken = h.token('held');
  const heldWant = expected(heldToken);
  const held = await record('blobs-held', heldToken);
  // The popup refreshes once a second: what it showed while recording can
  // be from before the last body was filed.
  const waiting = await ext
    .waitForPopup((p) => p.waiting.some((w) => w.captureId === held.captureId) && Boolean(p.blobs?.startsWith('4 (')), { what: 'the capture waiting to upload, with its 4 blobs' })
    .catch(() => null);
  const counts = (await ext.queueCounts()).byCapture[held.captureId];
  const saved = await ext.saveHar({ captureId: held.captureId });
  t.check(
    'a capture whose blobs the storage was too busy for waits, its blobs in this browser, which the popup counts: 4',
    counts?.blobs === 4 && counts.entries > 0 && Boolean(waiting),
    json({ counts, popup: waiting?.blobs ?? null, whileRecording: held.popup.blobs }),
  );
  t.check(
    "Save .har downloads an object URL of the file, as it was asked for",
    saved.requested.length === 1 && saved.requested[0].scheme === 'blob' && saved.requested[0].filename === `${held.captureId}.har` && saved.sameAsRequested,
    json(saved.requested),
  );
  const local = saved.har ? whole(saved.har, heldToken, heldWant) : { ok: false, detail: 'no HAR' };
  t.check('Save .har puts every body back from the blobs this browser holds', local.ok, local.detail);
  t.check(
    'with its _blob beside it, as the server download has it',
    entryOf(saved.har, `${heldToken}-text`)?.response.content._blob?.digest === heldWant.digests.text &&
      entryOf(saved.har, `${heldToken}-post`)?.request.postData._blob?.digest === heldWant.digests.post,
    json(entryOf(saved.har, `${heldToken}-text`)?.response.content._blob ?? null),
  );
  // The service worker restarted, and then the extension reloaded, while
  // the blobs wait: their payloads, Blobs in IndexedDB, are still there, the
  // bytes they take are counted again, and the upload goes on.
  await ext.restartWorker();
  const afterRestart = (await ext.queueCounts()).byCapture[held.captureId];
  const restartedPopup = await ext.waitForPopup((p) => p.blobs !== null, { what: 'the blobs waiting after the restart' });
  await ext.closePopup();
  await ext.reloadExtension();
  const afterReload = (await ext.queueCounts()).byCapture[held.captureId];
  const reloadedPopup = await ext.waitForPopup((p) => p.blobs !== null, { what: 'the blobs waiting after the reload' });
  await ext.closePopup();
  t.check(
    'a worker restart and an extension reload keep the blobs waiting, and the popup counts them again',
    afterRestart?.blobs === 4 && afterReload?.blobs === 4 && restartedPopup.blobs.startsWith('4 (') && reloadedPopup.blobs.startsWith('4 ('),
    json({ afterRestart, afterReload, restarted: restartedPopup.blobs, reloaded: reloadedPopup.blobs }),
  );
  answers.busy = false;
  await ext.pushNow();
  await ext.waitForDrain(held.captureId, { timeout: 60_000 });
  const heldHar = await h.cliGetHar(held.captureId, { url: ref.url, project: PROJECT });
  const uploaded = whole(heldHar, heldToken, heldWant);
  t.check('once the storage takes blobs again, Push now uploads them, and the server gives the bodies whole', uploaded.ok, uploaded.detail);
  const heldRows = held.rows();
  t.check(
    'each blob is uploaded once, after the restart and the reload, before the chunk that refers to it',
    json(heldRows.filter((r) => r.op === 'blob' && r.status === 200).map((r) => r.digest).sort()) === json(Object.values(heldWant.digests).sort()),
    json(heldRows.filter((r) => r.op === 'blob').map((r) => [r.digest, r.status])),
  );
});
