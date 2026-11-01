// The headers the application's responses carry (lib/security-headers.mjs,
// next.config.mjs and proxy.ts): nosniff and no Referer on every route, a
// policy that lets nothing run, load or frame a response that is not a page,
// in a sandbox too for a blob's bytes (view=blob), and on a page one that
// runs only the scripts Next.js renders with this response's nonce; the
// snapshot viewer's routes none from either, as they set their own, which
// lib/tests/view.test.mjs checks. The API's own headers (RESPONSE_HEADERS)
// carry nosniff too, and so do the reference server's, whose web UI runs
// only its own script, named in its policy by its hash, and cannot be
// framed.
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
import { readFile } from 'node:fs/promises';
import nodeModule from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const { BLOB_CSP, SECURITY_HEADERS, STATIC_CSP, newNonce, pageCsp } = await import('../security-headers.mjs');
const { RESPONSE_HEADERS } = await import('../protocol.ts');
const { default: nextConfig } = await import('../../next.config.mjs');
const { proxy, config: proxyConfig } = await import('../../proxy.ts');
// What Next.js compiles a route's source with.
const { pathToRegexp } = (await import('next/dist/compiled/path-to-regexp/index.js')).default;
const { NextRequest } = await import('next/server.js');
const { applicationBuilt, startApplication, startReferenceServer } = await import('../../reference-server/tests/helpers.mjs');

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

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
check("a blob's bytes have that policy in a sandbox that allows nothing", () => {
  const d = hardened(BLOB_CSP);
  assert.deepEqual(d.get('sandbox'), []);
  assert.deepEqual(new Map([...d].filter(([name]) => name !== 'sandbox')), directives(STATIC_CSP));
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
const csp = (rule) => rule.headers.filter(({ key }) => key.toLowerCase() === 'content-security-policy');
/** Whether a rule asks for a query of view=blob, by `has` or `missing`. */
const blobQuery = (conditions) => (conditions ?? []).some((c) => c.type === 'query' && c.key === 'view' && c.value === 'blob');
check("next.config.mjs gives every route nosniff and no Referer, and only the policies of a response that is not a page, a blob's with view=blob", () => {
  const all = rules.filter((rule) => rule.source === '/:path*');
  assert.equal(all.length, 1, JSON.stringify(rules));
  assert.deepEqual(Object.fromEntries(all[0].headers.map(({ key, value }) => [key, value])), { ...SECURITY_HEADERS });
  for (const rule of rules) for (const { value } of csp(rule)) assert.equal(value, blobQuery(rule.has) ? BLOB_CSP : STATIC_CSP, rule.source);
});

// A page has its policy from the proxy, and anything else from
// next.config.mjs, never both: a platform that sent both, or applied the
// config's after the proxy's, would have the browser enforce the two
// together, and `default-src 'none'` would block every script of the page.
// `next start` lets the proxy's replace the config's, and shows nothing of
// this; the built application's manifests below are what Vercel routes by.
const PAGE_PATHS = ['/', '/captures', '/captures/x', '/no-such-page', '/apix', '/captures?view=blob', '/viewer', '/view-tokens', '/a/view/x'];
const OTHER_PATHS = ['/api', '/api/ingest', '/api/captures/x', '/view-token', '/view-token?project=blog&id=x&seq=1&event=e', '/_next/static/chunks/main-1a2b.js', '/_next/static/css/app.css', '/_next/image', '/netcapture-extension.zip', '/favicon.ico', '/a/b.txt'];
/** The snapshot viewer's, which set their own policy on every response (lib/view.ts): neither the proxy nor next.config.mjs may give them one. */
const VIEW_PATHS = ['/view', '/view/', '/view/x', '/view/a.b/s/0f', '/view/a.b/b/0f.css', '/view/a.b/w/https/blog.example.com/a.css%3Fv=1', '/view/a.b/w/https/blog.example.com/i.svg', '/view/a.b/w/https/h/x?view=blob'];
/** Of OTHER_PATHS, those with a blob's policy, and those with the other. */
const BLOB_PATHS = ['/api/captures/x?project=p&view=blob&digest=sha256:0', '/api/ingest?view=blob'];
const NOT_BLOB_PATHS = ['/api/captures/x?view=index', '/api/captures/x?view=blobs', '/api/captures/x?view=blob&view=index'];
/**
 * Whether `paths` each get a policy from exactly one of `proxy` and `config`,
 * the matchers of each, as `page` says: the proxy's for a page, and which of
 * the config's, `policy`. A config matcher is { re, has, missing, policy }:
 * its source, and the view=blob its query has, or is missing, as Next.js
 * reads a query, by its last value of a key.
 */
function onePolicy(paths, page, { proxy, config }, policy = STATIC_CSP) {
  for (const path of paths) {
    const url = new URL(path, 'http://x');
    const blob = url.searchParams.getAll('view').at(-1) === 'blob';
    const fromProxy = proxy.some((re) => re.test(url.pathname));
    const matched = config.filter((m) => m.re.test(url.pathname) && (!m.has || blob) && (!m.missing || !blob));
    assert.deepEqual(
      { path, fromProxy, fromConfig: matched.map((m) => m.policy) },
      { path, fromProxy: page, fromConfig: page ? [] : [policy] },
    );
  }
}
/** Whether `paths` each get no policy from either, the matchers of each as onePolicy() takes them. */
function noPolicy(paths, { proxy, config }) {
  for (const path of paths) {
    const url = new URL(path, 'http://x');
    const blob = url.searchParams.getAll('view').at(-1) === 'blob';
    const fromProxy = proxy.some((re) => re.test(url.pathname));
    const matched = config.filter((m) => m.re.test(url.pathname) && (!m.has || blob) && (!m.missing || !blob));
    assert.deepEqual({ path, fromProxy, fromConfig: matched.map((m) => m.policy) }, { path, fromProxy: false, fromConfig: [] });
  }
}
const toRegExp = (source) => pathToRegexp(source, [], { delimiter: '/', sensitive: false, strict: false });
const configMatchers = (list, re) =>
  list.filter((rule) => csp(rule).length).map((rule) => ({ re: re(rule), has: blobQuery(rule.has), missing: blobQuery(rule.missing), policy: csp(rule)[0].value }));
check('a page gets its policy from the proxy alone, and any other response from next.config.mjs alone, by their sources and queries', () => {
  const matchers = { proxy: proxyConfig.matcher.map(toRegExp), config: configMatchers(rules, (rule) => toRegExp(rule.source)) };
  onePolicy(PAGE_PATHS, true, matchers);
  onePolicy([...OTHER_PATHS, ...NOT_BLOB_PATHS], false, matchers);
  onePolicy(BLOB_PATHS, false, matchers, BLOB_CSP);
});
check("the snapshot viewer's routes get a policy from neither, as they set their own", () =>
  noPolicy(VIEW_PATHS, { proxy: proxyConfig.matcher.map(toRegExp), config: configMatchers(rules, (rule) => toRegExp(rule.source)) }));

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
    // What a platform routes by: the build's headers and the proxy's matchers.
    const built = JSON.parse(await readFile(join(REPO, '.next', 'routes-manifest.json'), 'utf8'));
    const functions = JSON.parse(await readFile(join(REPO, '.next', 'server', 'functions-config-manifest.json'), 'utf8'));
    check('and by what the build gives a platform to route with', () => {
      const proxyMatchers = Object.values(functions.functions).flatMap((fn) => fn.matchers ?? []);
      assert.ok(proxyMatchers.length > 0, JSON.stringify(functions));
      const matchers = {
        proxy: proxyMatchers.map((m) => new RegExp(m.regexp)),
        config: configMatchers(built.headers, (rule) => new RegExp(rule.regex)),
      };
      onePolicy(PAGE_PATHS, true, matchers);
      onePolicy([...OTHER_PATHS, ...NOT_BLOB_PATHS], false, matchers);
      onePolicy(BLOB_PATHS, false, matchers, BLOB_CSP);
      noPolicy(VIEW_PATHS, matchers);
    });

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
      get('/view-token?project=blog&id=x&seq=1&event=e'),
      get('/api/captures/none?view=index', { headers: { 'x-netcapture-secret': SECRET } }),
      get('/netcapture-extension.zip'),
      ...(asset ? [get(asset)] : []),
    ]);
    const viewed = await Promise.all(['/view', '/view/x', '/view/a.b/s/0f', '/view/a.b/w/https/blog.example.com/a.css%3Fv=1'].map((path) => get(path)));
    check("every path under /view has the viewer's policy of a refusal alone, a sandbox, never a page's or the API's", () => {
      for (const { path, res } of viewed) {
        assert.equal(res.status, 403, path);
        assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'; form-action 'none'; base-uri 'none'", path);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
      }
    });
    check("the API, the snapshot viewer's token, the extension's download and Next.js's scripts have the policy that lets nothing run", () => {
      assert.ok(asset, 'no script of /_next/static on /captures');
      for (const { path, res } of others) assert.equal(res.headers.get('content-security-policy'), STATIC_CSP, `${path} ${res.status}`);
    });
    const blobs = await Promise.all(
      ['/api/captures/none?view=blob&digest=sha256:0', '/api/captures/none?view=index&view=blob'].map((path) => get(path, { headers: { 'x-netcapture-secret': SECRET } })),
    );
    check("and the API's answer to view=blob that policy in a sandbox, alone", () => {
      for (const { path, res } of blobs) assert.equal(res.headers.get('content-security-policy'), BLOB_CSP, `${path} ${res.status}`);
    });
    check('every response says nosniff once, and sends no Referer', () => {
      for (const { path, res } of [...pages, ...others, ...blobs]) {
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
