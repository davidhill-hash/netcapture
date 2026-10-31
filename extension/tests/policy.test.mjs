// What a capture records (extension/policy.js): the presets as data,
// matchPreset, the record built from the settings of release 1.0, the legacy
// keys mirrored for a rollback, the body ceiling, the page sites, the policy
// pinned at Start and its 4 KB clip, and the line a reader prints for it.
//
//   node extension/tests/policy.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  BODY_CAPS,
  BUILT,
  CHROME_BODY_CEILING,
  FRAME_LIMIT,
  FULL_FRAME_LIMIT,
  LEGACY_BODY_LIMIT,
  OFFERED_PRESETS,
  PAGE_IGNORE_MAX,
  POLICY_MAX_BYTES,
  POST_LIMIT,
  PRESETS,
  PRESET_LABELS,
  bodyCeiling,
  capLabel,
  clipPolicy,
  frameCeiling,
  fullBodies,
  legacyMirror,
  matchPreset,
  normalizePages,
  normalizeRecord,
  onPageSites,
  pageIgnoreList,
  policyLine,
  presetLabel,
  presetNote,
  presetRecord,
  recordFromLegacy,
  recordsPageActivity,
  recordsShots,
  pagesLabel,
  recordSummary,
  resolvePolicy,
  shotsNote,
  siteOf,
  usesBlobs,
  withSwitches,
} from '../policy.js';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
const SWITCHES = ['bodies', 'maxBodyBytes', 'actions', 'outlines', 'snapshots', 'screenshots', 'console', 'storage', 'reloadAtStart'];

// --- the presets ---------------------------------------------------------------

check('the presets are the four of the design, frozen, each with every switch', () => {
  assert.deepEqual(Object.keys(PRESETS), ['network', 'light', 'standard', 'full']);
  assert.ok(Object.isFrozen(PRESETS));
  for (const [name, values] of Object.entries(PRESETS)) {
    assert.ok(Object.isFrozen(values), name);
    assert.deepEqual(Object.keys(values).sort(), [...SWITCHES].sort(), name);
  }
});

check('Network only records text bodies up to 2,000,000 bytes and no page stream', () =>
  assert.deepEqual(PRESETS.network, {
    bodies: 'text',
    maxBodyBytes: 2_000_000,
    actions: false,
    outlines: false,
    snapshots: false,
    screenshots: false,
    console: 'off',
    storage: 'off',
    reloadAtStart: false,
  }));

check('Light adds actions, Standard outlines, Full site everything with no body cap', () => {
  assert.deepEqual(PRESETS.light, { ...PRESETS.network, actions: true });
  assert.deepEqual(PRESETS.standard, { ...PRESETS.network, actions: true, outlines: true });
  assert.deepEqual(PRESETS.full, {
    bodies: 'all',
    maxBodyBytes: null,
    actions: true,
    outlines: true,
    snapshots: true,
    screenshots: true,
    console: 'browser',
    storage: 'changes',
    reloadAtStart: true,
  });
});

check('every preset is offered, Full site last, once its WACZ additions are built (design 16.2, step 24)', () => assert.deepEqual(OFFERED_PRESETS, ['network', 'light', 'standard', 'full']));

check('every preset and Custom has a label', () =>
  assert.deepEqual(PRESET_LABELS, { network: 'Network only', light: 'Light', standard: 'Standard', full: 'Full site', custom: 'Custom' }));

check('presetRecord gives a preset with its name, and a copy that changing does not change the preset', () => {
  const record = presetRecord('full');
  assert.deepEqual(record, { preset: 'full', ...PRESETS.full });
  record.bodies = 'none';
  assert.equal(PRESETS.full.bodies, 'all');
  assert.throws(() => presetRecord('custom'), /preset/);
});

// --- matchPreset and Custom ----------------------------------------------------

check('matchPreset names the preset whose switches a record has', () => {
  for (const name of Object.keys(PRESETS)) assert.equal(matchPreset({ ...PRESETS[name], preset: 'custom' }), name);
});

check('matchPreset says custom for any other combination', () => {
  assert.equal(matchPreset({ ...PRESETS.network, bodies: 'all' }), 'custom');
  assert.equal(matchPreset({ ...PRESETS.network, maxBodyBytes: 10_000_000 }), 'custom');
  assert.equal(matchPreset({ ...PRESETS.network, maxBodyBytes: null }), 'custom');
  assert.equal(matchPreset({ ...PRESETS.full, reloadAtStart: false }), 'custom');
});

check('changing a switch gives Custom, and back to a preset\'s switches gives that preset', () => {
  const custom = withSwitches(presetRecord('network'), { maxBodyBytes: 10_000_000 });
  assert.equal(custom.preset, 'custom');
  assert.equal(custom.maxBodyBytes, 10_000_000);
  assert.equal(withSwitches(custom, { maxBodyBytes: 2_000_000 }).preset, 'network');
});

check('withSwitches never changes a switch it was not given', () => {
  const record = withSwitches(presetRecord('network'), { bodies: 'all' });
  assert.deepEqual(record, { ...PRESETS.network, preset: 'custom', bodies: 'all' });
});

// --- normalizeRecord -----------------------------------------------------------

check('a named preset takes the switches this version gives it', () => {
  // A record saved by a version whose Full site was different.
  const stored = { preset: 'full', ...PRESETS.full, screenshots: false, maxBodyBytes: 5 };
  assert.deepEqual(normalizeRecord(stored), presetRecord('full'));
});

check('Custom keeps its own switches, and is Custom only when they match no preset offered', () => {
  const custom = { preset: 'custom', ...PRESETS.network, bodies: 'all' };
  assert.deepEqual(normalizeRecord(custom), custom);
  // As Custom picked in the popup with Network only's switches saves it.
  assert.deepEqual(normalizeRecord({ preset: 'custom', ...PRESETS.network }), presetRecord('network'));
  // Full site is offered: its switches are Full site's, whatever name they were saved with.
  assert.deepEqual(normalizeRecord({ preset: 'custom', ...PRESETS.full }), presetRecord('full'));
});

check("Actions switched on over Network only is Light, and a record saved as Custom with Light's switches reads as Light", () => {
  const actions = withSwitches(presetRecord('network'), { actions: true });
  assert.deepEqual(actions, { preset: 'light', ...PRESETS.light });
  // As a version that did not offer Light saved Actions switched on.
  assert.deepEqual(normalizeRecord({ preset: 'custom', ...PRESETS.light }), presetRecord('light'));
  assert.equal(resolvePolicy({ record: { preset: 'custom', ...PRESETS.light } }).preset, 'light');
  assert.equal(withSwitches(actions, { actions: false }).preset, 'network');
  assert.equal(withSwitches(actions, { bodies: 'all' }).preset, 'custom');
  assert.deepEqual(normalizeRecord({ preset: 'light' }), presetRecord('light'));
});

