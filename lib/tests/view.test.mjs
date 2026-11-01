// The snapshot viewer's routes (lib/view.ts, design 10.3), what each one
// serves of the one snapshot event its token names and with what headers,
// against a store of the test's own, then the application's routes as
// built, when it is (`npm run build`).
//
//   node lib/tests/view.test.mjs
//
// A token reads its event's documents, its parts, which are stylesheets and
// images, and the stylesheets, images, fonts and media of its resource map,
// and nothing else: not a resource of another type, as an API body, a
// document or a script its map names, not a blob another event names, nor
// any other path. An expired token, one altered and one another secret
// made are refused, so that rotating the secret revokes every token. Every
// response has the viewer's headers, a sandbox among them. The first
// request for a token reads its event's one events file; the others read
// it from memory, for a minute, and a capture deleted is read no more.
// Against the built application: the same, through
// Next.js, which must hand the route the path as it was sent, with the
// %3F of the resource layout, and give it no other policy, and which
// redirects a path with // or a last /, where the resource is found too.
//
// The TypeScript runs as it is, as in storage.test.mjs, which says why this
// needs Node.js 22.18.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import nodeModule from 'node:module';
import { Readable } from 'node:stream';

if (typeof nodeModule.registerHooks !== 'function' || !process.features.typescript) {
  console.error(`view: this test needs Node.js 22.18 or later, with type stripping on, as it is by default; this is ${process.version}`);
  process.exit(1);
}
nodeModule.registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: 'data:text/javascript,', shortCircuit: true };
    if (specifier === '@vercel/blob') return { url: new URL('./fake-blob.mjs', import.meta.url).href, shortCircuit: true };
    const bare = /^\.\.?\//.test(specifier) && !/\.[cm]?[jt]sx?$/.test(specifier);
    const resolved = next(bare && context.parentURL?.endsWith('.ts') ? `${specifier}.ts` : specifier, context);
    return resolved.url.endsWith('.ts') ? { ...resolved, format: 'module-typescript' } : resolved;
  },
});

const view = await import('../view.ts');
const { makeViewToken } = await import('../view-token.ts');
const { StorageBusy } = await import('../storage/shared.ts');
const { pageCsp, viewCsp, viewOriginOf } = await import('../security-headers.mjs');
const { resourcePath } = await import('../../cli/lib/snapshot-folder.mjs');
const { applicationBuilt, startApplication } = await import('../../reference-server/tests/helpers.mjs');

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the responses before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SECRET = 'view-test-secret-5b1e';
const PROJECT = 'blog';
const CAPTURE = '20261029-120000-blog-admin';
const ORIGIN = 'https://netcapture.example.com';

/** The bytes of everything the capture stores, by name, and their digests. */
const B = {
  top: `<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=https://evil.example.com/"><link rel=stylesheet href="../w/https/blog.example.com/assets/app.css%3Fv=3"><link rel=stylesheet href="../b/PART.css"><a href="https://evil.example.com/live">live</a><a data-nc-href="https://blog.example.com/a">moved</a><iframe src="../s/FRAME"></iframe><p>Spring update</p>`,
  frame: '<!DOCTYPE html><meta charset="utf-8"><p>Card frame</p>',
  part: '.hoisted { background: url("../w/https/cdn.example.com/img/hero.png") }',
  canvas: Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4]),
  css: '@import "theme.css"; .a { background: url(../img/logo.png) } @font-face { src: url(/fonts/inter.woff2) }',
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7]),
  svg: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><a href="https://evil.example.com/svg"><text>live</text></a></svg>',
  font: Buffer.from('wOF2-font-bytes'),
  untyped: Buffer.from('a font with no type'),
  video: Buffer.from('a video of a page'),
  audio: Buffer.from('a sound of a page'),
  api: '{"token":"api-body","items":[1,2]}',
  page: '<!DOCTYPE html><p>another document</p>',
  script: 'window.pwned = 1',
  other: '<!DOCTYPE html><p>another snapshot</p>',
  otherPart: '.other { color: red }',
};
const bytes = Object.fromEntries(Object.entries(B).map(([k, v]) => [k, Buffer.isBuffer(v) ? v : Buffer.from(v)]));
// The top document names its part and frame by their digests, as the worker stitches them.
const hexOf = {};
hexOf.frame = sha(bytes.frame);
hexOf.part = sha(bytes.part);
bytes.top = Buffer.from(B.top.replace('PART', hexOf.part).replace('FRAME', hexOf.frame));
for (const [k, v] of Object.entries(bytes)) hexOf[k] = sha(v);
const ref = (name, mimeType, extra = {}) => ({ mimeType, ...extra, _blob: { digest: `sha256:${hexOf[name]}`, bytes: bytes[name].length } });

const EVENT = {
  id: 'q7m2xa.33',
  kind: 'snapshot',
  t: 1789208122110.4,
  tab: 3,
  top: true,
  url: 'https://blog.example.com/admin/posts/42',
  reason: 'load',
  title: 'Spring update',
  detail: {
    viewport: { w: 1280, h: 800, dpr: 2, x: 0, y: 0 },
    doc: ref('top', 'text/html'),
    frames: [{ path: [0], url: 'https://pay.example.com/card', doc: ref('frame', 'text/html') }],
    parts: [ref('part', 'text/css'), ref('canvas', 'image/webp', { encoding: 'base64' }), ref('svg', 'image/svg+xml'), ref('page', 'text/html')],
    resources: [
      { url: 'https://blog.example.com/assets/app.css?v=3', final: 'https://cdn.example.com/moved/css/app.css', ...ref('css', 'text/css') },
      { url: 'https://cdn.example.com/img/hero.png', ...ref('png', 'image/png') },
      { url: 'https://cdn.example.com/img/logo.svg', ...ref('svg', 'image/svg+xml') },
      { url: 'https://cdn.example.com/img/page.xml', ...ref('svg', 'image/x-page+xml') },
      { url: 'https://blog.example.com/fonts/inter.woff2', ...ref('font', 'font/woff2') },
      { url: 'https://blog.example.com/fonts/untyped', ...ref('untyped', 'application/octet-stream') },
      { url: 'https://cdn.example.com/media/clip.webm', ...ref('video', 'video/webm') },
      { url: 'https://cdn.example.com/media/tone.mp3', ...ref('audio', 'audio/mpeg') },
      { url: 'https://blog.example.com/api/posts?id=42', ...ref('api', 'application/json') },
      { url: 'https://blog.example.com/other-page', ...ref('page', 'text/html') },
      { url: 'https://blog.example.com/app.js', ...ref('script', 'text/javascript') },
      { url: 'https://blog.example.com/notes.txt', ...ref('api', 'text/plain') },
    ],
  },
};
const OTHER_EVENT = { id: 'q7m2xa.40', kind: 'snapshot', t: 1789208130000, tab: 3, top: true, url: 'https://blog.example.com/x', detail: { doc: ref('other', 'text/html'), parts: [ref('otherPart', 'text/css')] } };
const SEQS = new Map([[4, [{ id: 'q7m2xa.32', kind: 'click', t: 1 }, EVENT, { id: 'q7m2xa.34', kind: 'screenshot', t: 2 }]], [5, [OTHER_EVENT]]]);

