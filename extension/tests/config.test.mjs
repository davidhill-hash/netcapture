// Project names become path segments on the server, so the folding rules here
// must agree with safeName() in lib/storage/shared.ts: anything
// normalizeProject() produces has to be accepted by the ingest route.
//
//   node extension/tests/config.test.mjs

import assert from 'node:assert/strict';

import { DEFAULTS, captureConfig, loadConfig, loadRecord, maskNoticeAfterInstall, normalizeProject, pinSettings, recordOf, saveRecord } from '../config.js';
import { CHROME_BODY_CEILING, PRESETS, presetRecord } from '../policy.js';

// chrome.storage.local, as config.js uses it: get(defaults) fills in what is
// missing, and set() merges.
const storage = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (defaults) => ({ ...(defaults && typeof defaults === 'object' ? defaults : {}), ...structuredClone(storage) }),
      set: async (values) => void Object.assign(storage, structuredClone(values)),
    },
  },
};
const resetStorage = (values = {}) => {
  for (const key of Object.keys(storage)) delete storage[key];
  Object.assign(storage, structuredClone(values));
};

/** safeName()'s rule: the name pattern, and not a name made only of dots. */
const SAFE = /^(?!\.+$)[A-Za-z0-9._-]{1,120}$/;
const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    // Bodies run synchronously: await the events, then check. A promise here
    // would settle after this line and report "ok" whatever it held.
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the events before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

check('keeps a name that is already a valid segment', () => {
  for (const name of ['blog', 'acme-shop', 'checkout-flow', 'v1.2_beta']) {
    assert.equal(normalizeProject(name), name);
  }
});

check('folds spaces and slashes to dashes', () => {
  assert.equal(normalizeProject('Acme Fine Goods'), 'Acme-Fine-Goods');
  assert.equal(normalizeProject('a/b/c'), 'a-b-c');
  assert.equal(normalizeProject('  padded  '), 'padded');
});

check('never leaves a leading or trailing dash', () => {
  assert.equal(normalizeProject('///blog///'), 'blog');
  assert.equal(normalizeProject('-x-'), 'x');
});

check('falls back rather than producing an empty segment', () => {
  assert.equal(normalizeProject(''), 'default');
  assert.equal(normalizeProject('///'), 'default');
  assert.equal(normalizeProject(null), 'default');
  assert.equal(normalizeProject('///', ''), '');
});

check('falls back rather than producing a name made only of dots', () => {
  for (const raw of ['.', '..', '...', ' .. ', '-..-', '/../']) {
    assert.equal(normalizeProject(raw), 'default', `for ${JSON.stringify(raw)}`);
  }
  assert.equal(normalizeProject('..', ''), '');
  assert.equal(normalizeProject('v1.2'), 'v1.2');
});

check('clamps to the length the server accepts', () => {
  assert.equal(normalizeProject('a'.repeat(500)).length, 120);
});

check('output is always something safeName() would accept', () => {
  const inputs = ['blog', 'Acme Fine Goods', '../../etc/passwd', 'emoji 🙂 name', 'a'.repeat(500), '%00', '..', '. .'];
  for (const raw of inputs) assert.match(normalizeProject(raw), SAFE, `for ${JSON.stringify(raw)}`);
});

check('refuses to let a name climb out of its directory', () => {
  assert.equal(normalizeProject('../../etc'), '..-..-etc');
  assert.ok(!normalizeProject('../../etc').includes('/'));
});

// --- the settings a capture runs with ----------------------------------------
check('a resumed capture keeps the settings it started with', () => {
  const atStart = {
    ...DEFAULTS,
    serverBase: 'https://example.com',
    ingestSecret: 's1',
    project: 'acme-shop',
    redactSecrets: true,
    bodies: 'text',
    includeUrls: ['example.com'],
    excludeUrls: [],
    scope: 'active-tab',
  };
  const state = { project: 'acme-shop', settings: pinSettings(captureConfig(atStart, { project: 'acme-shop' })) };
  // Settings saved mid-recording, then the worker restarts.
  const now = {
    ...atStart,
    project: 'blog',
    redactSecrets: false,
    bodies: 'all',
    includeUrls: [],
    scope: 'all-tabs',
    serverBase: 'https://other.example.test',
    ingestSecret: 's2',
  };
  const config = captureConfig(now, { resume: state });
  assert.equal(config.project, 'acme-shop');
  assert.equal(config.redactSecrets, true);
  assert.equal(config.bodies, 'text');
  assert.deepEqual(config.includeUrls, ['example.com']);
  assert.equal(config.scope, 'active-tab');
  assert.equal(config.serverBase, 'https://example.com');
  assert.equal(config.ingestSecret, 's2'); // a rotated secret still applies
});