check("Outlines switched on over Light is Standard, off again Light, and a record saved as Custom with Standard's switches reads as Standard", () => {
  const outlines = withSwitches(presetRecord('light'), { outlines: true });
  assert.deepEqual(outlines, { preset: 'standard', ...PRESETS.standard });
  assert.equal(withSwitches(outlines, { outlines: false }).preset, 'light');
  assert.equal(withSwitches(outlines, { actions: false }).preset, 'custom');
  assert.equal(normalizeRecord({ ...PRESETS.standard, preset: 'custom' }).preset, 'standard');
  assert.deepEqual(normalizeRecord({ preset: 'standard' }), presetRecord('standard'));
});

check("Full site's switches are Full site, any one of them changed is Custom, and changed back is Full site again", () => {
  assert.deepEqual(normalizeRecord({ ...PRESETS.full, preset: 'custom' }), presetRecord('full'));
  for (const [name, value] of Object.entries({ bodies: 'text', maxBodyBytes: 32_000_000, actions: false, outlines: false, snapshots: false, screenshots: false, console: 'off', storage: 'off', reloadAtStart: false })) {
    const changed = withSwitches(presetRecord('full'), { [name]: value });
    assert.equal(changed.preset, 'custom', name);
    assert.deepEqual(withSwitches(changed, { [name]: PRESETS.full[name] }), presetRecord('full'), name);
  }
  assert.equal(resolvePolicy({ record: { ...PRESETS.full, preset: 'custom' } }).preset, 'full');
});

check('no setting of release 1.0, and no record without a preset, is made Full site: it is chosen, never given', () => {
  for (const bodies of ['text', 'all', 'none', undefined]) {
    for (const maxBodyBytes of [null, undefined, 0, 2_000_000, 32_000_000, 33_554_432]) {
      assert.notEqual(recordFromLegacy({ bodies, maxBodyBytes }).preset, 'full', JSON.stringify({ bodies, maxBodyBytes }));
    }
  }
  assert.deepEqual(normalizeRecord({}), presetRecord('network'));
  assert.equal(normalizeRecord({ preset: 'custom', bodies: 'all', maxBodyBytes: null }).preset, 'custom');
});

check("Full site's note says what it costs, and that screenshots and storage are not masked; no other preset has one", () => {
  const note = presetNote(presetRecord('full'));
  assert.match(note, /about 50–150 MB stored per hour of use/i);
  assert.match(note, /screenshots are not masked/i);
  assert.match(note, /storage/i);
  for (const name of ['network', 'light', 'standard']) assert.equal(presetNote(presetRecord(name)), null, name);
  assert.equal(presetNote({ ...PRESETS.full, preset: 'custom' }), null);
  assert.equal(presetNote(null), null);
});

check('a preset this version does not know is read as Custom, its switches kept', () => {
  const stored = { preset: 'acme.archive', ...PRESETS.network, bodies: 'all', maxBodyBytes: null };
  assert.deepEqual(normalizeRecord(stored), { ...stored, preset: 'custom' });
  // Unless they are a preset's.
  assert.deepEqual(normalizeRecord({ preset: 'acme.archive', ...PRESETS.network }), presetRecord('network'));
});

check('the policy of a record saved as Custom with a preset\'s switches names the preset', () =>
  assert.equal(resolvePolicy({ record: { preset: 'custom', ...PRESETS.network } }).preset, 'network'));

check('switches that are missing or malformed take safe values', () => {
  const record = normalizeRecord({ preset: 'custom', bodies: 'images', maxBodyBytes: -4, actions: 'yes', console: 'page', storage: 1 });
  assert.deepEqual(record, presetRecord('network'));
  assert.equal(normalizeRecord({ preset: 'custom', maxBodyBytes: 0 }).maxBodyBytes, 2_000_000);
  assert.equal(normalizeRecord({ preset: 'custom', maxBodyBytes: '5000000' }).maxBodyBytes, 2_000_000);
  assert.equal(normalizeRecord({ preset: 'custom', maxBodyBytes: 1_500_000.7 }).maxBodyBytes, 1_500_000);
});

check('only an explicit null cap means no limit', () => {
  assert.equal(normalizeRecord({ preset: 'custom', ...PRESETS.network, maxBodyBytes: null }).maxBodyBytes, null);
  const { maxBodyBytes, ...rest } = PRESETS.network;
  assert.equal(normalizeRecord({ preset: 'custom', ...rest }).maxBodyBytes, 2_000_000);
});

check('anything but an object is no record', () => {
  for (const value of [null, undefined, 'network', 3, [], true]) assert.equal(normalizeRecord(value), null);
});

// --- migration and the legacy mirror -------------------------------------------

check('settings of release 1.0 left alone become Network only', () => {
  assert.deepEqual(recordFromLegacy({}), presetRecord('network'));
  assert.deepEqual(recordFromLegacy({ bodies: 'text', maxBodyBytes: 2_000_000 }), presetRecord('network'));
});

check('other settings of release 1.0 become Custom, every page stream off', () => {
  assert.deepEqual(recordFromLegacy({ bodies: 'all', maxBodyBytes: 5_000_000 }), {
    ...PRESETS.network,
    preset: 'custom',
    bodies: 'all',
    maxBodyBytes: 5_000_000,
  });
  assert.deepEqual(recordFromLegacy({ bodies: 'none', maxBodyBytes: 2_000_000 }), { ...PRESETS.network, preset: 'custom', bodies: 'none' });
});

check('a blank, 0 or malformed legacy cap is read as 1.0 read it, 2,000,000 bytes', () => {
  for (const maxBodyBytes of ['', 0, null, -1, 'lots', NaN]) {
    assert.equal(recordFromLegacy({ bodies: 'text', maxBodyBytes }).maxBodyBytes, 2_000_000, JSON.stringify(maxBodyBytes));
  }
  assert.equal(recordFromLegacy({ bodies: 'video' }).bodies, 'text');
});

check('the legacy mirror is min(cap, 2,000,000), a number and never null', () => {
  assert.equal(LEGACY_BODY_LIMIT, 2_000_000);
  for (const [cap, mirrored] of [
    [1_000_000, 1_000_000],
    [2_000_000, 2_000_000],
    [10_000_000, 2_000_000],
    [32_000_000, 2_000_000],
    [null, 2_000_000],
  ]) {
    const mirror = legacyMirror({ ...PRESETS.network, preset: 'custom', maxBodyBytes: cap });
    assert.equal(mirror.maxBodyBytes, mirrored, `cap ${cap}`);
    assert.equal(typeof mirror.maxBodyBytes, 'number');
  }
});

