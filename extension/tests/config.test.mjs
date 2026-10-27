// Project names become path segments on the server, so the folding rules here
// must agree with safeName() in lib/storage/shared.ts: anything
// normalizeProject() produces has to be accepted by the ingest route.
//
//   node extension/tests/config.test.mjs

import assert from 'node:assert/strict';

import { DEFAULTS, captureConfig, normalizeProject, pinSettings } from '../config.js';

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

check('the pinned settings never carry the secret', () => {
  assert.ok(!('ingestSecret' in pinSettings({ ...DEFAULTS, ingestSecret: 's' })));
});

console.log('config');
console.log(results.join('\n'));