check('a new capture takes the current settings and the picked project', () => {
  const config = captureConfig({ ...DEFAULTS, project: 'acme-shop', redactSecrets: true }, { project: 'Acme Blog' });
  assert.equal(config.project, 'Acme-Blog');
  assert.equal(config.redactSecrets, true);
});

check('a capture started by 1.0.0, with no pinned settings, resumes with current settings', () => {
  const config = captureConfig({ ...DEFAULTS, redactSecrets: true }, { resume: { project: 'blog' } });
  assert.equal(config.redactSecrets, true);
  assert.equal(config.project, 'blog');
});

check('a new capture records page activity on the sites it was started with, made valid', () => {
  assert.deepEqual(captureConfig({ ...DEFAULTS }, { pages: ['Blog.Example.com', 'nonsense here'] }).pages, ['blog.example.com']);
  assert.equal(captureConfig({ ...DEFAULTS }, { pages: 'all' }).pages, 'all');
  // Asked for none: every site, as before sites could be chosen.
  assert.equal(captureConfig({ ...DEFAULTS }, {}).pages, 'all');
  assert.deepEqual(captureConfig({ ...DEFAULTS }, { pages: [] }).pages, []);
});

check('a resumed capture keeps its page sites, and one that pinned none records every site, as it did', () => {
  const settings = pinSettings(captureConfig({ ...DEFAULTS }, { pages: ['blog.example.com'] }));
  assert.deepEqual(settings.pages, ['blog.example.com']);
  assert.deepEqual(captureConfig({ ...DEFAULTS }, { resume: { project: 'blog', settings }, pages: ['other.example.org'] }).pages, ['blog.example.com']);
  const { pages, ...before } = settings;
  assert.equal(captureConfig({ ...DEFAULTS }, { resume: { project: 'blog', settings: before } }).pages, 'all');
});

check('the selectors never described are a setting, empty by default, pinned for the capture', () => {
  assert.deepEqual(DEFAULTS.pageIgnore, []);
  const settings = pinSettings({ ...DEFAULTS, pageIgnore: ['.account'] });
  assert.deepEqual(settings.pageIgnore, ['.account']);
  assert.deepEqual(captureConfig({ ...DEFAULTS, pageIgnore: ['.other'] }, { resume: { project: 'blog', settings } }).pageIgnore, ['.account']);
});

check('the pinned settings never carry the secret', () => {
  assert.ok(!('ingestSecret' in pinSettings({ ...DEFAULTS, ingestSecret: 's' })));
});

check('the pinned settings carry the recording record', () => {
  const record = { ...presetRecord('network'), preset: 'custom', bodies: 'all', maxBodyBytes: null };
  assert.deepEqual(pinSettings({ ...DEFAULTS, record }).record, record);
});

check('a capture started by 1.0.1, which pinned only bodies and maxBodyBytes, resumes with the record they make', () => {
  const settings = { bodies: 'all', maxBodyBytes: 5_000_000, redactSecrets: false };
  const now = { ...DEFAULTS, record: presetRecord('network'), bodies: 'text', maxBodyBytes: 2_000_000 };
  const config = captureConfig(now, { resume: { project: 'blog', settings } });
  assert.deepEqual(config.record, { ...PRESETS.network, preset: 'custom', bodies: 'all', maxBodyBytes: 5_000_000 });
  assert.equal(config.bodies, 'all');
  assert.equal(config.maxBodyBytes, 5_000_000);
});