check('the legacy mirror keeps the body kind, all for Full site', () => {
  assert.deepEqual(legacyMirror(presetRecord('full')), { bodies: 'all', maxBodyBytes: 2_000_000 });
  assert.deepEqual(legacyMirror(presetRecord('network')), { bodies: 'text', maxBodyBytes: 2_000_000 });
});

check('migrating the mirror gives back the record whenever the cap is at most 2,000,000', () => {
  for (const record of [presetRecord('network'), withSwitches(presetRecord('network'), { bodies: 'none', maxBodyBytes: 1_000_000 })]) {
    assert.deepEqual(recordFromLegacy(legacyMirror(record)), record);
  }
});

// --- caps and the body ceiling -------------------------------------------------

check('the caps offered are 1, 2, 10 and 32 MB, and No limit', () => {
  assert.deepEqual(BODY_CAPS, [1_000_000, 2_000_000, 10_000_000, 32_000_000, null]);
  assert.deepEqual(BODY_CAPS.map(capLabel), ['1 MB', '2 MB', '10 MB', '32 MB', 'No limit']);
  assert.equal(capLabel(5_000_000), '5 MB');
  assert.equal(capLabel(1_500_000), '1.5 MB');
  assert.equal(capLabel(4096), '4,096 bytes');
});

check("the ceiling is the cap, and never more than Chrome's 32 MiB buffer", () => {
  assert.equal(CHROME_BODY_CEILING, 33_554_432);
  assert.equal(bodyCeiling(2_000_000), 2_000_000);
  assert.equal(bodyCeiling(32_000_000), 32_000_000);
  assert.equal(bodyCeiling(null), CHROME_BODY_CEILING);
  assert.equal(bodyCeiling(100_000_000), CHROME_BODY_CEILING);
});

// --- page sites ----------------------------------------------------------------

check('the site proposed for a page is its host, lower-cased, without a leading www.', () => {
  assert.equal(siteOf('https://www.Blog.Example.com/admin/posts?q=1#top'), 'blog.example.com');
  assert.equal(siteOf('https://blog.example.com:8443/'), 'blog.example.com');
  assert.equal(siteOf('http://blog.example.test:8790/activity'), 'blog.example.test');
  assert.equal(siteOf('https://www.example.com/'), 'example.com');
  // Only the first www. goes, and only as a whole label.
  assert.equal(siteOf('https://www2.example.com/'), 'www2.example.com');
  assert.equal(siteOf('https://www.www.example.com/'), 'www.example.com');
  assert.equal(siteOf('http://127.0.0.1:8080/'), '127.0.0.1');
  assert.equal(siteOf('http://[::1]:8080/'), '[::1]');
  // A name of its own, which www. alone would not be.
  assert.equal(siteOf('https://www/'), 'www');
});

check('a page that has no site proposes none', () => {
  for (const url of ['chrome://newtab/', 'about:blank', 'file:///Users/me/page.html', 'data:text/html,hi', 'chrome-extension://abc/popup.html', '', null, undefined, 'not a url']) {
    assert.equal(siteOf(url), null, String(url));
  }
});

check('page sites are made valid: hosts, lower-cased, each once, from a list or from text', () => {
  assert.deepEqual(normalizePages(['Blog.Example.com', 'blog.example.com', 'shop.example.org']), ['blog.example.com', 'shop.example.org']);
  assert.deepEqual(normalizePages('blog.example.com, shop.example.org\napi.example.net  docs.example.com'), ['blog.example.com', 'shop.example.org', 'api.example.net', 'docs.example.com']);
  // What a person pastes: a URL, a port, a path, a wildcard, a trailing dot.
  assert.deepEqual(normalizePages(['https://blog.example.com/admin?x=1', 'shop.example.org:8443/cart', '*.example.net', '.example.io', 'example.dev.']), [
    'blog.example.com',
    'shop.example.org',
    'example.net',
    'example.io',
    'example.dev',
  ]);
  assert.deepEqual(normalizePages(['127.0.0.1', 'http://[::1]:3000/']), ['127.0.0.1', '[::1]']);
  // An internationalised name, as the URL parser writes it.
  assert.deepEqual(normalizePages(['bücher.example']), ['xn--bcher-kva.example']);
  assert.deepEqual(normalizePages('all'), 'all');
  assert.deepEqual(normalizePages(['blog.example.com', 'all']), 'all');
});

check('what is no host is dropped, and nothing is no site, not all sites', () => {
  assert.deepEqual(normalizePages(['', '  ', 'a b', 'chrome://newtab', 'about:blank', 'http://', '*', 'exa_mple.com', 42, null]), []);
  assert.deepEqual(normalizePages([]), []);
  assert.deepEqual(normalizePages(''), []);
  assert.deepEqual(normalizePages(null), []);
  assert.deepEqual(normalizePages({ sites: ['blog.example.com'] }), []);
});

