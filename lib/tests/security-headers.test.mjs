// The headers the application's responses carry (lib/security-headers.mjs,
// next.config.mjs and proxy.ts): nosniff and no Referer on every route, a
// policy that lets nothing run, load or frame a response that is not a page,
// and on a page one that runs only the scripts Next.js renders with this
// response's nonce. The API's own headers (RESPONSE_HEADERS) carry nosniff
// too, and so do the reference server's, whose web UI runs only its own
// script, named in its policy by its hash, and cannot be framed.
//
//   node lib/tests/security-headers.test.mjs
//
// The policies are read from the modules first, then from the built
// application when there is one (`npm run build`), which shows that the
// proxy is in front of the pages and of nothing else: an upload of more
// than the 10 MB a proxy buffers still arrives whole. The TypeScript runs as
// it is, as in storage.test.mjs, which says why this needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(
    `security headers: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`,
  );
  process.exit(1);
}

nodeModule.registerHooks({
  resolve(specifier, context, next) {
    // As Next.js's bundler resolves it: the package has no exports map.
    if (specifier === 'next/server') return next('next/server.js', context);
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const { SECURITY_HEADERS, STATIC_CSP, newNonce, pageCsp } = await import('../security-headers.mjs');
const { RESPONSE_HEADERS } = await import('../protocol.ts');
const { default: nextConfig } = await import('../../next.config.mjs');
const { proxy } = await import('../../proxy.ts');
const { NextRequest } = await import('next/server.js');
const { applicationBuilt, startApplication, startReferenceServer } = await import('../../reference-server/tests/helpers.mjs');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the reads before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

/** A policy's directives, by name: each its list of sources. */
function directives(policy) {
  const out = new Map();
  for (const part of String(policy).split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (!name) continue;
    assert.ok(!out.has(name), `${name} twice in ${policy}`);
    out.set(name, sources);
  }
  return out;
}

/** What every policy holds, a page's or another response's: nothing frames it, embeds a plugin, sets a base or posts a form elsewhere. */
function hardened(policy) {
  const d = directives(policy);
  assert.deepEqual(d.get('frame-ancestors'), ["'none'"], policy);
  assert.deepEqual(d.get('object-src'), ["'none'"], policy);
  assert.deepEqual(d.get('base-uri'), ["'none'"], policy);
  assert.ok(['self', 'none'].some((s) => d.get('form-action')?.join(' ') === `'${s}'`), policy);
  return d;
}

// --- the policies ----------------------------------------------------------------
check('every response says nosniff, and sends no Referer', () =>
  assert.deepEqual({ ...SECURITY_HEADERS }, { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }));

check("a response that is not a page runs, loads and frames nothing", () => {
  const d = hardened(STATIC_CSP);
  assert.deepEqual(d.get('default-src'), ["'none'"]);
  assert.deepEqual(d.get('form-action'), ["'none'"]);
});

const NONCE = 'q7m2xa0KZ9bFh3Lr1sT0wA==';
check("a page runs only same-origin scripts that carry its nonce, and what they load: no inline script without it, no eval", () => {
  const d = hardened(pageCsp({ nonce: NONCE }));
  assert.deepEqual(d.get('script-src'), ["'self'", `'nonce-${NONCE}'`, "'strict-dynamic'"]);
  assert.deepEqual(d.get('form-action'), ["'self'"]);
  assert.deepEqual(d.get('default-src'), ["'self'"]);
  // What the page loads and connects to is its own server's, an image also a blob or data URL.
  assert.deepEqual(d.get('connect-src'), ["'self'"]);
  assert.deepEqual(d.get('img-src'), ["'self'", 'blob:', 'data:']);
  assert.deepEqual(d.get('frame-src'), ["'self'"]);
  for (const [name, sources] of d) {
    if (name !== 'style-src') assert.ok(!sources.includes("'unsafe-inline'") && !sources.includes("'unsafe-eval'"), `${name}: ${sources}`);
  }
});
check("styles may be inline, as React writes a style attribute, and are the page's own", () =>
  assert.deepEqual(directives(pageCsp({ nonce: NONCE })).get('style-src'), ["'self'", "'unsafe-inline'"]));
check("in development, scripts may eval, as React's development build does to show a server's error", () =>
  assert.deepEqual(directives(pageCsp({ nonce: NONCE, dev: true })).get('script-src'), ["'self'", `'nonce-${NONCE}'`, "'strict-dynamic'", "'unsafe-eval'"]));
check('a nonce that is not base64 is refused, so that nothing else can be written into the policy', () => {
  for (const nonce of ['', 'a b', "x'; script-src *", 'abc;', 'ab\ncd', undefined, 42]) assert.throws(() => pageCsp({ nonce }), /nonce/, String(nonce));
});
check('newNonce() gives 128 random bits, as base64, new each time', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const nonce = newNonce();
    assert.match(nonce, /^[A-Za-z0-9+/]{22}==$/);
    assert.equal(Buffer.from(nonce, 'base64').length, 16);
    seen.add(nonce);
  }
  assert.equal(seen.size, 50);
});

// --- next.config.mjs and proxy.ts ------------------------------------------------
const rules = await nextConfig.headers();
check("next.config.mjs gives every route the headers, and a response that is not a page the policy that lets nothing run", () => {
  const all = rules.filter((rule) => rule.source === '/:path*');
  assert.equal(all.length, 1, JSON.stringify(rules));
  assert.deepEqual(
    Object.fromEntries(all[0].headers.map(({ key, value }) => [key, value])),
    { ...SECURITY_HEADERS, 'Content-Security-Policy': STATIC_CSP },
  );
});

const pageUrl = 'http://127.0.0.1:3000/captures';
const answers = [proxy(new NextRequest(pageUrl)), proxy(new NextRequest(pageUrl))];
const policies = answers.map((res) => res.headers.get('content-security-policy'));
const nonces = policies.map((policy) => /'nonce-([^']+)'/.exec(policy ?? '')?.[1] ?? null);
check("the proxy gives a page the page's policy, with a nonce of its own", () => {
  assert.ok(nonces[0] && nonces[1] && nonces[0] !== nonces[1], JSON.stringify(policies));
  assert.equal(policies[0], pageCsp({ nonce: nonces[0], dev: process.env.NODE_ENV === 'development' }));
});
check('and hands the policy to the render, which puts the nonce on the scripts Next.js writes', () =>
  assert.equal(answers[0].headers.get('x-middleware-request-content-security-policy'), policies[0]));