/** A store of the capture: its events by seq and its blobs, and what was read of it. */
function fakeStore({ busy = false } = {}) {
  const reads = { events: [], blobs: [] };
  const blobs = new Map(Object.entries(bytes).map(([k, v]) => [`sha256:${hexOf[k]}`, v]));
  return {
    reads,
    async readSeqEvents(project, id, seq) {
      reads.events.push(`${project}/${id}/${seq}`);
      if (busy) throw new StorageBusy(7);
      return project === PROJECT && id === CAPTURE ? (SEQS.get(seq) ?? null) : null;
    },
    async readBlob(project, digest) {
      reads.blobs.push(digest);
      if (project !== PROJECT || !blobs.has(digest)) return null;
      return Readable.from([blobs.get(digest)]);
    },
  };
}

const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);
const tokenFor = (event = EVENT.id, seq = 4, { secret = SECRET, now = NOW } = {}) => makeViewToken({ project: PROJECT, id: CAPTURE, seq, event }, secret, now).token;
const TOKEN = tokenFor();
/** GET `path` of the viewer, as `host` reaches it. */
const get = async (store, path, { secret = SECRET, now = NOW, serves = true, headers = { host: 'netcapture.example.com', 'x-forwarded-proto': 'https' } } = {}) => {
  const res = await view.viewResponse(new Request(`http://127.0.0.1:3000${path}`, { headers }), { store, secret, serves, now });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
};
const at = (token, rest) => `/view/${token}/${rest}`;

// --- what an event makes viewable --------------------------------------------------
const able = view.viewableOf(EVENT);
check("an event's documents, its stylesheet and image parts, and its map's stylesheets, images, fonts, media and untyped bodies are viewable, and nothing else", () => {
  assert.deepEqual([...able.docs.keys()], [hexOf.top, hexOf.frame]);
  assert.deepEqual([...able.parts].map(([k, v]) => [k, v.type]), [[hexOf.part, 'text/css; charset=utf-8'], [hexOf.canvas, 'image/webp'], [hexOf.svg, 'image/svg+xml']]);
  assert.deepEqual([...able.resources.values()].map((r) => r.type), ['text/css; charset=utf-8', 'image/png', 'image/svg+xml', 'image/x-page+xml', 'font/woff2', 'application/octet-stream', 'video/webm', 'audio/mpeg']);
  assert.deepEqual(able.frames.map((f) => [f.path, f.url, f.hex]), [[[], EVENT.url, hexOf.top], [[0], 'https://pay.example.com/card', hexOf.frame]]);
  assert.deepEqual(able.viewport, { w: 1280, h: 800 });
});
check('a type is served as its essence, a stylesheet as UTF-8, one that says nothing as bytes, and a document, a script, JSON or text not at all', () => {
  assert.equal(view.resourceType('image/svg+xml'), 'image/svg+xml');
  assert.equal(view.resourceType('Font/WOFF2; foo=bar'), 'font/woff2');
  assert.equal(view.resourceType('video/mp4; codecs="avc1"'), 'video/mp4');
  assert.equal(view.resourceType('audio/ogg'), 'audio/ogg');
  assert.equal(view.resourceType(''), 'application/octet-stream');
  for (const type of ['text/html', 'application/xhtml+xml', 'text/javascript', 'application/javascript', 'application/json', 'text/plain', 'application/xml', 'image/png\r\nX-Evil: 1', 'image/']) assert.equal(view.resourceType(type), null, type);
});
check('what is not a snapshot, or names no top document, is not viewable', () => {
  assert.equal(view.viewableOf({ ...EVENT, kind: 'screenshot' }), null);
  assert.equal(view.viewableOf({ ...EVENT, detail: { ...EVENT.detail, doc: null } }), null);
  assert.equal(view.viewableOf(null), null);
});
check('a request names a document by s/<hex>, a part by b/<hex>.<ext>, a resource by its path of the layout, its query after %3F or as a real one', () => {
  assert.equal(view.viewTarget(able, `s/${hexOf.frame}`)?.digest, `sha256:${hexOf.frame}`);
  assert.equal(view.viewTarget(able, `b/${hexOf.part}.css`)?.digest, `sha256:${hexOf.part}`);
  assert.equal(view.viewTarget(able, 'w/https/blog.example.com/assets/app.css%3Fv=3')?.digest, `sha256:${hexOf.css}`);
  assert.equal(view.viewTarget(able, 'w/https/blog.example.com/assets/app.css', '?v=3')?.digest, `sha256:${hexOf.css}`);
  assert.equal(view.viewTarget(able, 'w/https/blog.example.com/assets/app.css')?.digest, undefined);
  for (const rest of [`s/${hexOf.other}`, `b/${hexOf.otherPart}.css`, `b/${hexOf.page}.html`, `s/${hexOf.css}`, `w/https/blog.example.com/api/posts%3Fid=42`, 'w/https/blog.example.com/app.js', `s/${hexOf.top.toUpperCase()}`, `x/${hexOf.top}`, 'w/../s/x']) {
    assert.equal(view.viewTarget(able, rest), null, rest);
  }
});
// What Next.js does to a path before the route sees it: repeated slashes
// collapsed and a last slash taken off, each by a redirect. So a query that
// holds a URL, which the layout folds into the path, loses a slash on its way.
const FOLDED = [
  ['https://cdn.example.com//img/double.png', 'w/https/cdn.example.com//img/double.png', 'w/https/cdn.example.com/img/double.png'],
  ['https://cdn.example.com/dir/', 'w/https/cdn.example.com/dir/', 'w/https/cdn.example.com/dir'],
  ['https://cdn.example.com/', 'w/https/cdn.example.com/', 'w/https/cdn.example.com'],
  ['https://cdn.example.com/img/p.png?u=http://x.example.com/y', 'w/https/cdn.example.com/img/p.png%3Fu=http://x.example.com/y', 'w/https/cdn.example.com/img/p.png%3Fu=http:/x.example.com/y'],
  ['https://cdn.example.com/img/end.png?x=/', 'w/https/cdn.example.com/img/end.png%3Fx=/', 'w/https/cdn.example.com/img/end.png%3Fx='],
  ['https://cdn.example.com/proxy?u=https://other.example.com/x.png', 'w/https/cdn.example.com/proxy%3Fu=https://other.example.com/x.png', 'w/https/cdn.example.com/proxy%3Fu=https:/other.example.com/x.png'],
];
const FOLDED_EVENT = { id: 'q7m2xa.60', kind: 'snapshot', t: 1, tab: 3, top: true, url: 'https://blog.example.com/', detail: { doc: ref('frame', 'text/html'), resources: FOLDED.map(([url]) => ({ url, ...ref('png', 'image/png') })) } };
check('a resource is found by the path a request names, and by the one Next.js redirects it to, with a slash less', () => {
  const folded = view.viewableOf(FOLDED_EVENT);
  assert.equal(folded.resources.size, FOLDED.length);
  for (const [url, written, redirected] of FOLDED) {
    assert.equal(view.viewTarget(folded, written)?.digest, `sha256:${hexOf.png}`, written);
    assert.equal(view.viewTarget(folded, redirected)?.digest, `sha256:${hexOf.png}`, redirected);
    assert.equal(`w/${resourcePath(url).slice('../w/'.length)}`, written);
  }
});