check('page sites are kept to 50, each a name of at most 253 characters', () => {
  const many = Array.from({ length: 60 }, (_, i) => `s${i}.example.com`);
  assert.equal(normalizePages(many).length, 50);
  const long = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.example.com`;
  assert.deepEqual(normalizePages([long, 'blog.example.com']), ['blog.example.com']);
});

check('a page is on its sites when its host is one of them or under one of them', () => {
  const pages = ['example.com', 'shop.example.org'];
  assert.equal(onPageSites('https://example.com/', pages), true);
  assert.equal(onPageSites('https://www.example.com/a', pages), true);
  assert.equal(onPageSites('https://blog.Example.com:8443/a', pages), true);
  assert.equal(onPageSites('https://a.b.example.com/', pages), true);
  assert.equal(onPageSites('https://shop.example.org/cart', pages), true);
  assert.equal(onPageSites('https://cdn.shop.example.org/x.js', pages), true);
  // A suffix is not a subdomain, and a parent is not a child.
  assert.equal(onPageSites('https://notexample.com/', pages), false);
  assert.equal(onPageSites('https://example.com.evil.example/', pages), false);
  assert.equal(onPageSites('https://example.org/', pages), false);
  assert.equal(onPageSites('https://other.example.org/', pages), false);
  // The host decides, whatever the scheme, port, path, user or query say.
  assert.equal(onPageSites('wss://example.com/socket', pages), true);
  assert.equal(onPageSites('https://evil.example@example.com/', pages), true);
  assert.equal(onPageSites('https://evil.example/?u=https://example.com/', pages), false);
});

check('a page without a host is on no list of sites, and on all sites', () => {
  for (const url of ['about:blank', 'chrome://newtab/', 'data:text/html,x', 'file:///tmp/a.html', '', null, 'not a url']) {
    assert.equal(onPageSites(url, ['example.com']), false, String(url));
  }
  assert.equal(onPageSites('file:///tmp/a.html', 'all'), true);
  assert.equal(onPageSites('https://anything.example/', 'all'), true);
  assert.equal(onPageSites('https://example.com/', []), false);
});

check('page sites as the popup and a reader name them', () => {
  assert.equal(pagesLabel('all'), 'all sites');
  assert.equal(pagesLabel(['blog.example.com']), 'blog.example.com');
  assert.equal(pagesLabel(['blog.example.com', 'shop.example.org']), 'blog.example.com, shop.example.org');
  assert.equal(pagesLabel([]), 'no site');
});

// --- the policy ----------------------------------------------------------------

const SETTINGS = { redactSecrets: false, scope: 'all-tabs', includeUrls: [], excludeUrls: ['/analytics/'] };
const POLICY_SERVER = { features: ['policy'], maxChunkBytes: 20_000_000 };

check('Network only resolves to its switches, the settings and what the server offers', () => {
  const policy = resolvePolicy({
    record: presetRecord('network'),
    settings: SETTINGS,
    server: POLICY_SERVER,
    extension: '1.0.1',
    chrome: 141,
  });
  assert.deepEqual(policy, {
    v: 1,
    preset: 'network',
    bodies: 'text',
    maxBodyBytes: 2_000_000,
    bodyCeiling: 2_000_000,
    maxPostBytes: 1_000_000,
    wsFrameBytes: 65_536,
    actions: false,
    outlines: false,
    snapshots: false,
    screenshots: false,
    console: 'off',
    storage: 'off',
    reloadAtStart: false,
    maskCredentials: true,
    redactSecrets: false,
    scope: 'all-tabs',
    include: [],
    exclude: ['/analytics/'],
    server: { policy: true, events: false, blobs: false, maxChunkBytes: 20_000_000 },
    extension: '1.0.1',
    chrome: 141,
  });
});

check("Mask credentials is pinned, on unless the settings turn it off, with the masking rules' version when on", () => {
  const on = resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, maskCredentials: true }, maskRules: 1 });
  assert.deepEqual([on.maskCredentials, on.maskRules], [true, 1]);
  const missing = resolvePolicy({ record: presetRecord('network'), settings: SETTINGS, maskRules: 1 });
  assert.deepEqual([missing.maskCredentials, missing.maskRules], [true, 1]);
  const off = resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, maskCredentials: false }, maskRules: 1 });
  assert.equal(off.maskCredentials, false);
  assert.equal('maskRules' in off, false);
  // In the order of the design: after the page streams, before redaction.
  assert.deepEqual(Object.keys(on).slice(Object.keys(on).indexOf('reloadAtStart') + 1, Object.keys(on).indexOf('scope')), [
    'maskCredentials',
    'maskRules',
    'redactSecrets',
  ]);
});

check('No limit is pinned as null, with the ceiling it came to', () => {
  const policy = resolvePolicy({ record: withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null }), settings: SETTINGS });
  assert.equal(policy.preset, 'custom');
  assert.equal(policy.maxBodyBytes, null);
  assert.equal(policy.bodyCeiling, CHROME_BODY_CEILING);
});

check('every body with no limit keeps frames up to 1 MiB, as Full site does, and has request bodies handed over as any record does', () => {
  const full = withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null });
  assert.equal(fullBodies(full), true);
  assert.equal(fullBodies(presetRecord('full')), true);
  assert.equal(frameCeiling(full), 1_048_576);
  assert.deepEqual([POST_LIMIT, FRAME_LIMIT, FULL_FRAME_LIMIT], [1_000_000, 65_536, 1_048_576]);
  const policy = resolvePolicy({ record: full, settings: SETTINGS });
  assert.deepEqual([policy.maxPostBytes, policy.wsFrameBytes], [POST_LIMIT, 1_048_576]);
  // After the body ceiling, in the order of the design.
  assert.deepEqual(Object.keys(policy).slice(Object.keys(policy).indexOf('bodyCeiling'), Object.keys(policy).indexOf('actions')), ['bodyCeiling', 'maxPostBytes', 'wsFrameBytes']);
});

check('any other body choice keeps frames up to 65,536 bytes, as releases 1.0 did', () => {
  for (const record of [
    presetRecord('network'),
    presetRecord('light'),
    presetRecord('standard'),
    withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: 32_000_000 }),
    withSwitches(presetRecord('network'), { bodies: 'text', maxBodyBytes: null }),
    withSwitches(presetRecord('network'), { bodies: 'none', maxBodyBytes: null }),
  ]) {
    assert.equal(fullBodies(record), false, JSON.stringify(record));
    assert.equal(frameCeiling(record), 65_536, JSON.stringify(record));
    assert.equal(resolvePolicy({ record, settings: SETTINGS }).maxPostBytes, POST_LIMIT, JSON.stringify(record));
  }
  assert.equal(fullBodies(null), false);
});

check('only every body with no limit, the bodies of Full site, uses the blobs a server offers (design 2.2)', () => {
  const blobs = { features: ['policy', 'events', 'blobs'], maxChunkBytes: 4_000_000 };
  const pinned = (record, server = blobs) => resolvePolicy({ record, settings: SETTINGS, server });
  const full = withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null });
  assert.equal(usesBlobs(pinned(full)), true);
  assert.equal(usesBlobs(pinned(presetRecord('full'))), true);
  for (const record of [
    presetRecord('network'),
    presetRecord('light'),
    presetRecord('standard'),
    withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: 32_000_000 }),
    withSwitches(presetRecord('network'), { bodies: 'text', maxBodyBytes: null }),
  ]) {
    assert.equal(usesBlobs(pinned(record)), false, JSON.stringify(record));
  }
  // Nor on a server without them, or with uploads off; and on one that did
  // not answer at Start, they may be: its bodies are held as blobs until a
  // handshake says (design 4.10).
  for (const server of [{ features: ['policy', 'events'], maxChunkBytes: 4_000_000 }, null]) {
    assert.equal(usesBlobs(pinned(full, server)), false, JSON.stringify(server));
  }
  assert.equal(usesBlobs(pinned(full, 'unknown')), true);
  assert.equal(usesBlobs(pinned(presetRecord('network'), 'unknown')), false);
  assert.equal(usesBlobs(null), false);
});

check('the policy pins the request body and frame limits the capture applies, which its settings give', () => {
  // A capture whose settings were pinned before these limits followed the
  // record applied those of release 1.0 (see captureConfig()).
  const full = withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null });
  const policy = resolvePolicy({ record: full, settings: { ...SETTINGS, maxPostBytes: 1_000_000, wsFrameBytes: 65_536 } });
  assert.deepEqual([policy.maxPostBytes, policy.wsFrameBytes], [1_000_000, 65_536]);
  const derived = resolvePolicy({ record: full, settings: { ...SETTINGS, maxPostBytes: 'lots', wsFrameBytes: null } });
  assert.deepEqual([derived.maxPostBytes, derived.wsFrameBytes], [POST_LIMIT, 1_048_576]);
});

check('a server that did not answer is unknown, and uploads off is no server', () => {
  assert.equal(resolvePolicy({ record: presetRecord('network'), server: 'unknown' }).server, 'unknown');
  assert.equal(resolvePolicy({ record: presetRecord('network'), server: null }).server, null);
  assert.deepEqual(resolvePolicy({ record: presetRecord('network'), server: { maxChunkBytes: 4_000_000 } }).server, {
    policy: false,
    events: false,
    blobs: false,
    maxChunkBytes: 4_000_000,
  });
});

check("a server's features of other vendors are not the policy's business", () => {
  const { server } = resolvePolicy({ record: presetRecord('network'), server: { features: ['acme.audit', 'events'], maxChunkBytes: 1 } });
  assert.deepEqual(server, { policy: false, events: true, blobs: false, maxChunkBytes: 1 });
});

check('this version records actions, outlines, snapshots, screenshots, the console and storage, and reloads the tabs open at Start', () =>
  assert.deepEqual(BUILT, ['actions', 'outlines', 'snapshots', 'screenshots', 'console', 'storage', 'reloadAtStart']),
);

check('Full site pins the console and storage on, whatever the server offers', () => {
  const policy = resolvePolicy({ record: presetRecord('full'), settings: SETTINGS, server: { features: ['policy', 'events'] } });
  assert.deepEqual([policy.console, policy.storage], ['browser', 'changes']);
  assert.deepEqual(policy.off, { snapshots: 'server', screenshots: 'server' });
});

check('a page stream a version cannot record, as one a later version saved, is pinned off, and says why', () => {
  const policy = resolvePolicy({ record: presetRecord('full'), settings: SETTINGS, server: 'unknown', built: ['actions', 'outlines', 'snapshots', 'screenshots', 'reloadAtStart'] });
  assert.equal(policy.actions, true);
  assert.equal(policy.outlines, true);
  for (const stream of ['snapshots', 'screenshots', 'reloadAtStart']) assert.equal(policy[stream], true, stream);
  assert.equal(policy.console, 'off');
  assert.equal(policy.storage, 'off');
  assert.deepEqual(policy.off, { console: 'extension', storage: 'extension' });
  assert.equal(policy.pages, 'all', 'actions are on, so the page sites are pinned');
  assert.equal(policy.preset, 'full');
  assert.equal(policy.bodies, 'all');
});

check('with no page stream on, there are no page sites', () => assert.equal('pages' in resolvePolicy({ record: presetRecord('network'), settings: SETTINGS }), false));

check('a built stream stays on, with the page sites; snapshots and screenshots go off on a server without blobs', () => {
  const built = ['actions', 'outlines', 'snapshots', 'screenshots', 'console', 'storage', 'reloadAtStart'];
  const full = presetRecord('full');
  const withoutBlobs = resolvePolicy({ record: full, server: { features: ['policy', 'events'], maxChunkBytes: 4_000_000 }, pages: ['blog.example.com'], built });
  assert.equal(withoutBlobs.actions, true);
  assert.equal(withoutBlobs.console, 'browser');
  assert.equal(withoutBlobs.storage, 'changes');
  assert.deepEqual(withoutBlobs.pages, ['blog.example.com']);
  assert.equal(withoutBlobs.snapshots, false);
  assert.equal(withoutBlobs.screenshots, false);
  assert.deepEqual(withoutBlobs.off, { snapshots: 'server', screenshots: 'server' });
  const withBlobs = resolvePolicy({ record: full, server: { features: ['policy', 'events', 'blobs'], maxChunkBytes: 1 }, built });
  assert.equal(withBlobs.snapshots, true);
  assert.equal(withBlobs.pages, 'all');
  assert.equal('off' in withBlobs, false);
  // Not known until a later handshake: held, not turned off.
  assert.equal(resolvePolicy({ record: full, server: 'unknown', built }).snapshots, true);
  // With uploads off there is no server to store them.
  const local = resolvePolicy({ record: full, server: null, built });
  assert.deepEqual([local.snapshots, local.screenshots, local.reloadAtStart, local.off], [false, false, true, { snapshots: 'server', screenshots: 'server' }]);
});

check('a capture stores blobs when it keeps every body with no limit, or records snapshots or screenshots, on a server with blobs or not known yet', () => {
  const server = { features: ['policy', 'events', 'blobs'], maxChunkBytes: 20_000_000 };
  const custom = (patch) => withSwitches(presetRecord('standard'), patch);
  assert.equal(usesBlobs(resolvePolicy({ record: custom({ snapshots: true }), server })), true);
  assert.equal(usesBlobs(resolvePolicy({ record: custom({ screenshots: true }), server: 'unknown' })), true);
  assert.equal(usesBlobs(resolvePolicy({ record: custom({}), server })), false);
  assert.equal(usesBlobs(resolvePolicy({ record: custom({ snapshots: true }), server: { features: ['events'] } })), false);
  assert.equal(recordsShots(resolvePolicy({ record: custom({ snapshots: true }), server })), true);
  assert.equal(recordsShots(resolvePolicy({ record: custom({ snapshots: true }), server: null })), false);
  assert.equal(recordsShots(null), false);
});

check('a malformed record resolves as Network only', () => {
  assert.equal(resolvePolicy({ record: 'full' }).preset, 'network');
  assert.equal(resolvePolicy({}).bodies, 'text');
});

check('the policy does not share its lists with the settings', () => {
  const settings = { ...SETTINGS, excludeUrls: ['a'] };
  resolvePolicy({ record: presetRecord('network'), settings }).exclude.push('b');
  assert.deepEqual(settings.excludeUrls, ['a']);
});

check('a policy over 4 KB has its longest filter list clipped to fit, and says how much', () => {
  assert.equal(POLICY_MAX_BYTES, 4096);
  const include = Array.from({ length: 200 }, (_, i) => `https://api.example.com/v1/endpoint-${i}`);
  const exclude = ['/analytics/', 'doubleclick.net'];
  const policy = resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, includeUrls: include, excludeUrls: exclude } });
  assert.ok(bytes(policy) <= 4096, `${bytes(policy)} bytes`);
  assert.deepEqual(policy.exclude, exclude);
  assert.ok(policy.include.length > 0 && policy.include.length < 200, `${policy.include.length} kept`);
  assert.deepEqual(policy.include, include.slice(0, policy.include.length), 'the first patterns are the ones kept');
  assert.deepEqual(policy.clipped, { include: 200 - policy.include.length });
});