check('recordOf takes the stored record, or builds one from the legacy keys', () => {
  assert.deepEqual(recordOf({ record: { preset: 'network' }, bodies: 'all', maxBodyBytes: 5 }), presetRecord('network'));
  assert.deepEqual(recordOf({ record: null, bodies: 'all', maxBodyBytes: 5_000_000 }), {
    ...PRESETS.network,
    preset: 'custom',
    bodies: 'all',
    maxBodyBytes: 5_000_000,
  });
  assert.deepEqual(recordOf({}), presetRecord('network'));
});

// --- the stored record --------------------------------------------------------
{
  // A browser that ran release 1.0, whose Settings saved text bodies up to
  // 500,000 bytes.
  resetStorage({ bodies: 'text', maxBodyBytes: 500_000, serverBase: 'https://netcapture.example.com' });
  const migrated = await loadRecord();
  const afterMigration = structuredClone(storage);
  const again = await loadRecord();
  check('a record missing from storage is built from the legacy keys, and saved', () => {
    assert.deepEqual(migrated, { ...PRESETS.network, preset: 'custom', maxBodyBytes: 500_000 });
    assert.deepEqual(afterMigration.record, migrated);
    assert.equal(afterMigration.bodies, 'text');
    assert.equal(afterMigration.maxBodyBytes, 500_000);
    assert.deepEqual(again, migrated);
  });
}

{
  // A fresh install: nothing stored at all.
  resetStorage();
  const record = await loadRecord();
  check('a fresh install records Network only', () => {
    assert.deepEqual(record, presetRecord('network'));
    assert.deepEqual(storage.record, presetRecord('network'));
  });
}

{
  resetStorage();
  const saved = await saveRecord({ ...presetRecord('network'), preset: 'custom', bodies: 'all', maxBodyBytes: null });
  const noLimit = structuredClone(storage);
  await saveRecord({ ...presetRecord('network'), preset: 'custom', maxBodyBytes: 10_000_000 });
  const tenMb = structuredClone(storage);
  await saveRecord({ ...presetRecord('network'), preset: 'custom', maxBodyBytes: 1_000_000, bodies: 'none' });
  const oneMb = structuredClone(storage);
  check('saving a record mirrors it into the legacy keys, the cap at most 2,000,000 and never null', () => {
    assert.deepEqual(saved, { ...PRESETS.network, preset: 'custom', bodies: 'all', maxBodyBytes: null });
    assert.deepEqual([noLimit.bodies, noLimit.maxBodyBytes, noLimit.record.maxBodyBytes], ['all', 2_000_000, null]);
    assert.deepEqual([tenMb.bodies, tenMb.maxBodyBytes, tenMb.record.maxBodyBytes], ['text', 2_000_000, 10_000_000]);
    assert.deepEqual([oneMb.bodies, oneMb.maxBodyBytes, oneMb.record.maxBodyBytes], ['none', 1_000_000, 1_000_000]);
  });
}

{
  resetStorage();
  const saved = await saveRecord({ preset: 'custom', bodies: 'images', maxBodyBytes: 0 });
  check('a record is made valid before it is saved, and named after the preset it then matches', () => {
    assert.deepEqual(saved, presetRecord('network'));
    assert.deepEqual(storage.record, saved);
  });
}

{
  // The legacy keys say 2,000,000, as the mirror always does for No limit;
  // the record is what counts.
  resetStorage({ record: { ...presetRecord('network'), preset: 'custom', bodies: 'all', maxBodyBytes: null }, bodies: 'all', maxBodyBytes: 2_000_000 });
  const noLimit = await loadConfig();
  resetStorage({ record: { ...presetRecord('network'), preset: 'custom', maxBodyBytes: 10_000_000 }, bodies: 'text', maxBodyBytes: 2_000_000 });
  const tenMb = await loadConfig();
  resetStorage({ bodies: 'none', maxBodyBytes: 750_000 });
  const legacy = await loadConfig();
  check('a capture records with the body settings of the record, not of the legacy keys', () => {
    assert.deepEqual([noLimit.bodies, noLimit.maxBodyBytes], ['all', CHROME_BODY_CEILING]);
    assert.deepEqual([tenMb.bodies, tenMb.maxBodyBytes], ['text', 10_000_000]);
    assert.deepEqual([legacy.bodies, legacy.maxBodyBytes], ['none', 750_000]);
    assert.equal(legacy.record.preset, 'custom');
  });
  check('every body with no limit keeps frames up to 1 MiB, anything else what 1.0 kept; request bodies are handed over as 1.0 had them', () => {
    assert.deepEqual([noLimit.maxPostBytes, noLimit.wsFrameBytes], [1_000_000, 1_048_576]);
    assert.deepEqual([tenMb.maxPostBytes, tenMb.wsFrameBytes], [1_000_000, 65_536]);
    assert.deepEqual([legacy.maxPostBytes, legacy.wsFrameBytes], [1_000_000, 65_536]);
    // No setting of its own: the record decides, so a stored value of an
    // earlier version, which never had one in Settings, is no setting either.
    assert.equal('maxPostBytes' in DEFAULTS, false);
    assert.equal('wsFrameBytes' in DEFAULTS, false);
  });
}