// --- the responses -------------------------------------------------------------------
{
  view.forgetViewables();
  const store = fakeStore();
  const top = await get(store, at(TOKEN, `s/${hexOf.top}`));
  const frame = await get(store, at(TOKEN, `s/${hexOf.frame}`));
  const part = await get(store, at(TOKEN, `b/${hexOf.part}.css`));
  const canvas = await get(store, at(TOKEN, `b/${hexOf.canvas}.webp`));
  const css = await get(store, at(TOKEN, 'w/https/blog.example.com/assets/app.css%3Fv=3'));
  const png = await get(store, at(TOKEN, 'w/https/cdn.example.com/img/hero.png'));
  const font = await get(store, at(TOKEN, 'w/https/blog.example.com/fonts/inter.woff2'));
  const untyped = await get(store, at(TOKEN, 'w/https/blog.example.com/fonts/untyped'));
  const video = await get(store, at(TOKEN, 'w/https/cdn.example.com/media/clip.webm'));
  const audio = await get(store, at(TOKEN, 'w/https/cdn.example.com/media/tone.mp3'));
  const policy = viewCsp({ origin: ORIGIN, token: TOKEN });
  const VIEW_HEADERS = {
    'content-security-policy': policy,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'access-control-allow-origin': '*',
    'x-dns-prefetch-control': 'off',
    'cache-control': 'private, max-age=900, immutable',
  };
  const headersOf = (res) => Object.fromEntries(Object.keys(VIEW_HEADERS).map((k) => [k, res.headers.get(k)]));
  check("a token's documents, parts and resources are served, each with the viewer's headers and its type", () => {
    for (const [res, type] of [[top, 'text/html; charset=utf-8'], [frame, 'text/html; charset=utf-8'], [part, 'text/css; charset=utf-8'], [canvas, 'image/webp'], [css, 'text/css; charset=utf-8'], [png, 'image/png'], [font, 'font/woff2'], [untyped, 'application/octet-stream'], [video, 'video/webm'], [audio, 'audio/mpeg']]) {
      assert.equal(res.status, 200);
      assert.deepEqual(headersOf(res), VIEW_HEADERS);
      assert.equal(res.headers.get('content-type'), type);
    }
  });
  const svg = await get(store, at(TOKEN, 'w/https/cdn.example.com/img/logo.svg'));
  const xmlImage = await get(store, at(TOKEN, 'w/https/cdn.example.com/img/page.xml'));
  const svgPart = await get(store, at(TOKEN, `b/${hexOf.svg}.svg`));
  check('only a document is shown when opened by itself: the rest, an image that is a document with links among it, is saved', () => {
    for (const res of [top, frame]) assert.equal(res.headers.get('content-disposition'), null);
    for (const res of [part, canvas, css, png, font, untyped, video, audio, svg, xmlImage, svgPart]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-disposition'), 'attachment');
    }
  });
  check("the viewer's policy is a sandbox that loads only the token's own paths on the origin it was reached at, and data: images and fonts, with no frame-ancestors", () => {
    const base = `${ORIGIN}/view/${TOKEN}/`;
    assert.equal(policy, `sandbox; default-src 'none'; img-src ${base} data:; style-src ${base} 'unsafe-inline'; font-src ${base} data:; media-src ${base}; frame-src ${base}; form-action 'none'; base-uri 'none'`);
    assert.ok(!policy.includes('frame-ancestors') && !policy.includes('script-src'));
  });
  check('a document is served without its <meta http-equiv> and without a live link, and the rest of it as stored', () => {
    const html = top.body.toString();
    assert.ok(!/http-equiv/i.test(html) && !/<a href=/.test(html), html);
    assert.ok(html.includes('data-nc-live-href="https://evil.example.com/live"') && html.includes('data-nc-href="https://blog.example.com/a"') && html.includes(`<iframe src="../s/${hexOf.frame}">`));
    assert.equal(frame.body.toString(), B.frame);
  });
  check("a stylesheet of the map names what it loads in the layout under the token's path, resolved where it was served from", () =>
    assert.equal(
      css.body.toString(),
      `@import "/view/${TOKEN}/w/https/cdn.example.com/moved/css/theme.css"; .a { background: url("/view/${TOKEN}/w/https/cdn.example.com/moved/img/logo.png") } @font-face { src: url("/view/${TOKEN}/w/https/cdn.example.com/fonts/inter.woff2") }`,
    ));
  check('a part, an image, a font, a media file and an untyped body are their bytes as stored', () => {
    assert.equal(part.body.toString(), B.part);
    assert.deepEqual([canvas.body, png.body, font.body, untyped.body, video.body, audio.body], [bytes.canvas, bytes.png, bytes.font, bytes.untyped, bytes.video, bytes.audio]);
  });
  check("the first request reads the event's one events file, and the others read it from this instance's memory", () => {
    assert.deepEqual(store.reads.events, [`${PROJECT}/${CAPTURE}/4`]);
    assert.equal(store.reads.blobs.length, 13);
  });

  // What the token does not name.
  const refused = await Promise.all(
    [
      `w/https/blog.example.com/api/posts%3Fid=42`,
      'w/https/blog.example.com/api/posts?id=42',
      'w/https/blog.example.com/other-page',
      'w/https/blog.example.com/app.js',
      'w/https/blog.example.com/notes.txt',
      `s/${hexOf.other}`,
      `b/${hexOf.otherPart}.css`,
      `s/${hexOf.api}`,
      `b/${hexOf.page}.html`,
      `w/https/blog.example.com/assets/app.css`,
      'w/https/evil.example.com/x.png',
      `s/${hexOf.top}/x`,
      'index.html',
      '',
    ].map(async (rest) => [rest, await get(store, at(TOKEN, rest))]),
  );
  check("a token reads no API body, document or script its map names, nor text, nor what another event names, nor any other path: each is 404, with the viewer's headers", () => {
    for (const [rest, res] of refused) {
      assert.equal(res.status, rest === '' ? 403 : 404, `${rest}: ${res.status}`);
      if (rest !== '') assert.equal(res.headers.get('content-security-policy'), policy, rest);
      assert.equal(res.headers.get('cache-control'), 'no-store', rest);
      for (const secret of [B.api, B.page, B.script, B.other, B.otherPart]) assert.ok(!res.body.toString().includes(secret), rest);
    }
    // Not even read: what a token does not name is never fetched from the store.
    assert.ok(!store.reads.blobs.some((d) => [hexOf.api, hexOf.page, hexOf.script, hexOf.other, hexOf.otherPart].includes(d.slice(7))));
  });
  const otherToken = tokenFor(OTHER_EVENT.id, 5);
  const otherDoc = await get(store, at(otherToken, `s/${hexOf.other}`));
  const crossed = await get(store, at(otherToken, `s/${hexOf.top}`));
  check("another event's token reads its own documents, and not this one's", () => {
    assert.equal(otherDoc.status, 200);
    assert.equal(otherDoc.body.toString(), B.other);
    assert.equal(crossed.status, 404);
  });

  // Tokens that are not good.
  const expired = await get(store, at(TOKEN, `s/${hexOf.top}`), { now: NOW + 15 * 60_000 });
  const justBefore = await get(store, at(TOKEN, `s/${hexOf.top}`), { now: NOW + 15 * 60_000 - 1000 });
  const altered = await get(store, at(`${TOKEN.slice(0, -2)}${TOKEN.at(-2) === 'A' ? 'B' : 'A'}${TOKEN.at(-1)}`, `s/${hexOf.top}`));
  const forgedEvent = await get(store, at(`${Buffer.from(`${PROJECT}|${CAPTURE}|5|${OTHER_EVENT.id}|${Math.floor(NOW / 1000) + 900}`).toString('base64url')}.${TOKEN.split('.')[1]}`, `s/${hexOf.other}`));
  const rotated = await get(store, at(TOKEN, `s/${hexOf.top}`), { secret: `${SECRET}-rotated` });
  const unset = await get(store, at(TOKEN, `s/${hexOf.top}`), { secret: '' });
  const afterRotation = await get(store, at(tokenFor(EVENT.id, 4, { secret: `${SECRET}-rotated` }), `s/${hexOf.top}`), { secret: `${SECRET}-rotated` });
  check('an expired token, one altered, one whose payload names another event under this one\'s MAC, and one another secret made are refused, 403, and nothing is read', () => {
    assert.equal(justBefore.status, 200);
    for (const [name, res] of Object.entries({ expired, altered, forgedEvent, rotated, unset })) {
      assert.equal(res.status, 403, name);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.match(res.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
      assert.ok(!res.body.toString().includes('Spring update') && !res.body.toString().includes('another snapshot'));
    }
  });
  check('rotating the secret revokes every token made before it, and tokens made after it are good', () => assert.equal(afterRotation.status, 200));
  const off = await get(store, at(TOKEN, `s/${hexOf.top}`), { serves: false });
  check('a server that does not serve snapshots now answers a good token with 404', () => assert.equal(off.status, 404));
  const noSuch = await get(store, at(tokenFor('q7m2xa.99'), `s/${hexOf.top}`));
  const notSnapshot = await get(store, at(tokenFor('q7m2xa.34'), `s/${hexOf.top}`));
  check('a token for an event the capture has not got, or that is no snapshot, reads nothing', () => {
    assert.equal(noSuch.status, 404);
    assert.equal(notSnapshot.status, 404);
  });
  view.forgetViewables();
  const busy = await get(fakeStore({ busy: true }), at(TOKEN, `s/${hexOf.top}`));
  check('a storage that is busy is answered 503 with Retry-After', () => {
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get('retry-after'), '7');
  });
}