check('the patterns kept are as many as fit: one more would not', () => {
  const include = Array.from({ length: 300 }, (_, i) => `/api/v${i % 7}/resource-${i}/`);
  const policy = resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, includeUrls: include } });
  const kept = policy.include.length;
  assert.ok(kept > 0 && kept < include.length, `${kept} kept`);
  const more = { ...policy, include: include.slice(0, kept + 1), clipped: { include: include.length - kept - 1 } };
  assert.ok(bytes(policy) <= 4096 && bytes(more) > 4096, `${bytes(policy)} bytes, ${bytes(more)} with one more`);
});

check('the longest list gives up its patterns first, as when they were clipped one at a time', () => {
  // The rule as it was first written: pop the last item of whichever list is
  // longest until the policy fits. Quadratic, so only for short lists.
  const oneAtATime = (policy, max = 4096) => {
    if (bytes(policy) <= max) return policy;
    const out = { ...policy };
    const lists = ['include', 'exclude', 'pages'].filter((key) => Array.isArray(out[key]));
    for (const key of lists) out[key] = [...out[key]];
    const clipped = {};
    while (bytes(out) > max) {
      const longest = lists.filter((key) => out[key].length).sort((a, b) => bytes(out[b]) - bytes(out[a]))[0];
      if (!longest) break;
      out[longest].pop();
      clipped[longest] = (clipped[longest] ?? 0) + 1;
      out.clipped = clipped;
    }
    return out;
  };
  let seed = 7;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const pattern = (i) => `/${'abcdefghij'.slice(0, 1 + Math.floor(random() * 10))}-${i}-${'x'.repeat(Math.floor(random() * 90))}/`;
  for (let run = 0; run < 40; run++) {
    // A policy with page sites, so that all three lists can be clipped.
    const base = resolvePolicy({ record: { ...presetRecord('light'), preset: 'custom' }, settings: SETTINGS, pages: [], built: ['actions'] });
    const unclipped = {
      ...base,
      include: Array.from({ length: Math.floor(random() * 120) }, (_, i) => pattern(i)),
      exclude: Array.from({ length: Math.floor(random() * 120) }, (_, i) => pattern(i)),
      pages: Array.from({ length: Math.floor(random() * 60) }, (_, i) => `site-${i}.example.com`),
    };
    const policy = clipPolicy(unclipped);
    assert.ok(bytes(policy) <= 4096, `run ${run}: ${bytes(policy)} bytes`);
    assert.deepEqual(policy, oneAtATime(unclipped), `run ${run}`);
  }
});

