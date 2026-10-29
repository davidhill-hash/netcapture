// The application's optional protocol features (lib/features.ts): which of
// them it advertises, as NETCAPTURE_FEATURES asks on the storage it uses,
// which start policies it stores, and which events counts of a finish.
//
//   node lib/tests/features.test.mjs
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `features: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
  );
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { acceptEventCount, acceptPolicy, advertisedFeatures, defaultFeatures, IMPLEMENTED_FEATURES, resolveFeatures, storageKind } = await import('../features.ts');
const { MAX_POLICY_BYTES } = await import('../protocol.ts');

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

// --- NETCAPTURE_FEATURES -------------------------------------------------------
check('the server implements the policy, events and blobs features', () => assert.deepEqual([...IMPLEMENTED_FEATURES], ['policy', 'events', 'blobs']));

// Resolved against a list given here, so that what the switch does is tested
// apart from what this version implements.
const implemented = ['policy', 'events', 'blobs'];
check('unset or blank, every implemented feature is advertised', () => {
  for (const raw of [undefined, '', '   ', ' , ']) {
    assert.deepEqual(resolveFeatures(raw, implemented), { features: implemented, ignored: [] }, JSON.stringify(raw));
  }
});
check('"none" advertises no feature', () => {
  for (const raw of ['none', ' NONE ', 'None']) assert.deepEqual(resolveFeatures(raw, implemented), { features: [], ignored: [] });
});
check('a list advertises the implemented features it names, in the server\'s order, once each', () => {
  assert.deepEqual(resolveFeatures('blobs,policy', implemented), { features: ['policy', 'blobs'], ignored: [] });
  assert.deepEqual(resolveFeatures(' events ,  events,policy ', implemented), { features: ['policy', 'events'], ignored: [] });
});
check('names the server does not implement are not advertised, and are reported', () => {
  assert.deepEqual(resolveFeatures('policy,acme.audit,Events,', implemented), {
    features: ['policy'],
    ignored: ['acme.audit', 'Events'],
  });
  assert.deepEqual(resolveFeatures('acme.audit', implemented), { features: [], ignored: ['acme.audit'] });
});
check('unset or blank, the defaults are advertised, when they are given', () => {
  for (const raw of [undefined, '', ' , ']) {
    assert.deepEqual(resolveFeatures(raw, implemented, ['policy', 'events']), { features: ['policy', 'events'], ignored: [] }, JSON.stringify(raw));
  }
  // Named, a feature left out of the defaults is advertised all the same.
  assert.deepEqual(resolveFeatures('policy,events,blobs', implemented, ['policy', 'events']), { features: implemented, ignored: [] });
  assert.deepEqual(resolveFeatures('none', implemented, ['policy', 'events']), { features: [], ignored: [] });
});
// A server lists a feature only when it implements the whole of it, and this
// one does not yet read blobs back nor remove them: a client that used them
// would download captures without those bodies. Named, they can be tested.
check('by default, this server advertises every feature but blobs, which it lists only when named', () =>
  assert.deepEqual(defaultFeatures(), ['policy', 'events']));

// What the routes advertise, from the environment, as lib/store.ts picks its
// backend: a directory when NETCAPTURE_DIR is set, Vercel Blob otherwise.
const advertisedWith = (env) => {
  const saved = { NETCAPTURE_DIR: process.env.NETCAPTURE_DIR, NETCAPTURE_FEATURES: process.env.NETCAPTURE_FEATURES };
  const warned = [];
  const warn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  try {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    return { storage: storageKind(), features: advertisedFeatures(), again: advertisedFeatures(), warned };
  } finally {
    console.warn = warn;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};
check('with NETCAPTURE_DIR set, storage is the filesystem, and blobs are not advertised unless NETCAPTURE_FEATURES names them', () => {
  assert.deepEqual(advertisedWith({ NETCAPTURE_DIR: '/var/lib/netcapture', NETCAPTURE_FEATURES: undefined }), {
    storage: 'filesystem',
    features: ['policy', 'events'],
    again: ['policy', 'events'],
    warned: [],
  });
  assert.deepEqual(advertisedWith({ NETCAPTURE_DIR: '/var/lib/netcapture', NETCAPTURE_FEATURES: 'policy,events,blobs' }).features, ['policy', 'events', 'blobs']);
});
check('without it, storage is Vercel Blob, and blobs are not advertised unless NETCAPTURE_FEATURES names them', () => {
  assert.deepEqual(advertisedWith({ NETCAPTURE_DIR: undefined, NETCAPTURE_FEATURES: undefined }).features, ['policy', 'events']);
  assert.deepEqual(advertisedWith({ NETCAPTURE_DIR: '', NETCAPTURE_FEATURES: '' }).features, ['policy', 'events']);
  assert.deepEqual(advertisedWith({ NETCAPTURE_DIR: undefined, NETCAPTURE_FEATURES: 'policy,events,blobs' }).features, ['policy', 'events', 'blobs']);
  assert.deepEqual(advertisedWith({ NETCAPTURE_DIR: undefined, NETCAPTURE_FEATURES: 'blobs' }).features, ['blobs']);
});
check('a name the server does not implement is warned about once for each setting', () => {
  const { features, warned } = advertisedWith({ NETCAPTURE_DIR: undefined, NETCAPTURE_FEATURES: 'policy,acme.audit' });
  assert.deepEqual(features, ['policy']);
  assert.equal(warned.length, 1, warned.join('\n'));
  assert.match(warned[0], /NETCAPTURE_FEATURES names acme\.audit, which this server does not implement; it advertises policy/);
});

// --- start.policy --------------------------------------------------------------
check('the policy limit is 4 KB', () => assert.equal(MAX_POLICY_BYTES, 4096));

/** A policy whose compact JSON is exactly `bytes` long in UTF-8, padded with `char`. */
const sized = (bytes, char = 'x') => {
  const empty = Buffer.byteLength(JSON.stringify({ pad: '' }));
  const width = Buffer.byteLength(char);
  const pad = char.repeat(Math.floor((bytes - empty) / width)) + 'x'.repeat((bytes - empty) % width);
  const policy = { pad };
  assert.equal(Buffer.byteLength(JSON.stringify(policy)), bytes);
  return policy;
};
check('a plain object of at most 4 KB is stored as it is', () => {
  const policy = { v: 1, preset: 'network', pages: ['blog.example.test'], server: { maxChunkBytes: 4000000 }, unset: null };
  assert.deepEqual(acceptPolicy(policy), policy);
  assert.deepEqual(acceptPolicy({}), {});
  assert.deepEqual(acceptPolicy(sized(4096)), sized(4096));
});
check('one over 4 KB is dropped, its size counted in UTF-8 bytes of its JSON', () => {
  assert.equal(acceptPolicy(sized(4097)), undefined);
  // 4,096 bytes of JSON, but fewer characters.
  assert.deepEqual(acceptPolicy(sized(4096, 'é')), sized(4096, 'é'));
  assert.equal(acceptPolicy(sized(4097, 'é')), undefined);
  assert.equal(acceptPolicy(sized(4098, '\u{1F600}')), undefined);
});
check('anything but a plain object is dropped', () => {
  for (const value of [undefined, null, 'full', 42, true, [], [{ v: 1 }]]) assert.equal(acceptPolicy(value), undefined, JSON.stringify(value));
});

// --- finish.events -------------------------------------------------------------
check("a finish's events count is stored when it is an integer of 0 or more", () => {
  for (const value of [0, 1, 4, 1903, Number.MAX_SAFE_INTEGER]) assert.equal(acceptEventCount(value), value);
});
check('anything else is not', () => {
  for (const value of [undefined, null, -1, 2.5, NaN, Infinity, '4', true, [4], { n: 4 }, 2 ** 53]) {
    assert.equal(acceptEventCount(value), undefined, String(value));
  }
});

console.log('features');
console.log(results.join('\n'));