check('the request body and frame limits are pinned, and a capture pinned without them resumes with those of 1.0', () => {
  const full = { ...presetRecord('network'), preset: 'custom', bodies: 'all', maxBodyBytes: null };
  const now = { ...DEFAULTS, record: full, maxPostBytes: CHROME_BODY_CEILING, wsFrameBytes: 1_048_576 };
  const settings = pinSettings(now);
  assert.deepEqual([settings.maxPostBytes, settings.wsFrameBytes], [CHROME_BODY_CEILING, 1_048_576]);
  const resumed = captureConfig({ ...now, record: presetRecord('network'), maxPostBytes: 1_000_000, wsFrameBytes: 65_536 }, { resume: { project: 'blog', settings } });
  assert.deepEqual([resumed.maxPostBytes, resumed.wsFrameBytes], [CHROME_BODY_CEILING, 1_048_576]);
  // Release 1.0.1 pinned maxPostBytes, 1,000,000, and no frame limit.
  const { wsFrameBytes, ...before } = settings;
  const older = captureConfig(now, { resume: { project: 'blog', settings: { ...before, maxPostBytes: 1_000_000 } } });
  assert.deepEqual([older.maxPostBytes, older.wsFrameBytes], [1_000_000, 65_536]);
  const { maxPostBytes, ...neither } = before;
  assert.deepEqual(captureConfig(now, { resume: { project: 'blog', settings: neither } }).maxPostBytes, 1_000_000);
});
check('Mask credentials is on by default, and pinned with a capture, so a resume keeps it', () => {
  assert.equal(DEFAULTS.maskCredentials, true);
  const state = { project: 'blog', settings: pinSettings({ ...DEFAULTS, maskCredentials: false }) };
  assert.equal(state.settings.maskCredentials, false);
  assert.equal(captureConfig({ ...DEFAULTS, maskCredentials: true }, { resume: state }).maskCredentials, false);
});

check('a capture pinned before the setting existed resumes with it as Settings has it', () => {
  const { maskCredentials, ...before } = pinSettings(DEFAULTS);
  assert.equal(captureConfig({ ...DEFAULTS }, { resume: { project: 'blog', settings: before } }).maskCredentials, true);
});

check('the masking notice: pending after an update, or an install that finds a used profile; not for a fresh install', () => {
  assert.equal(maskNoticeAfterInstall('update', {}), 'pending');
  assert.equal(maskNoticeAfterInstall('install', { recorderState: { recording: false } }), 'pending');
  assert.equal(maskNoticeAfterInstall('install', { serverBase: 'https://captures.example.com' }), 'pending');
  assert.equal(maskNoticeAfterInstall('install', {}), 'seen');
});

check('the masking notice is decided once: a value already there is kept, and browser updates do nothing', () => {
  assert.equal(maskNoticeAfterInstall('update', { maskNotice: 'seen' }), null);
  assert.equal(maskNoticeAfterInstall('update', { maskNotice: 'pending' }), null);
  assert.equal(maskNoticeAfterInstall('install', { maskNotice: 'seen', recorderState: {} }), null);
  assert.equal(maskNoticeAfterInstall('chrome_update', { recorderState: {} }), null);
  assert.equal(maskNoticeAfterInstall('shared_module_update', {}), null);
});

console.log('config');
console.log(results.join('\n'));