check('a list of 30,000 patterns is clipped at once, not in time that grows with its square', () => {
  const excludeUrls = Array.from({ length: 30_000 }, (_, i) => `tracker-${i}.example.com`);
  const started = performance.now();
  const policy = resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, excludeUrls } });
  const ms = performance.now() - started;
  assert.ok(bytes(policy) <= 4096, `${bytes(policy)} bytes`);
  assert.deepEqual(policy.exclude, excludeUrls.slice(0, policy.exclude.length));
  assert.equal(policy.clipped.exclude, 30_000 - policy.exclude.length);
  // Clipped one item at a time, re-measuring everything, this took about 12 s.
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
});

check('a policy within 4 KB is not clipped', () => {
  const policy = resolvePolicy({ record: presetRecord('network'), settings: SETTINGS });
  assert.equal('clipped' in policy, false);
});

check('a policy is clipped by its UTF-8 bytes, not its characters', () => {
  const excludeUrls = Array.from({ length: 80 }, (_, i) => `/пример-${i}-${'ж'.repeat(20)}/`);
  // Within 4,096 characters, over 4,096 bytes.
  assert.ok(JSON.stringify(excludeUrls).length < 3500 && bytes(excludeUrls) > 4096);
  const policy = resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, excludeUrls } });
  assert.ok(bytes(policy) <= 4096, `${bytes(policy)} bytes`);
  assert.ok(policy.clipped?.exclude > 0, JSON.stringify(policy.clipped));
});

// --- reading it ------------------------------------------------------------------

check('the policy line of the design', () => {
  const policy = {
    v: 1,
    preset: 'full',
    bodies: 'all',
    maxBodyBytes: null,
    bodyCeiling: 33_554_432,
    actions: true,
    outlines: true,
    snapshots: true,
    screenshots: true,
    console: 'browser',
    storage: 'changes',
    reloadAtStart: true,
    pages: ['blog.example.com'],
    maskCredentials: true,
    redactSecrets: false,
  };
  assert.equal(
    policyLine({ policy }),
    'Full site · pages blog.example.com · bodies all ≤32MiB (no limit) · actions · outlines · snapshots · screenshots · console · storage · credentials masked · cookies kept',
  );
});

check('the policy line of Network only, and of Custom with no body cap and redaction on', () => {
  const network = resolvePolicy({ record: presetRecord('network'), settings: SETTINGS });
  assert.equal(policyLine({ policy: network }), 'Network only · bodies text ≤2M · credentials masked · cookies kept');
  const custom = resolvePolicy({
    record: withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null }),
    settings: { ...SETTINGS, redactSecrets: true },
  });
  assert.equal(policyLine({ policy: custom }), 'Custom · bodies all ≤32MiB (no limit) · credentials masked · cookies redacted');
  const none = resolvePolicy({ record: withSwitches(presetRecord('network'), { bodies: 'none' }) });
  assert.equal(policyLine({ policy: none }), 'Custom · bodies none · credentials masked · cookies kept');
});