// --- the API's own headers ---------------------------------------------------------
check("the API's headers say nosniff, besides the protocol's", () =>
  assert.deepEqual({ ...RESPONSE_HEADERS }, { 'Cache-Control': 'no-store', 'x-netcapture-protocol': '1', 'X-Content-Type-Options': 'nosniff' }));

const SECRET = 'security-headers-secret';
const reference = await startReferenceServer({ secret: SECRET });
try {
  const reads = await Promise.all(
    ['/api/ingest', '/api/captures', '/api/captures/none?view=index'].map(async (path) => [path, await fetch(`${reference.base}${path}`)]),
  );
  check("the reference server's API responses say nosniff too, an error's included", () => {
    for (const [path, res] of reads) assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${path} ${res.status}`);
  });

  // Its web UI, as docs/implementing-a-server.md asks of one.
  const ui = await fetch(`${reference.base}/captures`);
  const html = await ui.text();
  const policy = ui.headers.get('content-security-policy') ?? '';
  check("the reference server's web UI runs only its own script, which the policy names by its hash, and nothing frames it", () => {
    const d = hardened(policy);
    assert.deepEqual(d.get('default-src'), ["'none'"], policy);
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1, `${scripts.length} scripts`);
    const hash = createHash('sha256').update(scripts[0], 'utf8').digest('base64');
    assert.deepEqual(d.get('script-src'), [`'sha256-${hash}'`], policy);
    assert.deepEqual(d.get('connect-src'), ["'self'"], policy);
    for (const [name, sources] of d) {
      if (name !== 'style-src') assert.ok(!sources.includes("'unsafe-inline'") && !sources.includes("'unsafe-eval'"), `${name}: ${sources}`);
    }
  });
  check("and says nosniff and sends no Referer", () => {
    assert.equal(ui.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ui.headers.get('referrer-policy'), 'no-referrer');
  });
} finally {
  await reference.stop();
}

// --- the built application -----------------------------------------------------------
if (!applicationBuilt()) {
  results.push('  skip the built application: it is not built; `npm run build` first');
} else {
  const app = await startApplication({ secret: SECRET });
  try {
    const get = async (path, init) => {
      const res = await fetch(`${app.base}${path}`, init);
      return { path, res, text: await res.text() };
    };
    const pages = await Promise.all(['/', '/captures', '/captures', '/no-such-page'].map((path) => get(path)));
    const pagePolicies = pages.map(({ res }) => res.headers.get('content-security-policy') ?? '');
    const pageNonces = pagePolicies.map((policy) => /'nonce-([^']+)'/.exec(policy)?.[1] ?? null);
    check("every page, a 404's included, has the page's policy and a nonce of its own", () => {
      pages.forEach(({ path, res }, i) => {
        assert.ok(pageNonces[i], `${path} ${res.status}: ${pagePolicies[i]}`);
        assert.equal(pagePolicies[i], pageCsp({ nonce: pageNonces[i] }), path);
      });
      assert.equal(new Set(pageNonces).size, pages.length, JSON.stringify(pageNonces));
    });
    check("every script on a page carries that page's nonce, so nothing else that is inline runs", () => {
      pages.forEach(({ path, text }, i) => {
        const scripts = [...text.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
        assert.ok(scripts.length > 0, `${path}: no script`);
        for (const attrs of scripts) assert.ok(attrs.includes(`nonce="${pageNonces[i]}"`), `${path}: <script${attrs}>`);
      });
    });

    const asset = /<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"/.exec(pages[1].text)?.[1];
    const others = await Promise.all([
      get('/api/ingest'),
      get('/api/captures'),
      get('/api/captures/none?view=index', { headers: { 'x-netcapture-secret': SECRET } }),
      get('/netcapture-extension.zip'),
      ...(asset ? [get(asset)] : []),
    ]);
    check("the API, the extension's download and Next.js's scripts have the policy that lets nothing run", () => {
      assert.ok(asset, 'no script of /_next/static on /captures');
      for (const { path, res } of others) assert.equal(res.headers.get('content-security-policy'), STATIC_CSP, `${path} ${res.status}`);
    });
    check('every response says nosniff once, and sends no Referer', () => {
      for (const { path, res } of [...pages, ...others]) {
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
      }
    });

    // Past the 10 MB a proxy buffers of a request's body: Next.js would cut it
    // there, and the chunk would arrive broken. Sent as it is, not gzipped,
    // so that the body is as large as the chunk.
    const ID = '20261026-120000-headers';
    const post = (payload) =>
      fetch(`${app.base}/api/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-netcapture-secret': SECRET },
        body: JSON.stringify(payload),
      }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
    await post({ op: 'start', captureId: ID, project: 'acme-shop', label: 'headers' });
    const text = 'x'.repeat(1_000_000);
    const entries = Array.from({ length: 12 }, (_, i) => ({
      startedDateTime: new Date(Date.UTC(2026, 9, 26, 12, 0, i)).toISOString(),
      time: 1,
      request: { method: 'GET', url: `https://shop.example.com/a/${i}`, headers: [] },
      response: { status: 200, headers: [], content: { size: text.length, mimeType: 'text/plain', text } },
    }));
    const chunk = await post({ op: 'chunk', captureId: ID, project: 'acme-shop', seq: 1, entries });
    check('the proxy is not in front of the API: a chunk of 12 MB arrives whole', () => {
      assert.equal(chunk.status, 200, JSON.stringify(chunk.body));
      assert.equal(chunk.body?.entries, 12);
    });
  } finally {
    await app.stop();
  }
}

console.log('security headers');
console.log(results.join('\n'));