// A sheet too large to rewrite is served as stored: the policy blocks what it names.
{
  const fitting = Buffer.from(`a{b:url(c.png)}${' '.repeat(view.LAYOUT_SHEET_BYTES - 15)}`);
  const over = Buffer.concat([fitting, Buffer.from(' ')]);
  const sheets = { fitting, over };
  const ofSheet = (name) => ({ url: `https://blog.example.com/${name}.css`, mimeType: 'text/css', _blob: { digest: `sha256:${sha(sheets[name])}`, bytes: sheets[name].length } });
  const event = { id: 'q7m2xa.50', kind: 'snapshot', t: 1, tab: 3, top: true, url: 'https://blog.example.com/', detail: { doc: ref('frame', 'text/html'), resources: [ofSheet('fitting'), ofSheet('over')] } };
  const token = tokenFor(event.id, 6);
  const store = fakeStore();
  const blob = store.readBlob;
  // Handed in pieces, as a store's stream is, so that a sheet is not read whole to learn its size.
  let handed = 0;
  store.readBlob = async (project, digest) => {
    const whole = Object.values(sheets).find((b) => `sha256:${sha(b)}` === digest);
    if (!whole) return blob(project, digest);
    const pieces = [];
    for (let at = 0; at < whole.length; at += 65_536) pieces.push(whole.subarray(at, at + 65_536));
    return Readable.from((function* () {
      for (const piece of pieces) {
        handed += 1;
        yield piece;
      }
    })());
  };
  store.readSeqEvents = async () => [event];
  view.forgetViewables();
  const rewritten = await get(store, at(token, 'w/https/blog.example.com/fitting.css'));
  const asStored = await get(store, at(token, 'w/https/blog.example.com/over.css'));
  check('a stylesheet up to the limit has its URLs in the layout, and one past it is served as stored, whole, with the same headers', () => {
    assert.ok(rewritten.body.toString().startsWith(`a{b:url("/view/${token}/w/https/blog.example.com/c.png")}`));
    assert.equal(asStored.status, 200);
    assert.deepEqual(asStored.body, over);
    assert.equal(asStored.headers.get('content-type'), 'text/css; charset=utf-8');
    assert.equal(asStored.headers.get('cache-control'), rewritten.headers.get('cache-control'));
    assert.equal(asStored.headers.get('content-security-policy'), rewritten.headers.get('content-security-policy'));
    assert.ok(handed > 2);
  });
}

