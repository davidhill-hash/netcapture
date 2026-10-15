// Project names become path segments on the server, so the folding rules here
// must agree with safeName() in lib/store.ts: anything normalizeProject()
// produces has to be accepted by the ingest route.
//
//   node extension/tests/config.test.mjs

import assert from 'node:assert/strict';

import { normalizeProject } from '../config.js';

const SAFE = /^[A-Za-z0-9._-]{1,120}$/;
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

check('clamps to the length the server accepts', () => {
  assert.equal(normalizeProject('a'.repeat(500)).length, 120);
});

check('output is always something safeName() would accept', () => {
  const inputs = ['blog', 'Acme Fine Goods', '../../etc/passwd', 'emoji 🙂 name', 'a'.repeat(500), '%00'];
  for (const raw of inputs) assert.match(normalizeProject(raw), SAFE, `for ${JSON.stringify(raw)}`);
});

check('refuses to let a name climb out of its directory', () => {
  assert.equal(normalizeProject('../../etc'), '..-..-etc');
  assert.ok(!normalizeProject('../../etc').includes('/'));
});

console.log('config');
console.log(results.join('\n'));