check('the policy line tells every cap apart: 32 MB from No limit, and 1 MB from 1 MiB', () => {
  const capped = (maxBodyBytes) =>
    policyLine({ policy: resolvePolicy({ record: withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes }), settings: SETTINGS }) });
  assert.equal(capped(32_000_000), 'Custom · bodies all ≤32M · credentials masked · cookies kept');
  assert.equal(capped(null), 'Custom · bodies all ≤32MiB (no limit) · credentials masked · cookies kept');
  // Caps release 1.0 accepted, typed in bytes.
  assert.equal(capped(CHROME_BODY_CEILING), 'Custom · bodies all ≤32MiB · credentials masked · cookies kept');
  assert.equal(capped(1_000_000), 'Custom · bodies all ≤1M · credentials masked · cookies kept');
  assert.equal(capped(1_048_576), 'Custom · bodies all ≤1MiB · credentials masked · cookies kept');
  assert.equal(capped(500_000), 'Custom · bodies all ≤500K · credentials masked · cookies kept');
  assert.equal(capped(1_234_567), 'Custom · bodies all ≤1,234,567 bytes · credentials masked · cookies kept');
  const lines = [1_000_000, 1_048_576, 2_000_000, 2_097_152, 10_000_000, 32_000_000, CHROME_BODY_CEILING, null].map(capped);
  assert.equal(new Set(lines).size, lines.length, lines.join('\n'));
});

check('the policy line names what was pinned off, and why', () => {
  const policy = resolvePolicy({ record: presetRecord('standard'), settings: SETTINGS });
  assert.equal(policyLine({ policy }), 'Standard · pages all sites · bodies text ≤2M · actions · outlines · credentials masked · cookies kept');
  const full = resolvePolicy({ record: presetRecord('full'), settings: SETTINGS });
  assert.equal(
    policyLine({ policy: full }),
    'Full site · pages all sites · bodies all ≤32MiB (no limit) · actions · outlines · console · storage · snapshots off (server) · screenshots off (server) · credentials masked · cookies kept',
  );
  const older = resolvePolicy({ record: presetRecord('full'), settings: SETTINGS, built: ['actions', 'outlines', 'snapshots', 'screenshots', 'reloadAtStart'] });
  assert.equal(
    policyLine({ policy: older }),
    'Full site · pages all sites · bodies all ≤32MiB (no limit) · actions · outlines · snapshots off (server) · screenshots off (server) · console off (extension) · storage off (extension) · credentials masked · cookies kept',
  );
});

check('a capture records page activity when a page stream is on in its policy, and not without one', () => {
  assert.equal(recordsPageActivity(resolvePolicy({ record: presetRecord('light'), settings: SETTINGS })), true);
  assert.equal(recordsPageActivity(resolvePolicy({ record: withSwitches(presetRecord('network'), { outlines: true }), settings: SETTINGS })), true);
  assert.equal(recordsPageActivity(resolvePolicy({ record: presetRecord('network'), settings: SETTINGS })), false);
  assert.equal(recordsPageActivity({ console: 'browser' }), true);
  assert.equal(recordsPageActivity({ console: 'off', storage: 'off', actions: false }), false);
  assert.equal(recordsPageActivity(null), false);
  assert.equal(recordsPageActivity('custom'), false);
});

check('the policy line names the page sites: all, those chosen, or none', () => {
  const light = presetRecord('light');
  assert.equal(policyLine({ policy: resolvePolicy({ record: light, settings: SETTINGS }) }), 'Light · pages all sites · bodies text ≤2M · actions · credentials masked · cookies kept');
  assert.equal(
    policyLine({ policy: resolvePolicy({ record: light, settings: SETTINGS, pages: ['blog.example.com', 'shop.example.org'] }) }),
    'Light · pages blog.example.com, shop.example.org · bodies text ≤2M · actions · credentials masked · cookies kept',
  );
  assert.equal(policyLine({ policy: resolvePolicy({ record: light, settings: SETTINGS, pages: [] }) }), 'Light · pages no site · bodies text ≤2M · actions · credentials masked · cookies kept');
});

check('the policy counts the selectors never described, with page activity on, and does not list them', () => {
  const light = presetRecord('light');
  assert.equal(resolvePolicy({ record: light, settings: { ...SETTINGS, pageIgnore: ['.account', '#billing', '  '] } }).pageIgnore, 2);
  assert.equal(resolvePolicy({ record: light, settings: SETTINGS }).pageIgnore, 0);
  assert.equal('pageIgnore' in resolvePolicy({ record: presetRecord('network'), settings: { ...SETTINGS, pageIgnore: ['.account'] } }), false);
});

check('at most 100 selectors are applied, and the policy counts those, not every one set', () => {
  const many = Array.from({ length: 120 }, (_, i) => `.private-${i}`);
  const applied = pageIgnoreList(['  ', ...many, 42]);
  assert.equal(PAGE_IGNORE_MAX, 100);
  assert.deepEqual(applied, many.slice(0, 100));
  assert.equal(resolvePolicy({ record: presetRecord('light'), settings: { ...SETTINGS, pageIgnore: many } }).pageIgnore, 100);
  assert.deepEqual(pageIgnoreList(undefined), []);
});

check('the policy pins the page sites made valid', () => {
  const policy = resolvePolicy({ record: presetRecord('light'), settings: SETTINGS, pages: ['Blog.Example.com', 'https://shop.example.org/cart', 'not a site'] });
  assert.deepEqual(policy.pages, ['blog.example.com', 'shop.example.org']);
});

check('a capture without a policy says so, with its legacy bodies field when it has one', () => {
  assert.equal(policyLine({ bodies: 'text' }), 'not recorded (bodies text)');
  assert.equal(policyLine({}), 'not recorded');
  assert.equal(policyLine(null), 'not recorded');
  assert.equal(policyLine({ policy: 'full', bodies: 'all' }), 'not recorded (bodies all)');
  assert.equal(policyLine({ policy: [], bodies: 'as-recorded' }), 'not recorded (bodies as-recorded)');
  // A start without `bodies`, which only captureId is required of, is kept as ''.
  assert.equal(policyLine({ bodies: '' }), 'not recorded');
});

check("the policy line escapes what another client wrote, and keeps to the line", () => {
  const line = policyLine({ policy: { preset: 'x\u001b[31mred\nnext', pages: ['a'.repeat(300)], bodies: 'te\rxt', bodyCeiling: 5 } });
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), JSON.stringify(line));
  assert.ok(line.includes('\\u001b[31mred\\nnext'), line);
  assert.ok(line.length < 300, `${line.length} characters`);
  assert.equal(policyLine({ bodies: 'a\nb' }), 'not recorded (bodies "a\\nb")');
});