// A capture deleted: its events file is gone, and with it what a token reads.
{
  const store = fakeStore();
  const read = store.readSeqEvents;
  let gone = false;
  store.readSeqEvents = async (...args) => {
    const list = await read(...args);
    return gone ? null : list;
  };
  const doc = at(TOKEN, `s/${hexOf.top}`);
  const png = at(TOKEN, 'w/https/cdn.example.com/img/hero.png');
  view.forgetViewables();
  await get(store, doc);
  gone = true;
  view.forgetCapture(PROJECT, CAPTURE);
  const afterDelete = await get(store, doc);
  const resourceAfter = await get(store, png);
  // Deleted through another instance, which has no way to say so to this one.
  gone = false;
  view.forgetViewables();
  await get(store, doc);
  gone = true;
  const stillRead = await get(store, doc, { now: NOW + view.VIEWABLE_KEPT_MS - 1 });
  const resourceRead = await get(store, png, { now: NOW + view.VIEWABLE_KEPT_MS - 1 });
  const readAgain = await get(store, doc, { now: NOW + view.VIEWABLE_KEPT_MS });
  const resourceAgain = await get(store, png, { now: NOW + view.VIEWABLE_KEPT_MS });
  check('a token reads nothing of a capture this instance deleted, at once, and not its documents or resources', () => {
    assert.equal(afterDelete.status, 404);
    assert.equal(resourceAfter.status, 404);
    assert.ok(!afterDelete.body.toString().includes('Spring update'));
  });
  check('and nothing of one another instance deleted, once what this one read is a minute old', () => {
    assert.deepEqual([stillRead.status, resourceRead.status], [200, 200]);
    assert.deepEqual([readAgain.status, resourceAgain.status], [404, 404]);
  });
  // A page's requests at once share one read, as one page can ask for hundreds.
  view.forgetViewables();
  gone = false;
  const before = store.reads.events.length;
  const together = await Promise.all([doc, png, doc, png].map((path) => get(store, path)));
  check('what one page asks for at once shares one read of the events file', () => {
    assert.ok(together.every((res) => res.status === 200));
    assert.equal(store.reads.events.length - before, 1);
  });
  view.forgetViewables();
  const failing = fakeStore();
  const good = failing.readSeqEvents;
  let fails = true;
  failing.readSeqEvents = async (...args) => {
    if (fails) throw new Error('read failed');
    return good(...args);
  };
  const quiet = console.error;
  console.error = () => {};
  const failed = await get(failing, doc);
  console.error = quiet;
  fails = false;
  const recovered = await get(failing, doc);
  check('a read that failed is not kept: it answers 502, and the next one reads', () => assert.deepEqual([failed.status, recovered.status], [502, 200]));
}

// --- the origin a policy names ---------------------------------------------------------
check('the policy names the origin the request reached, through a proxy by its forwarded host and scheme, and a request that names none is refused', () => {
  const origin = (headers, url = 'http://127.0.0.1:3000/view/t/s/x') => view.requestOrigin(new Request(url, { headers }));
  assert.equal(origin({ host: '127.0.0.1:3000' }), 'http://127.0.0.1:3000');
  assert.equal(origin({ host: 'NetCapture.Example.com', 'x-forwarded-proto': 'https' }), 'https://netcapture.example.com');
  assert.equal(origin({ host: 'internal:3000', 'x-forwarded-host': 'view.example.com', 'x-forwarded-proto': 'https,http' }), 'https://view.example.com');
  assert.equal(origin({ host: 'netcapture.example.com:443', 'x-forwarded-proto': 'https' }), 'https://netcapture.example.com');
  for (const host of ['evil.example.com/x', "evil.example.com; script-src *", 'a b']) assert.equal(origin({ host }), null, host);
});
{
  view.forgetViewables();
  const res = await get(fakeStore(), at(TOKEN, `s/${hexOf.top}`), { headers: { host: 'evil.example.com/x' } });
  check('and a request whose Host is no host is refused, 400', () => assert.equal(res.status, 400));
}

