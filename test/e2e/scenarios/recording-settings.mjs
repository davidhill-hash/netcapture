// Recording settings: what captures record is chosen in the popup and in
// Settings, kept as one record (migrated from release 1.0's two keys, and
// mirrored back into them), and pinned at Start as the capture's policy,
// which a server that keeps it stores with the capture.
//
//   node test/e2e/scenarios/recording-settings.mjs
//
// Each capture records /bodies-mix, which fetches a body of every kind the
// settings tell apart: 3,000,000 bytes of JSON, larger than release 1.0's
// 2,000,000-byte cap, a binary body, a PNG and a small JSON.

import * as h from '../lib/index.mjs';

const PROJECT = 'blog';
const TEXT_BYTES = 3_000_000;
const BINARY_BYTES = 300_000;
/** The Record choices this version offers: Full site records streams it does not. */
const OFFERED = ['network', 'light', 'standard', 'custom'];

await h.scenario('recording-settings', async (t) => {
  const ref = await h.startReferenceServer({ dataDir: await h.newDir('server') });
  // A server that keeps no policy, as one of release 1.0 does not, behind a
  // proxy that logs what the extension sends it: the server would drop a
  // policy sent all the same.
  const bare = await h.startReferenceServer({ dataDir: await h.newDir('server-bare'), env: { NETCAPTURE_FEATURES: 'none' } });
  const bareProxy = await h.startIngestProxy({ target: bare.url });
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();

  /** The capture's metadata on `server`, as its index gives it. */
  const metadata = async (server, captureId) => {
    const res = await fetch(`${server.url}/api/captures/${encodeURIComponent(captureId)}?project=${PROJECT}&view=index`, {
      headers: { 'x-netcapture-secret': h.SECRET },
    });
    return (await res.json()).capture;
  };

  /** Record /bodies-mix on `page` as a capture labelled `label`; resolves to { captureId, state, stopped, entries }. */
  const recordMix = async (page, label, { server = ref, during = null } = {}) => {
    const started = await ext.startCapture({ label, project: PROJECT });
    const token = h.token(label);
    await page.goto(site.url(`/bodies-mix?token=${token}&text=${TEXT_BYTES}&binary=${BINARY_BYTES}`));
    await h.pageDone(page, { timeout: 30_000 });
    await ext.waitForEntries(5, { timeout: 30_000 });
    const duringResult = during ? await during(started) : null;
    const stopped = await ext.stopCapture();
    const har = await h.cliGetHar(started.state.captureId, { url: server.url, project: PROJECT });
    const find = (part) => har.log.entries.find((e) => e.request.url.includes(part))?.response.content ?? null;
    return {
      captureId: started.state.captureId,
      state: started.state,
      stopped,
      during: duringResult,
      har,
      text: find(`${token}-text`),
      binary: find(`${token}-binary`),
      image: find(`/image.png?token=${token}`),
      small: find(`${token}-small`),
    };
  };

  // --- a browser that ran release 1.0 ---------------------------------------
  t.section('migration');
  // 1.0's Settings saved every body up to 5,000,000 bytes, in two keys.
  await ext.evaluate(() => chrome.storage.local.remove('record'));
  await ext.setSettings({ serverBase: ref.url, ingestSecret: h.SECRET, project: PROJECT, bodies: 'all', maxBodyBytes: 5_000_000 });
  const page = await h.openPage(browser, site.url('/blank'));
  const migrated = await ext.readPopup();
  const stored = await ext.getSettings(['record', 'bodies', 'maxBodyBytes']);
  t.check(
    'the popup shows the settings of 1.0 as Custom: every body, up to 5 MB',
    migrated.record?.preset === 'custom' &&
      migrated.record.bodies === 'all' &&
      migrated.record.cap === '5000000' &&
      migrated.record.caps.some(([value, text]) => value === '5000000' && text === '5 MB') &&
      migrated.record.summary === 'Requests and responses, all bodies up to 5 MB',
    JSON.stringify(migrated.record),
  );
  t.check(
    'the record they make is saved, and the legacy keys keep what 1.0 can use',
    stored.record?.preset === 'custom' &&
      stored.record.bodies === 'all' &&
      stored.record.maxBodyBytes === 5_000_000 &&
      stored.record.actions === false &&
      stored.bodies === 'all' &&
      stored.maxBodyBytes === 2_000_000,
    JSON.stringify(stored),
  );
  t.check(
    'Record offers Network only, Light and Custom, and nothing this version does not record',
    JSON.stringify(migrated.record?.presets) === JSON.stringify(OFFERED),
    JSON.stringify(migrated.record?.presets),
  );
  t.check(
    'Cap offers 1, 2, 10 and 32 MB and No limit',
    ['1000000', '2000000', '10000000', '32000000', 'none'].every((v) => migrated.record?.caps.some(([value]) => value === v)) &&
      migrated.record.caps.find(([value]) => value === 'none')?.[1] === 'No limit',
    JSON.stringify(migrated.record?.caps),
  );

  // --- the popup --------------------------------------------------------------
  t.section('popup');
  const network = await ext.chooseRecording({ preset: 'network' });
  const networkPopup = await ext.waitForPopup((p) => p.record?.preset === 'network', { what: 'Network only shown' });
  const networkKeys = await ext.getSettings(['bodies', 'maxBodyBytes']);
  t.check(
    'picking Network only resets every switch to its values',
    network?.preset === 'network' && network.bodies === 'text' && network.maxBodyBytes === 2_000_000 &&
      networkPopup.record.bodies === 'text' && networkPopup.record.cap === '2000000' &&
      networkKeys.bodies === 'text' && networkKeys.maxBodyBytes === 2_000_000,
    JSON.stringify({ network, popup: networkPopup.record, networkKeys }),
  );
  // Custom picked with Network only's switches: nothing differs from a preset yet.
  await ext.closePopup();
  const pickedCustom = await ext.chooseRecording({ preset: 'custom' });
  await h.observationWindow(600); // the popup's next repaint, and any save it would make
  const customPopup = await ext.readPopup();
  t.check(
    'picking Custom opens Streams and saves nothing: the record is still Network only until a switch changes',
    pickedCustom?.preset === 'network' &&
      JSON.stringify(pickedCustom) === JSON.stringify(network) &&
      customPopup.record.streamsOpen &&
      customPopup.record.preset === 'network',
    JSON.stringify({ pickedCustom, popup: customPopup.record }),
  );
  const noLimit = await ext.chooseRecording({ bodies: 'all', cap: null });
  const noLimitPopup = await ext.waitForPopup((p) => p.record?.cap === 'none', { what: 'No limit shown' });
  const noLimitKeys = await ext.getSettings(['bodies', 'maxBodyBytes']);
  t.check(
    'changing Bodies and Cap makes the choice Custom, saved at once, No limit as null',
    noLimit?.preset === 'custom' && noLimit.bodies === 'all' && noLimit.maxBodyBytes === null &&
      noLimitPopup.record.preset === 'custom' &&
      noLimitPopup.record.summary === 'Requests and responses, all bodies with no size limit, WebSocket frames up to 1 MiB',
    JSON.stringify({ noLimit, popup: noLimitPopup.record }),
  );
  t.check(
    'the legacy keys get min(cap, 2,000,000), never null',
    noLimitKeys.bodies === 'all' && noLimitKeys.maxBodyBytes === 2_000_000,
    JSON.stringify(noLimitKeys),
  );

  // --- a Custom capture: every body, no limit -----------------------------------
  t.section('custom capture');
  const custom = await recordMix(page, 'custom', {
    during: async () => {
      const shown = await ext.waitForPopup((p) => p.recording && p.record?.disabled, { what: 'the controls disabled while recording' });
      // Settings changed while recording do not change the capture.
      await ext.setSettings({ record: { preset: 'network' } });
      await h.observationWindow(1200); // the popup's next repaints
      return { shown: shown.record, after: (await ext.readPopup()).record };
    },
  });
  t.check(
    'while recording, the controls are disabled and show what the capture pinned, whatever Settings say',
    custom.during.shown.preset === 'custom' && custom.during.shown.bodies === 'all' && custom.during.shown.cap === 'none' &&
      custom.during.after.preset === 'custom' && custom.during.after.cap === 'none' && custom.during.after.disabled,
    JSON.stringify(custom.during),
  );
  t.check(
    'Start answers with the policy pinned',
    custom.state.policy?.preset === 'custom' && custom.state.policy.maxBodyBytes === null,
    JSON.stringify(custom.state.policy),
  );
  t.check(
    'the 3,000,000-byte JSON, larger than 1.0\'s cap, is kept whole',
    custom.text?.text?.length === TEXT_BYTES && !custom.text._bodySkipped,
    JSON.stringify({ length: custom.text?.text?.length, skipped: custom.text?._bodySkipped }),
  );
  t.check(
    'the binary body and the image are kept, base64',
    custom.binary?.encoding === 'base64' && Buffer.from(custom.binary.text, 'base64').length === BINARY_BYTES &&
      custom.image?.encoding === 'base64',
    JSON.stringify({ binary: [custom.binary?.encoding, custom.binary?.text?.length, custom.binary?._bodySkipped], image: custom.image?._bodySkipped }),
  );
  const customMeta = await metadata(ref, custom.captureId);
  t.check(
    'the server keeps the policy: Custom, every body, no cap under Chrome\'s ceiling, and its own offer',
    customMeta.policy?.v === 1 &&
      customMeta.policy.preset === 'custom' &&
      customMeta.policy.bodies === 'all' &&
      customMeta.policy.maxBodyBytes === null &&
      customMeta.policy.bodyCeiling === 33_554_432 &&
      customMeta.policy.actions === false &&
      customMeta.policy.server?.policy === true &&
      typeof customMeta.policy.chrome === 'number' &&
      customMeta.policy.extension === h.EXTENSION_VERSION &&
      customMeta.bodies === 'all',
    JSON.stringify(customMeta.policy),
  );
  const listed = await (await fetch(`${ref.url}/api/captures?project=${PROJECT}`, { headers: { 'x-netcapture-secret': h.SECRET } })).json();
  t.check(
    'and returns it in list rows',
    JSON.stringify(listed.captures.find((c) => c.id === custom.captureId)?.policy) === JSON.stringify(customMeta.policy),
    '',
  );
  const customIndex = (await h.cli(['index', custom.captureId], { url: ref.url })).split('\n');
  const customRow = h.parseList(await h.cli(['list', '--project', PROJECT], { url: ref.url })).find((r) => r.id === custom.captureId);
  t.check(
    'netcapture index prints it first, and list prints its preset',
    customIndex[0] === 'policy: Custom · bodies all ≤32MiB (no limit) · credentials masked · cookies kept' &&
      h.parseIndex(customIndex.join('\n')).length === 5 &&
      customRow?.preset === 'Custom' &&
      customRow.label === 'custom',
    `${customIndex[0]}; ${JSON.stringify(customRow)}`,
  );

  // --- a Network only capture -----------------------------------------------------
  t.section('network capture');
  // Settings said Network only since the last capture, as set above while it recorded.
  const afterStop = await ext.waitForPopup((p) => !p.recording && p.record?.preset === 'network' && !p.record.disabled, { what: 'the stored choice after Stop' });
  t.check('after Stop the popup shows what Settings say again, enabled', Boolean(afterStop), JSON.stringify(afterStop.record));
  const net = await recordMix(page, 'network');
  const netPopup = await ext.readPopup();
  await ext.closePopup();
  t.check(
    'after a Network only capture the popup shows no size of what is kept in this browser, as before',
    netPopup.local === null && netPopup.localWarning === false,
    JSON.stringify([netPopup.local, netPopup.localWarning]),
  );
  t.check(
    'Network only leaves out the JSON over 2,000,000 bytes, and the binary bodies',
    net.text?._bodySkipped === 'too-large' && net.binary?._bodySkipped === 'binary' && net.image?._bodySkipped === 'binary' &&
      typeof net.small?.text === 'string' && net.small.text.length > 0,
    JSON.stringify({ text: net.text?._bodySkipped, binary: net.binary?._bodySkipped, image: net.image?._bodySkipped, small: net.small?.text?.length }),
  );
  const netMeta = await metadata(ref, net.captureId);
  const netLine = (await h.cli(['index', net.captureId], { url: ref.url })).split('\n')[0];
  t.check(
    'its policy says Network only, text bodies up to 2,000,000 bytes',
    netMeta.policy?.preset === 'network' &&
      netMeta.policy.bodies === 'text' &&
      netMeta.policy.maxBodyBytes === 2_000_000 &&
      netMeta.policy.bodyCeiling === 2_000_000 &&
      netLine === 'policy: Network only · bodies text ≤2M · credentials masked · cookies kept',
    `${netLine}; ${JSON.stringify(netMeta.policy)}`,
  );

  // Request bodies over the 1,000,000 bytes Chrome is told to hand over with
  // a request (maxPostBytes), under Network only: a fetch's, which Chrome
  // hands over once the request is done, and a form submission's, which it
  // hands over with the request whatever its size. Both are kept whole, as
  // release 1.0 kept them.
  const postToken = h.token('posts');
  const POST_BYTES = 2_000_000;
  const posts = await ext.startCapture({ label: 'network-posts', project: PROJECT });
  await page.goto(site.url('/blank'));
  await page.evaluate(
    async (token, bytes) => {
      await (await fetch(`/api/sink?kind=fetch-${token}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'q'.repeat(bytes) })).text();
      const frame = document.createElement('iframe');
      frame.name = 'sink';
      document.body.append(frame);
      const form = Object.assign(document.createElement('form'), { method: 'post', action: `/api/sink?kind=form-${token}`, target: 'sink' });
      form.append(Object.assign(document.createElement('input'), { type: 'hidden', name: 'v', value: 'f'.repeat(bytes) }));
      document.body.append(form);
      await new Promise((resolve) => {
        frame.onload = resolve;
        form.submit();
      });
    },
    postToken,
    POST_BYTES,
  );
  await ext.waitForAllRecorded([`kind=fetch-${postToken}`, `kind=form-${postToken}`], { server: ref, project: PROJECT, timeout: 30_000 });
  await ext.stopCapture();
  const postsHar = await h.cliGetHar(posts.state.captureId, { url: ref.url, project: PROJECT });
  const postOf = (part) => postsHar.log.entries.find((e) => e.request.url.includes(part))?.request.postData ?? null;
  const fetched = postOf(`kind=fetch-${postToken}`);
  const formed = postOf(`kind=form-${postToken}`);
  t.check(
    'Network only keeps a request body of 2,000,000 bytes whole, a fetch\'s and a form submission\'s, though Chrome is told to hand over 1,000,000 with a request',
    posts.state.policy?.maxPostBytes === 1_000_000 &&
      fetched?.text === 'q'.repeat(POST_BYTES) &&
      formed?.text === `v=${'f'.repeat(POST_BYTES)}` &&
      !fetched._bodySkipped &&
      !formed._bodySkipped,
    JSON.stringify({ maxPostBytes: posts.state.policy?.maxPostBytes, fetch: [fetched?.text?.length, fetched?._bodySkipped], form: [formed?.text?.length, formed?._bodySkipped] }),
  );

  // --- a server that keeps no policy ----------------------------------------------
  t.section('server without the feature');
  await ext.setSettings({ serverBase: bareProxy.url });
  const old = await recordMix(page, 'bare', { server: bare });
  const oldMeta = await metadata(bare, old.captureId);
  const oldLine = (await h.cli(['index', old.captureId], { url: bare.url })).split('\n')[0];
  const oldRow = h.parseList(await h.cli(['list', '--project', PROJECT], { url: bare.url })).find((r) => r.id === old.captureId);
  const oldStarts = bareProxy.rows.filter((r) => r.op === 'start' && r.captureId === old.captureId);
  t.check(
    'its start is sent without a policy',
    oldStarts.length >= 1 && oldStarts.every((r) => r.status === 200 && Array.isArray(r.fields) && !r.fields.includes('policy') && r.fields.includes('bodies')),
    JSON.stringify(oldStarts.map((r) => ({ status: r.status, fields: r.fields }))),
  );
  t.check(
    'and it keeps the capture as before',
    oldMeta && !('policy' in oldMeta) && oldMeta.bodies === 'text' && old.har.log.entries.length === 5,
    JSON.stringify(oldMeta),
  );
  t.check(
    'netcapture says the policy was not recorded',
    oldLine === 'policy: not recorded (bodies text)' && oldRow?.preset === 'policy not recorded',
    `${oldLine}; ${JSON.stringify(oldRow)}`,
  );
  t.check(
    'the capture pinned one all the same, which says the server would not keep it',
    old.state.policy?.server?.policy === false && old.state.policy.preset === 'network',
    JSON.stringify(old.state.policy?.server),
  );
  await ext.setSettings({ serverBase: ref.url });
  await ext.closePopup();

  // --- Settings -------------------------------------------------------------------
  t.section('settings page');
  const options = await ext.openExtensionWindow('options.html', { width: 800, height: 900 });
  const readOptions = () =>
    options.evaluate(() => ({
      preset: document.querySelector('#preset').value,
      presets: [...document.querySelector('#preset').options].map((o) => o.value),
      bodies: document.querySelector('#bodies').value,
      cap: document.querySelector('#cap').value,
      summary: document.querySelector('#recordSummary').textContent,
    }));
  await options.waitForFunction(() => document.querySelector('#preset')?.options.length > 0, { polling: 50, timeout: 10_000 });
  const shownInSettings = await readOptions();
  t.check(
    'Settings show the same choice, with the same offers',
    shownInSettings.preset === 'network' && shownInSettings.cap === '2000000' && JSON.stringify(shownInSettings.presets) === JSON.stringify(OFFERED),
    JSON.stringify(shownInSettings),
  );
  await options.select('#cap', 'none');
  const unsaved = await readOptions();
  const beforeSave = (await ext.getSettings(['record'])).record;
  await options.click('#save');
  const saved = await h.waitFor(async () => {
    const { record, maxBodyBytes } = await ext.getSettings(['record', 'maxBodyBytes']);
    return record?.maxBodyBytes === null ? { record, maxBodyBytes } : null;
  }, { timeout: 5000, what: 'No limit saved from Settings' });
  t.check(
    'No limit is a choice of its own there, made Custom, and saved only by Save',
    unsaved.preset === 'custom' && unsaved.cap === 'none' && beforeSave?.preset === 'network' &&
      saved.record.preset === 'custom' && saved.maxBodyBytes === 2_000_000,
    JSON.stringify({ unsaved, beforeSave, saved }),
  );
  await options.reload();
  await options.waitForFunction(() => document.querySelector('#cap')?.value === 'none', { polling: 50, timeout: 10_000 }).catch(() => {});
  const reloaded = await readOptions();
  t.check('Settings show No limit when opened again', reloaded.cap === 'none' && reloaded.preset === 'custom', JSON.stringify(reloaded));
  await options.select('#preset', 'network');
  const reset = await readOptions();
  await options.click('#save');
  const resetSaved = await h.waitFor(async () => {
    const { record } = await ext.getSettings(['record']);
    return record?.preset === 'network' ? record : null;
  }, { timeout: 5000, what: 'Network only saved from Settings' });
  t.check(
    'picking Network only there resets the switches',
    reset.bodies === 'text' && reset.cap === '2000000' && resetSaved.maxBodyBytes === 2_000_000,
    JSON.stringify({ reset, resetSaved }),
  );

  // The popup changes the record while Settings is open, and Settings is then
  // saved for another setting: the popup's choice stands.
  const fromPopup = await ext.chooseRecording({ bodies: 'all', cap: 10_000_000 });
  await ext.closePopup();
  const followed = await options
    .waitForFunction(() => document.querySelector('#cap').value === '10000000' && document.querySelector('#bodies').value === 'all', { polling: 50, timeout: 5000 })
    .then(() => readOptions())
    .catch(() => readOptions());
  await options.$eval('#excludeUrls', (el) => (el.value = '/never-requested/'));
  await options.click('#save');
  const afterOtherSave = await h.waitFor(async () => {
    const stored = await ext.getSettings(['record', 'excludeUrls', 'bodies', 'maxBodyBytes']);
    return stored.excludeUrls?.[0] === '/never-requested/' ? stored : null;
  }, { timeout: 5000, what: 'the filter saved from Settings' });
  t.check(
    'a Record choice made in the popup while Settings is open is shown there, and Save for another setting keeps it',
    fromPopup?.preset === 'custom' && fromPopup.maxBodyBytes === 10_000_000 &&
      followed.preset === 'custom' && followed.cap === '10000000' &&
      JSON.stringify(afterOtherSave.record) === JSON.stringify(fromPopup) &&
      afterOtherSave.bodies === 'all' && afterOtherSave.maxBodyBytes === 2_000_000,
    JSON.stringify({ fromPopup, followed, afterOtherSave }),
  );

  // Never describe elements matching: Settings save no more selectors than
  // are applied, and say so, rather than cutting the list short.
  const selectors = Array.from({ length: 101 }, (_, i) => `.private-${i}`);
  await options.$eval('#pageIgnore', (el, text) => (el.value = text), selectors.join('\n'));
  await options.click('#save');
  const refusal = await options
    .waitForFunction(() => !document.querySelector('#pageIgnoreProblem').hidden, { polling: 50, timeout: 5000 })
    .then(() => options.$eval('#pageIgnoreProblem', (el) => el.textContent))
    .catch(() => null);
  const unchanged = await ext.getSettings(['pageIgnore', 'excludeUrls']);
  await options.$eval('#pageIgnore', (el, text) => (el.value = text), selectors.slice(0, 100).join('\n'));
  await options.click('#save');
  const hundred = await h
    .waitFor(async () => {
      const { pageIgnore } = await ext.getSettings(['pageIgnore']);
      return pageIgnore?.length === 100 ? pageIgnore : null;
    }, { timeout: 5000, what: '100 selectors saved from Settings' })
    .catch(() => null);
  const cleared = await options.$eval('#pageIgnoreProblem', (el) => el.hidden);
  t.check(
    'Settings refuse more than 100 selectors never described, saving nothing and saying so, and save 100',
    refusal?.startsWith('At most 100 selectors are applied, and 101 are listed.') &&
      (unchanged.pageIgnore ?? []).length === 0 &&
      unchanged.excludeUrls?.[0] === '/never-requested/' &&
      hundred?.length === 100 &&
      cleared === true,
    JSON.stringify({ refusal, unchanged, saved: hundred?.length, cleared }),
  );
  await options.close();

  t.check('the worker logged no failure', ext.warnings().length === 0, ext.warnings().join(' | ') || 'none');
});
