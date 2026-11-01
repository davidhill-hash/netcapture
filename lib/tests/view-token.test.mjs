// The snapshot viewer's capability token (lib/view-token.ts, design 10.3):
// it names one snapshot event and when it expires, is made with a key
// derived from the secret by HKDF, holds nothing of the secret, and is
// refused once expired, when any character of it is changed, when another
// secret made it, which is what rotating the secret does to every token,
// and when it says it lasts longer than a token is made to.
//
//   node lib/tests/view-token.test.mjs
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`view token: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}
nodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { VIEW_TOKEN_SECONDS, isEventId, makeViewToken, readViewToken, viewKey } = await import('../view-token.ts');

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

const SECRET = 'view-token-secret-7f3a9c';
const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);
const CLAIMS = { project: 'blog', id: '20261029-120000-blog-admin', seq: 4, event: 'q7m2xa.33' };
const { token, expires } = makeViewToken(CLAIMS, SECRET, NOW);
const EXP = Math.floor(NOW / 1000) + VIEW_TOKEN_SECONDS;

check('a token names one snapshot event, by project, capture, seq and event id, and expires 15 minutes after it was made', () => {
  assert.equal(VIEW_TOKEN_SECONDS, 900);
  assert.deepEqual(readViewToken(token, SECRET, NOW), { ...CLAIMS, exp: EXP });
  assert.equal(expires.getTime(), EXP * 1000);
});
check('it is base64url of "<project>|<id>|<seq>|<event>|<exp>", a dot, and base64url of the first 16 bytes of its HMAC-SHA-256', () => {
  const [payload, mac] = token.split('.');
  assert.equal(Buffer.from(payload, 'base64url').toString('utf8'), `blog|20261029-120000-blog-admin|4|q7m2xa.33|${EXP}`);
  assert.equal(Buffer.from(mac, 'base64url').length, 16);
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/);
  const full = createHmac('sha256', viewKey(SECRET)).update(Buffer.from(payload, 'base64url')).digest();
  assert.equal(mac, full.subarray(0, 16).toString('base64url'));
});
check('K is HKDF-SHA-256 of the secret, with no salt and the info "netcapture-view", as RFC 5869 defines it', () => {
  // Extract with a salt of HashLen zeros, then one block of expand.
  const prk = createHmac('sha256', Buffer.alloc(32)).update(SECRET, 'utf8').digest();
  const t1 = createHmac('sha256', prk).update(Buffer.concat([Buffer.from('netcapture-view'), Buffer.from([1])])).digest();
  assert.deepEqual(viewKey(SECRET), t1);
  assert.notDeepEqual(viewKey(`${SECRET}x`), t1);
});
check('a token holds nothing of the secret, nor of the key, in any encoding', () => {
  const forms = (bytes) => [bytes.toString('utf8'), bytes.toString('hex'), bytes.toString('base64'), bytes.toString('base64url')];
  const decoded = Buffer.concat(token.split('.').map((part) => Buffer.from(part, 'base64url'))).toString('latin1');
  for (const form of [...forms(Buffer.from(SECRET)), ...forms(viewKey(SECRET)).slice(1)]) {
    for (const piece of [form, form.slice(0, 12), form.slice(-12)]) {
      assert.ok(!token.includes(piece) && !decoded.includes(piece), piece);
    }
  }
});

check('it is accepted until it expires, and refused from then on', () => {
  assert.ok(readViewToken(token, SECRET, EXP * 1000 - 1));
  assert.equal(readViewToken(token, SECRET, EXP * 1000), null);
  assert.equal(readViewToken(token, SECRET, NOW + 16 * 60_000), null);
});
check('another secret refuses it: rotating the secret revokes every token made before', () => {
  assert.equal(readViewToken(token, `${SECRET}-rotated`, NOW), null);
  assert.equal(readViewToken(token, SECRET.slice(0, -1), NOW), null);
  assert.equal(readViewToken(token, '', NOW), null);
  assert.equal(readViewToken(token, undefined, NOW), null);
  const fresh = makeViewToken(CLAIMS, `${SECRET}-rotated`, NOW).token;
  assert.ok(readViewToken(fresh, `${SECRET}-rotated`, NOW));
  assert.equal(readViewToken(fresh, SECRET, NOW), null);
});
check('a token altered in any one character, lengthened or shortened is refused, other spellings of the same bytes included', () => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.';
  let tried = 0;
  for (let i = 0; i < token.length; i++) {
    for (const c of alphabet) {
      if (c === token[i]) continue;
      const altered = token.slice(0, i) + c + token.slice(i + 1);
      tried += 1;
      assert.equal(readViewToken(altered, SECRET, NOW), null, `${i}: ${altered}`);
    }
  }
  for (const altered of [`${token}A`, `${token}=`, token.slice(0, -1), token.slice(1), `A${token}`, token.replace('.', '..'), `${token}.x`, token.toUpperCase(), ` ${token}`]) {
    assert.equal(readViewToken(altered, SECRET, NOW), null, altered);
  }
  assert.ok(tried > 1000, `${tried}`);
});
check('a payload signed with the right key that names another event, or lasts longer than 15 minutes, is what it says only when the server made it', () => {
  const sign = (text) => {
    const payload = Buffer.from(text, 'utf8');
    return `${payload.toString('base64url')}.${createHmac('sha256', viewKey(SECRET)).update(payload).digest().subarray(0, 16).toString('base64url')}`;
  };
  // What the server could have made is read; what it never makes is not.
  assert.deepEqual(readViewToken(sign(`blog|x|1|e1|${EXP}`), SECRET, NOW), { project: 'blog', id: 'x', seq: 1, event: 'e1', exp: EXP });
  assert.equal(readViewToken(sign(`blog|x|1|e1|${EXP + 3600}`), SECRET, NOW), null);
  for (const text of [`../x|x|1|e1|${EXP}`, `blog|x|0|e1|${EXP}`, `blog|x|01|e1|${EXP}`, `blog|x|1||${EXP}`, `blog|x|1|e1`, `blog|x|1|e\n1|${EXP}`, `blog|x|1|e1|${EXP}.5`, `blog|x|1|e1|-${EXP}`, '']) {
    assert.equal(readViewToken(sign(text), SECRET, NOW), null, JSON.stringify(text));
  }
});
check('an event id with a bar in it is read back whole', () => {
  const made = makeViewToken({ ...CLAIMS, event: 'a|b|c' }, SECRET, NOW).token;
  assert.equal(readViewToken(made, SECRET, NOW)?.event, 'a|b|c');
});
check('names, seqs and event ids a route refuses cannot be put in a token', () => {
  for (const bad of [{ project: '..' }, { project: 'a/b' }, { id: 'a|b' }, { seq: 0 }, { seq: 1.5 }, { event: '' }, { event: 'x'.repeat(201) }, { event: 'a\u0000b' }]) {
    assert.throws(() => makeViewToken({ ...CLAIMS, ...bad }, SECRET, NOW), /makeViewToken/, JSON.stringify(bad));
  }
  assert.throws(() => makeViewToken(CLAIMS, '', NOW), /no secret/);
  assert.equal(isEventId('q7m2xa.33'), true);
  assert.equal(isEventId(33), false);
});
check('what is not a token is refused', () => {
  for (const value of [null, undefined, 42, {}, '', '.', 'abc', 'a.b.c', `${'A'.repeat(2000)}.${'A'.repeat(22)}`]) assert.equal(readViewToken(value, SECRET, NOW), null, String(value));
});

console.log('view token');
console.log(results.join('\n'));