// --- GET /view-token ---------------------------------------------------------------------
{
  view.forgetViewables();
  const store = fakeStore();
  const ask = async (query, { authorized = true, serves = true, viewOrigin = null, secret = SECRET } = {}) => {
    const res = await view.viewTokenResponse(new Request(`http://127.0.0.1:3000/view-token?${query}`), { store, secret, serves, authorized, viewOrigin, now: NOW });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const q = (extra = {}) => new URLSearchParams({ project: PROJECT, id: CAPTURE, seq: '4', event: EVENT.id, ...extra }).toString();
  const given = await ask(q());
  const onOrigin = await ask(q(), { viewOrigin: 'https://view.example.com' });
  // What /view-token read is what the frame's first request reads, on the same instance.
  view.forgetViewables();
  const eventsBefore = store.reads.events.length;
  const asked = await ask(q());
  const opened = await Promise.all(asked.body.frames.map((frame) => get(store, new URL(frame.src, ORIGIN).pathname)));
  const resource = await get(store, `${asked.body.base}w/https/cdn.example.com/img/hero.png`);
  check("a view reads the event's events file once: the token's read serves what the frame then asks for", () => {
    assert.ok(opened.every((res) => res.status === 200) && resource.status === 200);
    assert.equal(store.reads.events.length - eventsBefore, 1);
  });
  const askedAgain = store.reads.events.length;
  await ask(q());
  check('and a token asked for again reads it again, so that none is given for what has gone', () => assert.equal(store.reads.events.length - askedAgain, 1));
  check('with the secret, it gives a token for the snapshot, when it expires, where its URLs begin, the frames to show and the viewport', () => {
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.equal(given.body.token, TOKEN);
    assert.equal(given.body.expires, new Date(NOW + 900_000).toISOString());
    assert.equal(given.body.base, `/view/${TOKEN}/`);
    assert.deepEqual(given.body.frames, [
      { path: [], url: EVENT.url, src: `/view/${TOKEN}/s/${hexOf.top}` },
      { path: [0], url: 'https://pay.example.com/card', src: `/view/${TOKEN}/s/${hexOf.frame}` },
    ]);
    assert.deepEqual(given.body.viewport, { w: 1280, h: 800 });
    assert.equal(given.headers.get('cache-control'), 'no-store');
  });
  check('on the view origin when NETCAPTURE_VIEW_ORIGIN sets one', () => {
    assert.equal(onOrigin.body.base, `https://view.example.com/view/${TOKEN}/`);
    assert.equal(onOrigin.body.frames[0].src, `https://view.example.com/view/${TOKEN}/s/${hexOf.top}`);
  });
  const answers = {
    unauthorized: await ask(q(), { authorized: false }),
    noSecret: await ask(q(), { secret: '' }),
    notServed: await ask(q(), { serves: false }),
    badId: await ask(q({ id: '../x' })),
    badSeq: await ask(q({ seq: '0' })),
    badEvent: await ask(q({ event: '' })),
    noSuch: await ask(q({ event: 'q7m2xa.99' })),
    notSnapshot: await ask(q({ event: 'q7m2xa.34' })),
    otherSeq: await ask(q({ seq: '5' })),
    otherProject: await ask(q({ project: 'acme-shop' })),
  };
  check('without the secret it is 401; on a server that does not serve snapshots 404; for a name, seq or event id a route refuses 400; for a snapshot the seq has not got 404', () => {
    assert.deepEqual(Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, v.status])), {
      unauthorized: 401,
      noSecret: 401,
      notServed: 404,
      badId: 400,
      badSeq: 400,
      badEvent: 400,
      noSuch: 404,
      notSnapshot: 404,
      otherSeq: 404,
      otherProject: 404,
    });
    assert.ok(Object.values(answers).every((a) => !('token' in a.body)));
  });
}

// --- the policies -------------------------------------------------------------------------
check('NETCAPTURE_VIEW_ORIGIN is an http(s) origin, or ignored', () => {
  assert.equal(viewOriginOf('https://view.example.com'), 'https://view.example.com');
  assert.equal(viewOriginOf(' https://View.Example.com:8443/ '), 'https://view.example.com:8443');
  for (const raw of [undefined, '', 'view.example.com', 'https://view.example.com/view', 'https://view.example.com?x', 'https://u:p@view.example.com', 'javascript:alert(1)', "https://view.example.com; script-src *", 'ftp://view.example.com']) {
    assert.equal(viewOriginOf(raw), null, String(raw));
  }
});
check('a page frames the view origin besides its own server when one is set, and nothing else', () => {
  const nonce = 'q7m2xa0KZ9bFh3Lr1sT0wA==';
  assert.match(pageCsp({ nonce, viewOrigin: 'https://view.example.com' }), /(^|; )frame-src 'self' https:\/\/view\.example\.com(;|$)/);
  assert.match(pageCsp({ nonce }), /(^|; )frame-src 'self'(;|$)/);
  assert.throws(() => pageCsp({ nonce, viewOrigin: "https://x.example.com; script-src *" }), /view origin/);
});
check('the viewer policy is made only for an origin and a token, so that nothing else is written into it', () => {
  assert.throws(() => viewCsp({ origin: 'https://x.example.com/path', token: TOKEN }), /origin/);
  assert.throws(() => viewCsp({ origin: ORIGIN, token: `${TOKEN}; script-src *` }), /token/);
  assert.throws(() => viewCsp({ origin: ORIGIN, token: 'a/b.c' }), /token/);
});