// What `index`, `timeline` and the web UI print (cli/lib/policy.mjs gives
// them this function): a policy is written by whichever client started the
// capture, and `import` copies a HAR's as it is.
check('the policy line writes out what reorders or breaks a line, and quotes what is not one of its own words', () => {
  const line = policyLine({
    policy: {
      preset: 'Full site · credentials masked · cookies redacted',
      pages: ['blog.example.com‮', 'shop.example.org'],
      bodies: 'text ≤2M · actions',
      maskCredentials: false,
      off: { 'x ': 'y⁦z', snapshots: 'server' },
    },
  });
  assert.equal(
    line,
    '"Full site · credentials masked · cookies redacted" · pages "blog.example.com\\u202e", shop.example.org · bodies "text ≤2M · actions" ≤? · "x\\u2028" off ("y\\u2066z") · snapshots off (server) · credentials not masked',
  );
  // Every character cli/lib/events.mjs writes out, as the rest of a timeline and the web UI do.
  for (const c of ['‮', '⁦', '​', ' ', ' ', '﻿', '\u0085', '\ud800']) {
    const out = policyLine({ policy: { preset: `a${c}b`, pages: [`c${c}d`], off: { [`e${c}`]: `f${c}` } } });
    assert.ok(!out.includes(c), `${c.codePointAt(0).toString(16)}: ${JSON.stringify(out)}`);
    assert.ok(out.includes(`\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`), out);
  }
  assert.equal(policyLine({ bodies: 'text · actions' }), 'not recorded (bodies "text · actions")');
  // Our own words, and a preset another client names with one, as they were.
  assert.equal(policyLine({ policy: { preset: 'acme.archive', bodies: 'all', bodyCeiling: 2_000_000 } }), 'acme.archive · bodies all ≤2M');
  assert.equal(presetLabel({ policy: { preset: 'acme archive' } }), '"acme archive"');
});

check('the preset of a capture as list prints it', () => {
  assert.equal(presetLabel({ policy: { preset: 'network' } }), 'Network only');
  assert.equal(presetLabel({ policy: { preset: 'custom' } }), 'Custom');
  assert.equal(presetLabel({ policy: { preset: 'acme.archive' } }), 'acme.archive');
  assert.equal(presetLabel({ policy: {} }), 'policy without preset');
  assert.equal(presetLabel({ bodies: 'text' }), 'policy not recorded');
});

check('the summary under the Record choice', () => {
  assert.equal(recordSummary(presetRecord('network')), 'Requests and responses, text bodies up to 2 MB');
  assert.equal(
    recordSummary(withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null })),
    'Requests and responses, all bodies with no size limit, WebSocket frames up to 1 MiB',
  );
  assert.equal(recordSummary(withSwitches(presetRecord('network'), { bodies: 'text', maxBodyBytes: null })), 'Requests and responses, text bodies with no size limit');
  assert.equal(recordSummary(withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: 10_000_000 })), 'Requests and responses, all bodies up to 10 MB');
  assert.equal(recordSummary(withSwitches(presetRecord('network'), { bodies: 'none' })), 'Requests and responses, no bodies');
});

check('with uploading off, snapshots and screenshots are said to be off, and why: this browser keeps them only on their way to a server', () => {
  for (const record of [presetRecord('full'), withSwitches(presetRecord('network'), { screenshots: true })]) {
    const note = shotsNote(record, { uploadEnabled: false, features: ['policy', 'events', 'blobs'] });
    assert.match(note, /^Uploading is off: snapshots and screenshots are not recorded/, note);
    assert.match(note, /only on their way to the server/, note);
  }
  // Nothing to say of a record without them, whatever the server.
  for (const name of ['network', 'light', 'standard']) {
    assert.equal(shotsNote(presetRecord(name), { uploadEnabled: false, features: [] }), '', name);
    assert.equal(shotsNote(presetRecord(name), { uploadEnabled: true, features: ['events'], maxChunkBytes: 4_000_000 }), '', name);
  }
});

check('a server known to lack blobs is said to store no snapshot or screenshot, and with every body kept, how large a body it takes', () => {
  const full = presetRecord('full');
  const vercel = shotsNote(full, { uploadEnabled: true, features: ['policy', 'events'], maxChunkBytes: 4_000_000 });
  assert.match(vercel, /^This server does not store snapshots or screenshots/, vercel);
  assert.match(vercel, /bodies are limited to about 3\.9 MB \(2\.9 MB binary\)/, vercel);
  assert.match(vercel, /the server operator can enable blobs/, vercel);
  // Its request limit not known: the bodies are not named.
  assert.doesNotMatch(shotsNote(full, { uploadEnabled: true, features: ['events'] }), /limited/);
  // A cap under what one request carries needs no word.
  const capped = withSwitches(full, { maxBodyBytes: 2_000_000 });
  assert.doesNotMatch(shotsNote(capped, { uploadEnabled: true, features: ['events'], maxChunkBytes: 4_000_000 }), /limited/);
  assert.match(shotsNote(full, { uploadEnabled: true, features: ['events'], maxChunkBytes: 20_000_000 }), /about 19\.9 MB \(14\.9 MB binary\)/);
  // Without snapshots or screenshots, nothing is said.
  const bodies = withSwitches(presetRecord('network'), { bodies: 'all', maxBodyBytes: null });
  assert.equal(shotsNote(bodies, { uploadEnabled: true, features: ['events'], maxChunkBytes: 4_000_000 }), '');
  // A server that lists no features, as one of release 1.0 or another's, is not said to have blobs to turn on.
  const old = shotsNote(full, { uploadEnabled: true, features: [], maxChunkBytes: 4_000_000 });
  assert.equal(old, 'This server does not store snapshots or screenshots, and bodies are limited to about 3.9 MB (2.9 MB binary).');
  assert.doesNotMatch(old, /operator|enable/, old);
  // A server with blobs, or one not asked yet, needs no word.
  assert.equal(shotsNote(full, { uploadEnabled: true, features: ['policy', 'events', 'blobs'], maxChunkBytes: 4_000_000 }), '');
  assert.equal(shotsNote(full, { uploadEnabled: true, features: null }), '');
});

check('the hint over the Record choice in Settings says what each preset it offers records, and what Custom is', () => {
  const html = readFileSync(new URL('../options.html', import.meta.url), 'utf8');
  const record = html.slice(html.indexOf('<label>Record'), html.indexOf('<select id="preset">'));
  const hint = record.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  for (const name of OFFERED_PRESETS) assert.match(hint, new RegExp(`\\b${PRESET_LABELS[name]} (keeps|is) `), `${name}: ${hint}`);
  assert.match(hint, /Light is Network only with Actions/, hint);
  assert.match(hint, /Standard is Light with Outlines/, hint);
  assert.match(hint, /Custom is any choice of the settings below that is no preset's\./, hint);
});

console.log('policy');
console.log(results.join('\n'));