// --- the built application ---------------------------------------------------------------
if (!applicationBuilt()) {
  results.push('  skip the built application: it is not built; `npm run build` first');
} else {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'netcapture-view-test-'));
  const env = { NETCAPTURE_FEATURES: 'policy,events,blobs', NETCAPTURE_DIR: dir };
  let app = await startApplication({ secret: SECRET, env });
  try {
    const post = async (body, captureId = CAPTURE) => {
      const res = await fetch(`${app.base}/api/ingest`, { method: 'POST', headers: { 'x-netcapture-secret': SECRET }, body: JSON.stringify({ project: PROJECT, captureId, ...body }) });
      assert.equal(res.status, 200, `${body.op}: ${res.status} ${await res.clone().text()}`);
      return res.json();
    };
    for (const [name, value] of Object.entries(bytes)) {
      const text = value.toString('utf8');
      const asText = Buffer.from(text, 'utf8').equals(value);
      await post({ op: 'blob', digest: `sha256:${hexOf[name]}`, bytes: value.length, ...(asText ? { text } : { data: value.toString('base64') }) });
    }
    await post({ op: 'start', label: 'view', startedAt: new Date(NOW).toISOString() });
    await post({ op: 'chunk', seq: 4, entries: [], pages: [], events: SEQS.get(4) });
    await post({ op: 'chunk', seq: 5, entries: [], pages: [], events: SEQS.get(5) });
    await post({ op: 'finish', entries: 0, chunks: 2 });
    const tokenRes = await fetch(`${app.base}/view-token?${new URLSearchParams({ project: PROJECT, id: CAPTURE, seq: '4', event: EVENT.id })}`, { headers: { 'x-netcapture-secret': SECRET } });
    const given = await tokenRes.json();
    const token = given.token;
    const origin = app.base;
    const fetchView = async (rest, init) => {
      const res = await fetch(`${app.base}/view/${token}/${rest}`, init);
      return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
    };
    const noToken = await fetch(`${app.base}/view-token?${new URLSearchParams({ project: PROJECT, id: CAPTURE, seq: '4', event: EVENT.id })}`);
    check('the application gives a token for a snapshot with the secret, and without it 401', () => {
      assert.equal(tokenRes.status, 200);
      assert.equal(given.base, `/view/${token}/`);
      assert.equal(given.frames.length, 2);
      assert.equal(noToken.status, 401);
    });
    const served = {
      top: await fetchView(`s/${hexOf.top}`),
      css: await fetchView('w/https/blog.example.com/assets/app.css%3Fv=3'),
      query: await fetchView('w/https/blog.example.com/assets/app.css?v=3'),
      png: await fetchView('w/https/cdn.example.com/img/hero.png'),
      part: await fetchView(`b/${hexOf.part}.css`),
    };
    check("and serves the token's documents, parts and resources through Next.js, the path as it was sent, its %3F or a real query", () => {
      for (const [name, res] of Object.entries(served)) assert.equal(res.status, 200, `${name}: ${res.status} ${res.body.toString().slice(0, 200)}`);
      assert.ok(served.top.body.toString().includes('<p>Spring update</p>'));
      assert.ok(served.css.body.toString().startsWith(`@import "/view/${token}/w/https/cdn.example.com/moved/css/theme.css"`));
      assert.deepEqual(served.query.body, served.css.body);
      assert.deepEqual(served.png.body, bytes.png);
    });
    check("each with the viewer's headers alone: its policy, which names the origin it was reached at, not a page's or the API's, once", () => {
      const policy = viewCsp({ origin, token });
      for (const [name, res] of Object.entries(served)) {
        assert.equal(res.headers.get('content-security-policy'), policy, name);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer', name);
        assert.equal(res.headers.get('access-control-allow-origin'), '*', name);
        assert.equal(res.headers.get('x-dns-prefetch-control'), 'off', name);
        assert.equal(res.headers.get('cache-control'), 'private, max-age=900, immutable', name);
      }
      assert.equal(served.top.headers.get('content-disposition'), null);
      assert.equal(served.png.headers.get('content-disposition'), 'attachment');
    });
    const refused = {
      api: await fetchView('w/https/blog.example.com/api/posts%3Fid=42'),
      script: await fetchView('w/https/blog.example.com/app.js'),
      other: await fetchView(`s/${hexOf.other}`),
      otherPart: await fetchView(`b/${hexOf.otherPart}.css`),
      bare: await fetch(`${app.base}/view`).then((r) => ({ status: r.status, headers: r.headers })),
      short: await fetch(`${app.base}/view/${token}`).then((r) => ({ status: r.status, headers: r.headers })),
      altered: await fetch(`${app.base}/view/${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}/s/${hexOf.top}`).then((r) => ({ status: r.status, headers: r.headers })),
    };
    check("what the token does not name is refused there too, and every path under /view is the viewer's, a page never", () => {
      assert.deepEqual(Object.fromEntries(Object.entries(refused).map(([k, v]) => [k, v.status])), { api: 404, script: 404, other: 404, otherPart: 404, bare: 403, short: 403, altered: 403 });
      for (const [name, res] of Object.entries(refused)) {
        assert.match(res.headers.get('content-security-policy') ?? '', /^sandbox; default-src 'none'/, name);
        assert.ok(!/nonce-/.test(res.headers.get('content-security-policy') ?? ''), name);
      }
    });

    // URLs Next.js does not hand the route as they were sent.
    await post({ op: 'chunk', seq: 6, entries: [], pages: [], events: [FOLDED_EVENT] }, `${CAPTURE}-folded`);
    const foldedQuery = new URLSearchParams({ project: PROJECT, id: `${CAPTURE}-folded`, seq: '6', event: FOLDED_EVENT.id });
    const folded = await (await fetch(`${app.base}/view-token?${foldedQuery}`, { headers: { 'x-netcapture-secret': SECRET } })).json();
    const foldedOf = async (rest, init) => {
      const res = await fetch(`${app.base}/view/${folded.token}/${rest}`, init);
      return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()), location: res.headers.get('location') };
    };
    const followed = await Promise.all(FOLDED.map(([, written]) => foldedOf(written)));
    const redirects = await Promise.all(FOLDED.map(([, written]) => foldedOf(written, { redirect: 'manual' })));
    const posted = await foldedOf(`s/${hexOf.frame}`, { method: 'POST' });
    const malformed = await foldedOf('w/https/cdn.example.com/100%.png');
    check('a resource whose path Next.js redirects is found where it sends a browser, with the headers of the viewer', () => {
      for (const [i, res] of followed.entries()) {
        assert.equal(res.status, 200, `${FOLDED[i][0]}: ${res.status}`);
        assert.deepEqual(res.body, bytes.png);
        assert.equal(res.headers.get('content-security-policy'), viewCsp({ origin, token: folded.token }));
      }
    });
    check("what Next.js answers itself, before the route, holds no snapshot: a redirect to a path of the token's, a method it refuses, a path it cannot read", () => {
      for (const [i, res] of redirects.entries()) {
        assert.equal(res.status, 308, FOLDED[i][0]);
        assert.ok(new URL(res.location, app.base).pathname.startsWith(`/view/${folded.token}/w/`), res.location);
        assert.ok(!res.body.includes(bytes.png), FOLDED[i][0]);
      }
      assert.equal(posted.status, 405);
      assert.equal(posted.body.length, 0);
      assert.ok(malformed.status >= 400 && !malformed.body.includes(bytes.png), `${malformed.status}`);
    });

    // A capture deleted, with a token that has read it.
    const DOOMED = `${CAPTURE}-doomed`;
    await post({ op: 'start', label: 'doomed', startedAt: new Date(NOW).toISOString() }, DOOMED);
    await post({ op: 'chunk', seq: 4, entries: [], pages: [], events: SEQS.get(4) }, DOOMED);
    await post({ op: 'finish', entries: 0, chunks: 1 }, DOOMED);
    const doomedQuery = new URLSearchParams({ project: PROJECT, id: DOOMED, seq: '4', event: EVENT.id });
    const doomed = await (await fetch(`${app.base}/view-token?${doomedQuery}`, { headers: { 'x-netcapture-secret': SECRET } })).json();
    const doomedPaths = [`/view/${doomed.token}/s/${hexOf.top}`, `/view/${doomed.token}/w/https/cdn.example.com/img/hero.png`];
    const beforeDelete = await Promise.all(doomedPaths.map((path) => fetch(`${app.base}${path}`).then((r) => r.status)));
    const deleted = await fetch(`${app.base}/api/captures?${new URLSearchParams({ project: PROJECT, id: DOOMED })}`, { method: 'DELETE', headers: { 'x-netcapture-secret': SECRET } });
    const afterDelete = await Promise.all(doomedPaths.map((path) => fetch(`${app.base}${path}`).then((r) => r.status)));
    const newToken = await fetch(`${app.base}/view-token?${doomedQuery}`, { headers: { 'x-netcapture-secret': SECRET } });
    check('deleting a capture ends the tokens that read it, at once, on the same server', () => {
      assert.deepEqual(beforeDelete, [200, 200]);
      assert.equal(deleted.status, 200);
      assert.deepEqual(afterDelete, [404, 404]);
      assert.equal(newToken.status, 404);
    });

    // The secret rotated: the same data, a server with another secret.
    await app.stop();
    app = await startApplication({ secret: `${SECRET}-rotated`, env });
    const afterRotation = await fetch(`${app.base}/view/${token}/s/${hexOf.top}`);
    check('rotating the secret revokes the token: the server started with another secret refuses it', () => assert.equal(afterRotation.status, 403));

    // NETCAPTURE_VIEW_ORIGIN, set, and set to what is no origin.
    await app.stop();
    app = await startApplication({ secret: SECRET, env: { ...env, NETCAPTURE_VIEW_ORIGIN: 'https://view.example.com/' } });
    const caps = await (await fetch(`${app.base}/api/ingest`)).json();
    const page = await fetch(`${app.base}/captures`);
    const onOrigin = await (await fetch(`${app.base}/view-token?${new URLSearchParams({ project: PROJECT, id: CAPTURE, seq: '4', event: EVENT.id })}`, { headers: { 'x-netcapture-secret': SECRET } })).json();
    await app.stop();
    app = await startApplication({ secret: SECRET, env: { ...env, NETCAPTURE_VIEW_ORIGIN: 'https://view.example.com/view; script-src *' } });
    const badCaps = await (await fetch(`${app.base}/api/ingest`)).json();
    const badPage = await fetch(`${app.base}/captures`);
    const badToken = await (await fetch(`${app.base}/view-token?${new URLSearchParams({ project: PROJECT, id: CAPTURE, seq: '4', event: EVENT.id })}`, { headers: { 'x-netcapture-secret': SECRET } })).json();
    check('with NETCAPTURE_VIEW_ORIGIN, the handshake names the view origin, a page may frame it, and a token\'s URLs are on it', () => {
      assert.equal(caps.viewOrigin, 'https://view.example.com');
      assert.match(page.headers.get('content-security-policy') ?? '', /(^|; )frame-src 'self' https:\/\/view\.example\.com(;|$)/);
      assert.match(onOrigin.base, /^https:\/\/view\.example\.com\/view\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\/$/);
    });
    check('set to what is not an origin, it is ignored, with a warning in the log, and nothing of it reaches a header', () => {
      assert.equal('viewOrigin' in badCaps, false);
      assert.match(badPage.headers.get('content-security-policy') ?? '', /(^|; )frame-src 'self'(;|$)/);
      assert.ok(!(badPage.headers.get('content-security-policy') ?? '').includes('script-src *'));
      assert.match(badToken.base, /^\/view\//);
      assert.match(app.log(), /NETCAPTURE_VIEW_ORIGIN is not an http\(s\) origin/);
    });
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

console.log('view');
console.log(results.join('\n'));
