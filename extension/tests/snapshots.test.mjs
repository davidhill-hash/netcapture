// Snapshots and screenshots as the service worker records them
// (extension/snapshots.js): the assets map and the resource map a snapshot
// carries, which frames it takes in, its documents stitched by their
// frames' paths, the screenshot asked of Chrome, an event cut to its size,
// and when snapshots and screenshots are taken, put off and skipped. What
// the page agent writes is checked in Chrome (test/e2e/scenarios/snapshot.mjs).
//
//   node extension/tests/snapshots.test.mjs

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { jsonStringBytes } from '../blobs.js';
import { fitEvent } from '../page.js';
import {
  ASSET_LIMITS,
  AssetsMap,
  SCREENSHOT_LIMITS,
  SNAPSHOT_LIMITS,
  SNAPSHOT_MAX_BYTES,
  SnapshotRecorder,
  assetOf,
  fitSnapshot,
  isAsset,
  maskMarkup,
  resourceMap,
  screenshotParams,
  selectFrames,
  stitch,
} from '../snapshots.js';
import { buildSnapshotFolder } from '../../cli/lib/snapshot-folder.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous; await the work before check()');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const hash = async (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const digestOf = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const D = (n) => `sha256:${String(n).padStart(64, '0')}`;

/** An entry as the capture emits it, filed with blobs for an asset. */
const entry = ({ url, type = 'Stylesheet', mime = 'text/css', status = 200, digest = D(1), bytes = 10, redirect = null, page = 'page_a_1', encoding }) => ({
  pageref: page,
  _resourceType: type,
  request: { url },
  response: {
    status,
    redirectURL: redirect ?? '',
    content: redirect ? { size: 0, mimeType: mime } : { size: bytes, mimeType: mime, ...(encoding ? { encoding } : {}), _blob: { digest, bytes } },
  },
});

// --- assets -------------------------------------------------------------------------
check('a stylesheet, a font, an image and media are assets, by their type, or by their MIME type when Chrome gave none; a script and an XHR are not', () => {
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/a.css' })), true);
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/f.woff2', type: 'Font', mime: 'font/woff2' })), true);
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/i.png', type: 'Image', mime: 'image/png' })), true);
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/v.mp4', type: 'Media', mime: 'video/mp4' })), true);
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/x.css', type: undefined })), true);
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/a.js', type: 'Script', mime: 'application/javascript' })), false);
  assert.equal(isAsset(entry({ url: 'https://blog.example.com/api', type: 'XHR', mime: 'image/png' })), false);
});
check("an asset is the body it stored as a blob, its fragment dropped, a 304 that carries one counted, a redirect its target; one stored inline is none", () => {
  assert.deepEqual(assetOf(entry({ url: 'https://blog.example.com/a.css#x', digest: D(2), bytes: 20 })), {
    url: 'https://blog.example.com/a.css',
    item: { digest: D(2), bytes: 20, mimeType: 'text/css', status: 200 },
  });
  assert.equal(assetOf(entry({ url: 'https://blog.example.com/a.css', status: 304 })).item.status, 304);
  assert.deepEqual(assetOf(entry({ url: 'https://blog.example.com/old.png', type: 'Image', status: 302, redirect: '/new.png' })), {
    url: 'https://blog.example.com/old.png',
    item: { redirect: 'https://blog.example.com/new.png' },
  });
  const inline = entry({ url: 'https://blog.example.com/a.css' });
  inline.response.content = { size: 5, mimeType: 'text/css', text: 'a{}' };
  assert.equal(assetOf(inline), null);
  assert.equal(assetOf(entry({ url: 'data:text/css,a{}' })), null);
  assert.equal(assetOf(entry({ url: 'https://blog.example.com/i.png', type: 'Image', mime: 'image/png', encoding: 'base64' })).item.encoding, 'base64');
});
check('the assets map resolves a URL through its redirects, at most five hops and never round a loop, and lists each page\'s assets, the hops of its redirects among them', () => {
  const assets = new AssetsMap();
  for (let i = 0; i < 6; i++) assets.note(entry({ url: `https://cdn.example.com/hop${i}`, type: 'Image', status: 302, redirect: `/hop${i + 1}` }));
  assets.note(entry({ url: 'https://cdn.example.com/hop6', type: 'Image', mime: 'image/png', digest: D(7) }));
  assets.note(entry({ url: 'https://cdn.example.com/loop', type: 'Image', status: 302, redirect: '/loop' }));
  assets.note(entry({ url: 'https://blog.example.com/a.css', page: 'page_a_2', digest: D(3) }));
  assert.equal(assets.resolve('https://cdn.example.com/hop1')?.digest, D(7));
  assert.equal(assets.resolve('https://cdn.example.com/hop0'), null);
  assert.equal(assets.resolve('https://cdn.example.com/loop'), null);
  assert.deepEqual(assets.pageUrls('page_a_2'), ['https://blog.example.com/a.css']);
  assert.deepEqual(assets.pageUrls('page_a_1'), [...Array.from({ length: 7 }, (_, i) => `https://cdn.example.com/hop${i}`), 'https://cdn.example.com/loop']);
});
check('the assets map keeps at most 20,000 URLs, its latest of each, and a resumed capture loads what it kept', () => {
  assert.equal(ASSET_LIMITS.urls, 20_000);
  const assets = new AssetsMap({ limits: { urls: 2, perPage: 10 } });
  assets.note(entry({ url: 'https://blog.example.com/1.css', digest: D(1) }));
  assets.note(entry({ url: 'https://blog.example.com/2.css', digest: D(2) }));
  assert.equal(assets.note(entry({ url: 'https://blog.example.com/3.css', digest: D(3) })), null);
  assets.note(entry({ url: 'https://blog.example.com/1.css', digest: D(4) }));
  assert.equal(assets.resolve('https://blog.example.com/1.css').digest, D(4));
  const resumed = new AssetsMap();
  resumed.load([{ captureId: 'c', url: 'https://blog.example.com/1.css', digest: D(4), bytes: 3, mimeType: 'text/css', status: 200 }]);
  assert.deepEqual(resumed.resolve('https://blog.example.com/1.css'), { url: 'https://blog.example.com/1.css', digest: D(4), bytes: 3, mimeType: 'text/css', status: 200 });
});
check('the assets map says what it would take of an entry, within its limit, and keeps it only when told to', () => {
  const assets = new AssetsMap({ limits: { urls: 1, perPage: 10 } });
  const first = entry({ url: 'https://blog.example.com/1.css', digest: D(1), page: 'page_a_1' });
  assert.equal(assets.adds(first)?.item.digest, D(1));
  assert.deepEqual([assets.resolve('https://blog.example.com/1.css'), assets.pageUrls('page_a_1')], [null, []]);
  assets.note(first);
  assert.equal(assets.adds(entry({ url: 'https://blog.example.com/2.css', digest: D(2) })), null);
  assert.equal(assets.adds(entry({ url: 'https://blog.example.com/1.css', digest: D(3) }))?.item.digest, D(3));
  const left = entry({ url: 'https://blog.example.com/1.css' });
  left.response.content = { size: 10, mimeType: 'text/css', _bodySkipped: 'write-failed' };
  assert.equal(assets.adds(left), null);
});

// --- the resource map ---------------------------------------------------------------
check("a snapshot's resources are the bodies stored for what its documents name and for its page's assets, once each, one a redirect led elsewhere naming where (`final`), which its relative URLs resolve against; what it names and has none for is missing", () => {
  const assets = new AssetsMap();
  assets.note(entry({ url: 'https://blog.example.com/a.css', digest: D(1), bytes: 4 }));
  assets.note(entry({ url: 'https://blog.example.com/font.woff2', type: 'Font', mime: 'font/woff2', digest: D(2), bytes: 8, encoding: 'base64' }));
  assets.note(entry({ url: 'https://blog.example.com/old.png', type: 'Image', status: 301, redirect: 'https://cdn.example.com/new.png' }));
  assets.note(entry({ url: 'https://cdn.example.com/new.png', type: 'Image', mime: 'image/png', digest: D(3), bytes: 5, page: 'page_a_9' }));
  const map = resourceMap(['https://blog.example.com/a.css', 'https://blog.example.com/old.png', 'https://blog.example.com/gone.png', 'https://blog.example.com/a.css'], assets, {
    pageUrls: assets.pageUrls('page_a_1'),
  });
  assert.deepEqual(map, {
    resources: [
      { url: 'https://blog.example.com/a.css', mimeType: 'text/css', _blob: { digest: D(1), bytes: 4 } },
      { url: 'https://blog.example.com/old.png', final: 'https://cdn.example.com/new.png', mimeType: 'image/png', _blob: { digest: D(3), bytes: 5 } },
      { url: 'https://blog.example.com/font.woff2', mimeType: 'font/woff2', encoding: 'base64', _blob: { digest: D(2), bytes: 8 } },
    ],
    missing: 1,
  });
});
{
  // A linked sheet whose @import and font only it names, each behind a
  // redirect to another host: the documents name the sheet alone, so the
  // map has the rest from the page's list, its hops with them.
  const B = 'https://blog.example.com';
  const C = 'https://cdn.example.com';
  const linked = '@import url("theme.css");\n@font-face { font-family: F; src: url(/fonts/f.woff2) }\n';
  const theme = '.t { background: url(bg.png) }\n';
  const bodies = new Map([linked, theme, 'png', 'woff2'].map((text) => [digestOf(text), new TextEncoder().encode(text)]));
  const top = `<!DOCTYPE html><html><head><link rel="stylesheet" href="../w/https/blog.example.com/a.css"></head><body></body></html>`;
  bodies.set(digestOf(top), new TextEncoder().encode(top));
  const assets = new AssetsMap();
  assets.note(entry({ url: `${B}/a.css`, digest: digestOf(linked) }));
  assets.note(entry({ url: `${B}/theme.css`, status: 302, redirect: `${C}/v2/theme.css` }));
  assets.note(entry({ url: `${C}/v2/theme.css`, digest: digestOf(theme) }));
  assets.note(entry({ url: `${C}/v2/bg.png`, type: 'Image', mime: 'image/png', digest: digestOf('png') }));
  assets.note(entry({ url: `${B}/fonts/f.woff2`, type: 'Font', mime: 'font/woff2', status: 302, redirect: `${C}/f/f.woff2` }));
  assets.note(entry({ url: `${C}/f/f.woff2`, type: 'Font', mime: 'font/woff2', digest: digestOf('woff2') }));
  const map = resourceMap([`${B}/a.css`], assets, { pageUrls: assets.pageUrls('page_a_1') });
  const event = { kind: 'snapshot', url: `${B}/`, detail: { doc: { mimeType: 'text/html', _blob: { digest: digestOf(top), bytes: 1 } }, resources: map.resources } };
  const folder = await buildSnapshotFolder(event, { blob: async (d) => bodies.get(d) ?? null });
  check("an @import and a font only a linked sheet names, each behind a redirect, are in its page's map by the URL the sheet names, with where they led (`final`), so that the folder writes them and the imported sheet's own url() resolves where it was served from", () => {
    assert.deepEqual(
      map.resources.filter((r) => r.final).map((r) => [r.url, r.final]),
      [
        [`${B}/theme.css`, `${C}/v2/theme.css`],
        [`${B}/fonts/f.woff2`, `${C}/f/f.woff2`],
      ],
    );
    assert.deepEqual(folder.missing, []);
    const themeFile = folder.files.find((f) => f.path === `r/${digestOf(theme).slice(7)}.css`);
    assert.ok(themeFile && new TextDecoder().decode(themeFile.bytes).includes(`url("${digestOf('png').slice(7)}.png")`), themeFile ? new TextDecoder().decode(themeFile.bytes) : 'no theme file');
  });
}
check('at most 1,000 resources; a URL named past them is counted as missing', () => {
  assert.equal(SNAPSHOT_LIMITS.resources, 1000);
  const assets = new AssetsMap();
  const urls = Array.from({ length: 5 }, (_, i) => `https://blog.example.com/${i}.css`);
  for (const [i, url] of urls.entries()) assets.note(entry({ url, digest: D(i + 1) }));
  const map = resourceMap(urls, assets, { max: 3 });
  assert.equal(map.resources.length, 3);
  assert.equal(map.missing, 2);
});

// --- frames -------------------------------------------------------------------------
const report = (path, url, { touched = false, children = [], frameId = path.length ? 100 + path.reduce((a, b) => a * 10 + b + 1, 0) : 0 } = {}) => ({
  frameId,
  documentId: `doc-${path.join('-') || 'top'}`,
  path,
  url,
  top: path.length === 0,
  touched,
  children,
});
const child = (i, url, { w = 300, h = 150, shown = true, readable = false } = {}) => ({ i, url, w, h, shown, readable });
check('a snapshot takes the top frame, then frames of its host, frames a person acted in, then frames shown at 200 x 100 or more; small frames of other hosts stay placeholders', () => {
  const survey = [
    report([], 'https://blog.example.com/admin', {
      children: [
        child(0, 'https://ads.example.net/a', { w: 300, h: 50 }),
        child(1, 'https://pay.example.org/card', { w: 320, h: 160 }),
        child(2, 'https://blog.example.com/frame'),
        child(3, 'https://widget.example.net/chat', { w: 100, h: 100 }),
        child(4, 'https://ads.example.net/b', { w: 1, h: 1 }),
        child(5, 'https://maps.example.net/m', { w: 600, h: 400, shown: false }),
      ],
    }),
    report([0], 'https://ads.example.net/a'),
    report([1], 'https://pay.example.org/card'),
    report([2], 'https://blog.example.com/frame'),
    report([3], 'https://widget.example.net/chat', { touched: true }),
    report([4], 'https://ads.example.net/b'),
    report([5], 'https://maps.example.net/m'),
  ];
  assert.deepEqual(
    selectFrames(survey).map((f) => f.path),
    [[], [2], [3], [1]],
  );
});
check("frames on the top frame's site, the site the page sites name it by, come first, whatever their size: another name of it, not another site", () => {
  const survey = [
    report([], 'https://www.example.com/', {
      children: [
        child(0, 'https://accounts.example.com/frame', { w: 150, h: 80 }),
        child(1, 'https://example.com/badge', { w: 10, h: 10 }),
        child(2, 'https://example.com.evil.example.net/x', { w: 150, h: 80 }),
        child(3, 'https://notexample.com/x', { w: 150, h: 80 }),
      ],
    }),
    report([0], 'https://accounts.example.com/frame'),
    report([1], 'https://example.com/badge'),
    report([2], 'https://example.com.evil.example.net/x'),
    report([3], 'https://notexample.com/x'),
  ];
  assert.deepEqual(selectFrames(survey).map((f) => f.path), [[], [0], [1]]);
  // A top frame on a subdomain is its own site: its parent domain's other names are not.
  const sub = [report([], 'https://blog.example.com/', { children: [child(0, 'https://shop.example.com/x', { w: 150, h: 80 })] }), report([0], 'https://shop.example.com/x')];
  assert.deepEqual(selectFrames(sub).map((f) => f.path), [[]]);
});
check('at most 8 frames, and a frame only once the frame it is in is taken', () => {
  const kids = Array.from({ length: 12 }, (_, i) => child(i, `https://blog.example.com/f${i}`));
  const survey = [report([], 'https://blog.example.com/', { children: kids }), ...kids.map((k) => report([k.i], k.url))];
  assert.equal(selectFrames(survey).length, 8);
  const deep = [
    report([], 'https://blog.example.com/', { children: [child(0, 'https://ads.example.net/x', { w: 10, h: 10 })] }),
    report([0], 'https://ads.example.net/x', { children: [child(0, 'https://blog.example.com/inner')] }),
    report([0, 0], 'https://blog.example.com/inner'),
  ];
  assert.deepEqual(selectFrames(deep).map((f) => f.path), [[]]);
});
check('a frame of a local document is of the host of the frame it is in, and one with no agent is taken by that frame when it can read it, never by one it took in', () => {
  const survey = [
    report([], 'https://blog.example.com/', {
      children: [child(0, 'about:blank', { readable: true }), child(1, 'about:srcdoc', { readable: false }), child(2, 'https://blog.example.com/f')],
    }),
    report([2], 'https://blog.example.com/f', { children: [child(0, 'about:blank', { readable: true })] }),
  ];
  const chosen = selectFrames(survey);
  assert.deepEqual(
    chosen.map((f) => [f.path, f.adopt]),
    [
      [[], [0]],
      [[2], [0]],
    ],
  );
  assert.deepEqual(selectFrames([report([0], 'https://blog.example.com/')]), []);
});

// --- stitching ----------------------------------------------------------------------
const N = 'Nonce1234';
const frameResult = (path, html, extra = {}) => ({ path, html, url: `https://blog.example.com/${path.join('-') || 'top'}`, parts: [], reused: [], urls: [], ...extra });
{
  const top = frameResult([], `<iframe src="nc-frame:${N}:0"></iframe><iframe src="nc-frame:${N}:1"></iframe><p>nc-frame:${N}:0 said by the page</p><link rel="stylesheet" href="../b/nc-part:${N}:0.css">`, {
    parts: [{ part: `nc-part:${N}:0`, mimeType: 'text/css', text: '.a { color: red }' }],
    reused: [{ digest: D(9), bytes: 99 }],
  });
  const childDoc = frameResult([0], `<iframe src="nc-frame:${N}:0"></iframe><canvas data-nc-canvas="webp" style="background-image:url(&quot;../b/nc-part:${N}:0-1.webp&quot;)"></canvas>`, {
    parts: [{ part: `nc-part:${N}:0-1`, mimeType: 'image/webp', encoding: 'base64', data: Buffer.from('RIFFwebp').toString('base64') }],
  });
  const grandchild = frameResult([0, 0], '<p>deep secret-value-123</p>');
  const stitched = await stitch([top, childDoc, grandchild], { nonce: N, hash, maskText: (text) => text.replace('secret-value-123', '[masked:password]') });
  const deepHtml = '<p>deep [masked:password]</p>';
  const deepDigest = digestOf(deepHtml);
  const webp = digestOf(Buffer.from('RIFFwebp'));
  const childHtml = `<iframe src="../s/${deepDigest.slice(7)}"></iframe><canvas data-nc-canvas="webp" style="background-image:url(&quot;../b/${webp.slice(7)}.webp&quot;)"></canvas>`;
  const sheet = digestOf('.a { color: red }');
  const topHtml = `<iframe src="../s/${digestOf(childHtml).slice(7)}"></iframe><iframe src="about:blank" data-nc-missing=""></iframe><p>nc-frame:${N}:0 said by the page</p><link rel="stylesheet" href="../b/${sheet.slice(7)}.css">`;
  check("documents are stitched from the deepest up: a frame's placeholder is its document's digest, one not taken about:blank and data-nc-missing, and only a quoted placeholder counts", () => {
    assert.equal(stitched.doc._blob.digest, digestOf(topHtml));
    assert.deepEqual(
      stitched.frames.map((f) => [f.path, f.doc._blob.digest]),
      [
        [[0], digestOf(childHtml)],
        [[0, 0], deepDigest],
      ],
    );
    assert.equal(stitched.blobs.find((b) => b.digest === digestOf(topHtml)).payload, topHtml);
  });
  check("each part is hashed, its placeholder its digest; a part the agent's cache named is a reference too; documents are uploaded without a `have`, parts with one", () => {
    assert.deepEqual(stitched.parts, [
      { mimeType: 'text/css', _blob: { digest: sheet, bytes: 17 } },
      { mimeType: 'text/css', _blob: { digest: D(9), bytes: 99 } },
      { mimeType: 'image/webp', encoding: 'base64', _blob: { digest: webp, bytes: 8 } },
    ]);
    assert.deepEqual(stitched.digests, { [`nc-part:${N}:0`]: { digest: sheet, bytes: 17 }, [`nc-part:${N}:0-1`]: { digest: webp, bytes: 8 } });
    assert.deepEqual(
      stitched.blobs.map((b) => [b.encoding, b.have]),
      [
        ['text', true],
        ['base64', true],
        ['text', false],
        ['text', false],
        ['text', false],
      ],
    );
  });
  check("each document's text is masked with the values typed into credential fields before it is hashed", () => {
    assert.ok(!stitched.blobs.some((b) => b.payload.includes('secret-value-123')));
  });
  const tight = await stitch([frameResult([], `<iframe src="nc-frame:${N}:0"></iframe><link href="../b/nc-part:${N}:3.css">`, { parts: [{ part: `nc-part:${N}:3`, mimeType: 'text/css', text: 'x'.repeat(50) }] }), frameResult([0], 'y'.repeat(60))], {
    nonce: N,
    hash,
    fits: (blob) => !/^(?:x+|y+)$/.test(blob.payload),
  });
  const none = await stitch([frameResult([], 'z'.repeat(60))], { nonce: N, hash, fits: (blob) => blob.bytes < 40 });
  check('a part or a frame too large for one upload is left out as one not taken, and a top document too large is no snapshot', () => {
    assert.equal(tight.blobs.length, 1);
    assert.equal(tight.blobs[0].payload, '<iframe src="about:blank" data-nc-missing=""></iframe><link href="../b/missing-3.css">');
    assert.deepEqual(tight.frames, []);
    assert.equal(none, null);
  });
  const placeholders = [
    `<iframe src="nc-frame:${N}:0" data-nc-frame-url="https://blog.example.com/frame"></iframe>`,
    '<iframe src="about:blank" data-nc-frame-url="https://ads.example.net/embed?session=s3cr3t&amp;x=1"></iframe>',
    '<iframe src="about:blank" data-nc-frame-url="https://netcapture.example.test/captures?project=blog"></iframe>',
    '<div data-nc-object="object" data-nc-url="https://ads.example.net/movie.swf" style="width:1px;height:1px"></div>',
  ].join('');
  const leftOut = await stitch([frameResult([], placeholders), frameResult([0], '<p>frame</p>')], {
    nonce: N,
    hash,
    frameUrl: (url) => !url.startsWith('https://ads.example.net/') && !url.startsWith('https://netcapture.example.test/'),
  });
  check('a frame or an object the capture leaves out, as the exclude filter or the server does, is a placeholder that names no URL, data-nc-excluded', () => {
    const topText = leftOut.blobs.find((b) => b.digest === leftOut.doc._blob.digest).payload;
    assert.ok(!/ads\.example\.net|s3cr3t|netcapture\.example\.test/.test(topText), topText);
    assert.equal((topText.match(/ data-nc-excluded=""/g) ?? []).length, 3, topText);
    assert.ok(topText.includes('data-nc-frame-url="https://blog.example.com/frame"'), topText);
    assert.deepEqual(leftOut.frames.map((f) => f.path), [[0]]);
  });
  const dozen = await stitch(
    [frameResult([], Array.from({ length: 12 }, (_, i) => `<link rel="stylesheet" href="../b/nc-part:${N}:${i}.css">`).join(''), { parts: Array.from({ length: 12 }, (_, i) => ({ part: `nc-part:${N}:${i}`, mimeType: 'text/css', text: `.p${i} { color: red }` })) })],
    { nonce: N, hash },
  );
  check('each of a dozen parts is named by its own digest: part 1 is not the start of part 10', () => {
    const text = dozen.blobs.find((b) => b.digest === dozen.doc._blob.digest).payload;
    const expected = Array.from({ length: 12 }, (_, i) => `<link rel="stylesheet" href="../b/${digestOf(`.p${i} { color: red }`).slice(7)}.css">`).join('');
    assert.equal(text, expected);
  });
  // Two documents that each hoisted a sheet first: each part is named under
  // its document's path, `nc-part:<nonce>:<path>-<n>`, the top's path empty,
  // as the agents' sheet caches look the digests up by it after the snapshot.
  const topSheet = '.top { color: red }';
  const frameSheet = '.frame { color: blue }';
  const twoFirsts = await stitch(
    [
      frameResult([], `<iframe src="nc-frame:${N}:0"></iframe><link rel="stylesheet" href="../b/nc-part:${N}:0.css">`, { parts: [{ part: `nc-part:${N}:0`, mimeType: 'text/css', text: topSheet }] }),
      frameResult([0], `<link rel="stylesheet" href="../b/nc-part:${N}:0-0.css"><link rel="stylesheet" href="../b/nc-part:${N}:0.css">`, {
        parts: [
          { part: `nc-part:${N}:0-0`, mimeType: 'text/css', text: frameSheet },
          // Named under the top's path: as each agent numbered its parts from 0 before.
          { part: `nc-part:${N}:0`, mimeType: 'text/css', text: '.stray { color: green }' },
        ],
      }),
    ],
    { nonce: N, hash },
  );
  check("two documents' first parts are two placeholders, each its own document's digest for the agents' caches; a part a document names under another's path is not taken", () => {
    assert.deepEqual(twoFirsts.digests, { [`nc-part:${N}:0`]: { digest: digestOf(topSheet), bytes: topSheet.length }, [`nc-part:${N}:0-0`]: { digest: digestOf(frameSheet), bytes: frameSheet.length } });
    assert.deepEqual(twoFirsts.parts.map((p) => p._blob.digest), [digestOf(topSheet), digestOf(frameSheet)]);
    const frameText = twoFirsts.blobs.find((b) => b.digest === twoFirsts.frames[0].doc._blob.digest).payload;
    assert.ok(frameText.startsWith(`<link rel="stylesheet" href="../b/${digestOf(frameSheet).slice(7)}.css">`) && !frameText.includes(digestOf(topSheet).slice(7)), frameText);
  });
  const orphans = await stitch([frameResult([], '<div data-nc-ignored></div>'), frameResult([0], '<p>Account 4412</p><iframe src="nc-frame:Nonce1234:0"></iframe>'), frameResult([0, 0], '<p>deeper</p>')], { nonce: N, hash });
  check('a frame the frame it is in wrote no placeholder for, as one inside an element never described, is left out, with every frame under it', () => {
    assert.deepEqual(orphans.frames, []);
    assert.equal(orphans.blobs.length, 1);
    assert.ok(!orphans.blobs[0].payload.includes('4412'));
  });
  let refused = null;
  try {
    await stitch([frameResult([], '')], { nonce: 'x', hash });
  } catch (err) {
    refused = err;
  }
  check('a nonce a page could guess is refused', () => assert.match(String(refused), /nonce/));
}

// --- masking what was typed --------------------------------------------------------
/** What PageRecorder.liveText() gives for these values typed into credential fields. */
const liveOf = (entries) => {
  const exact = new Map(entries);
  return { exact, within: [...exact].filter(([value]) => value.length >= 6).sort((a, b) => b[0].length - a[0].length) };
};
{
  const live = liveOf([
    ['password', 'password'],
    ['shadow', 'password'],
    ['123456', 'one-time-code'],
    ['4321', 'pin'],
  ]);
  const html = [
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=https://blog.example.com/?code=123456; t=1789123456789">',
    '<style>input[type=password] { border: 1px solid } .shadow-box { color: red }</style></head><body>',
    '<label for="password">Password</label><input type="password" name="password" id="password" autocomplete="current-password" class="password shadow" data-nc-masked="password" value="••••••••">',
    '<x-host><template shadowrootmode="open" shadowrootdelegatesfocus><b>shadow</b></template></x-host>',
    '<img src="../w/https/blog.example.com/a.png%3Fv=123456" alt="code 123456"><link rel="stylesheet" href="../b/9123456f.css"><iframe src="../s/0123456789abcdef"></iframe>',
    '<!-- nc-collapsed: 123,456 more tr -->',
    '<p>Order 1234567, code 123456.</p><p>shadowed passwords stay</p><span> 4321 </span><span>14321</span>',
    '<input value="123456" data-x="pin password" title="password">',
    '</body></html>',
  ].join('');
  const out = maskMarkup(html, live);
  check("a document's markup is never masked: tag and attribute names, the values the markup reads (type, for, id, class, name, autocomplete), its styles, comments, paths and snapshot meta stay as they are", () => {
    for (const kept of [
      '<meta name="nc-snapshot" content="1; url=https://blog.example.com/?code=123456; t=1789123456789">',
      '<style>input[type=password] { border: 1px solid } .shadow-box { color: red }</style>',
      '<label for="password">',
      '<input type="password" name="password" id="password" autocomplete="current-password" class="password shadow" data-nc-masked="password" value="••••••••">',
      '<template shadowrootmode="open" shadowrootdelegatesfocus>',
      'src="../w/https/blog.example.com/a.png%3Fv=123456"',
      'href="../b/9123456f.css"',
      'src="../s/0123456789abcdef"',
      '<!-- nc-collapsed: 123,456 more tr -->',
    ])
      assert.ok(out.includes(kept), kept);
  });
  check("a value typed into a credential field is masked in the page's text and in the values of attributes that hold words, only where it is not part of a longer word, and a short one only as the whole text", () => {
    assert.ok(out.includes('<label for="password">Password</label>'), out);
    assert.ok(out.includes('<b>[masked:password]</b>'), out);
    assert.ok(out.includes('alt="code [masked:one-time-code]"'), out);
    assert.ok(out.includes('<p>Order 1234567, code [masked:one-time-code].</p><p>shadowed passwords stay</p><span> [masked:pin] </span><span>14321</span>'), out);
    assert.ok(out.includes('<input value="[masked:one-time-code]" data-x="pin [masked:password]" title="[masked:password]">'), out);
  });
  check('a document none of the values are in is the same string, and with none typed it is left alone', () => {
    const plain = '<p>nothing typed here</p>';
    assert.equal(maskMarkup(plain, live), plain);
    assert.equal(maskMarkup(html, null), html);
  });
}

{
  // A value cut inside an emoji holds a lone surrogate, which
  // encodeURIComponent throws on: a URL holds it as U+FFFD, %EF%BF%BD encoded.
  const typed = 'hunter\ud83d2-pw';
  const sent = typed.toWellFormed();
  const live = liveOf([[typed, 'password'], [sent, 'password']]);
  const url = new URL(`https://blog.example.com/reset?k=${typed}`).href;
  check('a value with a lone surrogate leaves the snapshot whole: it is masked as typed, as sent, and in a link URL-encoded', () => {
    assert.match(url, /%EF%BF%BD/);
    assert.equal(
      maskMarkup(`<p>is ${typed} now</p><p>is ${sent} now</p><a data-nc-href="${url}">x</a>`, live),
      '<p>is [masked:password] now</p><p>is [masked:password] now</p><a data-nc-href="https://blog.example.com/reset?k=[masked:password]">x</a>',
    );
  });
}

{
  // Values with characters the serializer writes as references: & < > ".
  const live = liveOf([
    ['Tr0ub&dor"9', 'password'],
    ['p<w>d!x1', 'password'],
    ['1&23', 'pin'],
  ]);
  const html = '<p>Your new password is Tr0ub&amp;dor&quot;9.</p><input value="p&lt;w&gt;d!x1"><span title="Tr0ub&amp;dor&quot;9">x</span><span> 1&amp;23 </span><a data-nc-href="https://blog.example.com/reset?pw=Tr0ub%26dor%229">reset</a>';
  const out = maskMarkup(html, live);
  check('a value typed with & < > or " is found as the document writes it, as character references, in text, in attribute values and in a link URL-encoded, the short one as the whole text', () => {
    assert.equal(
      out,
      '<p>Your new password is [masked:password].</p><input value="[masked:password]"><span title="[masked:password]">x</span><span> [masked:pin] </span><a data-nc-href="https://blog.example.com/reset?pw=[masked:password]">reset</a>',
    );
  });
}

// --- screenshots and size -----------------------------------------------------------
check('a screenshot is the visual viewport as WebP, at most 1,280 image pixels across at one pixel per CSS pixel', () => {
  assert.deepEqual(SCREENSHOT_LIMITS, { perCapture: 600, gapMs: 2000, timeoutMs: 3000, width: 1280, quality: 60 });
  assert.deepEqual(screenshotParams({ cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: 1280, clientHeight: 800 } }), {
    params: { format: 'webp', quality: 60, clip: { x: 0, y: 300, width: 1280, height: 800, scale: 1 } },
    w: 1280,
    h: 800,
  });
  const wide = screenshotParams({ cssVisualViewport: { pageX: 10, pageY: 0, clientWidth: 2560, clientHeight: 1440 } }, { dpr: 2 });
  assert.deepEqual([wide.params.clip.scale, wide.w, wide.h], [0.25, 1280, 720]);
  assert.equal(screenshotParams({}), null);
});
check('a snapshot event over 256 KiB gives up its last resources, each counted as missing, and keeps its documents', () => {
  assert.equal(SNAPSHOT_MAX_BYTES, 262_144);
  const resources = Array.from({ length: 3000 }, (_, i) => ({ url: `https://blog.example.com/assets/${i}.png?v=${'x'.repeat(40)}`, mimeType: 'image/png', _blob: { digest: D(i), bytes: 10 } }));
  const event = { kind: 'snapshot', missing: 2, detail: { doc: { mimeType: 'text/html', _blob: { digest: D(1), bytes: 5 } }, resources } };
  fitSnapshot(event, 'abcdef', 41);
  assert.ok(Buffer.byteLength(JSON.stringify({ id: 'abcdef.42', ...event })) <= SNAPSHOT_MAX_BYTES);
  assert.equal(event.missing, 2 + 3000 - event.detail.resources.length);
  assert.ok(event.detail.resources.length > 1000 && event.detail.doc);
});

check('a snapshot event refused alone by a smaller limit gives up its last resources, each missing, before its documents', () => {
  const resources = Array.from({ length: 200 }, (_, i) => ({ url: `https://blog.example.com/${i}.png`, mimeType: 'image/png', _blob: { digest: D(i), bytes: 1 } }));
  const event = { id: 'b.1', kind: 'snapshot', missing: 1, detail: { doc: { mimeType: 'text/html', _blob: { digest: D(1), bytes: 9 } }, resources } };
  const cut = fitEvent(event, 8000);
  assert.ok(Buffer.byteLength(JSON.stringify(cut)) <= 8000 && cut.detail.doc && cut.detail.resources.length < 200);
  assert.equal(cut.missing, 1 + 200 - cut.detail.resources.length);
  assert.equal(event.detail.resources.length, 200, 'the event itself is unchanged');
});

check("a snapshot event that fits no chunk even without its resources is recorded as not taken, too large, never as one that names nothing", () => {
  const parts = Array.from({ length: 50 }, (_, i) => ({ mimeType: 'image/webp', encoding: 'base64', _blob: { digest: D(i), bytes: 9 } }));
  const event = { id: 'b.2', kind: 'snapshot', t: 5, tab: 7, top: true, url: 'https://blog.example.com/', page: 'p', reason: 'load', of: 'b.1', title: 'T', nodes: 4, bytes: 9, ms: 1, missing: 1, detail: { doc: { mimeType: 'text/html', _blob: { digest: D(1), bytes: 9 } }, parts, resources: [] } };
  const cut = fitEvent(event, 2000);
  assert.deepEqual(cut, { id: 'b.2', kind: 'snapshot', t: 5, tab: 7, top: true, url: 'https://blog.example.com/', page: 'p', reason: 'load', of: 'b.1', skipped: 'too-large' });
  const shot = { id: 'b.3', kind: 'screenshot', t: 6, tab: 7, top: true, url: 'https://blog.example.com/'.padEnd(3000, 'x'), reason: 'load', w: 1, h: 1, detail: { image: { mimeType: 'image/webp', encoding: 'base64', _blob: { digest: D(2), bytes: 9 } } } };
  assert.equal(fitEvent(shot, 2000).skipped, 'too-large');
});

// --- the recorder -------------------------------------------------------------------
/** A page recorder as the snapshot recorder uses it, its events in `events`, each with the blobs it was emitted with. */
function fakePage() {
  const events = [];
  const page = {
    boot: 'bootaa',
    counter: 0,
    events,
    tabs: new Map([[7, { url: 'https://blog.example.com/admin', document: 1, mainFrame: 'F0' }]]),
    recorded: new Set([7]),
    recordable: (url) => typeof url === 'string' && url.includes('blog.example.com'),
    url: (raw) => (raw ? String(raw).replace('token=abc', 'token=[masked]') : undefined),
    page: () => 'page_bootaa_3',
    title: (text) => text.slice(0, 300),
    /** Whether what is emitted is stored, as the service worker's queue says. */
    stores: true,
    emit(fields, blobs = [], stored = null) {
      const event = { id: `${page.boot}.${++page.counter}`, ...fields };
      for (const key of Object.keys(event)) if (event[key] == null || event[key] === false) delete event[key];
      events.push({ event, blobs });
      if (page.stores) stored?.();
      return event;
    },
  };
  return page;
}
/** Deps whose top frame answers with `html`, a frame with no answer unless `pay`; screenshots shown unless `hidden`. */
function fakeDeps({ html = '<p>hi</p>', truncated, hidden = false, slowTop = false, pay = true } = {}) {
  const calls = { survey: 0, serialize: [], done: [], screenshot: 0 };
  return {
    calls,
    survey: async () => {
      calls.survey += 1;
      return [
        { frameId: 0, documentId: 'D0', path: [], url: 'https://blog.example.com/admin', top: true, visible: true, children: [{ i: 0, url: 'https://pay.example.org/card', w: 320, h: 160, shown: true }] },
        { frameId: 9, documentId: 'D9', path: [0], url: 'https://pay.example.org/card' },
      ];
    },
    serialize: async (tabId, frame, request) => {
      calls.serialize.push([frame.path, request]);
      if (frame.path.length === 0) {
        if (slowTop) return null;
        return {
          results: [
            { path: [], html: `${html}<iframe src="nc-frame:${request.nonce}:0"></iframe>`, url: 'https://blog.example.com/admin', title: 'Admin', nodes: 40, ms: 12.34, truncated, viewport: { w: 1280, h: 800, dpr: 2, x: 0, y: 300 }, urls: ['https://blog.example.com/a.css'], parts: [], reused: [] },
            { path: [5], html: 'not mine' },
          ],
        };
      }
      if (!pay) return new Promise(() => {});
      return { results: [{ path: [0], html: '<p>card</p>', url: 'https://pay.example.org/card', nodes: 3, urls: [], parts: [], reused: [] }] };
    },
    done: (tabId, frame, nonce, digests) => calls.done.push([frame.path, nonce, digests]),
    shown: async () => !hidden,
    screenshot: async () => {
      calls.screenshot += 1;
      return { data: Buffer.from('RIFF....WEBPVP8 ').toString('base64'), w: 1280, h: 800 };
    },
    hash,
    fits: () => true,
    room: async () => 1e9,
    maskText: (text) => text,
  };
}
const recorder = (deps, opts = {}) => {
  const page = fakePage();
  const assets = new AssetsMap();
  assets.note(entry({ url: 'https://blog.example.com/a.css', digest: D(5), bytes: 50 }));
  let n = 0;
  return {
    page,
    rec: new SnapshotRecorder({ page, assets, snapshots: true, screenshots: true, deps, nonce: () => `NonceNum${++n}`, ...opts }),
  };
};
{
  const deps = fakeDeps();
  const { page, rec } = recorder(deps);
  await rec.want(7, { reason: 'load', of: 'bootaa.1', at: 1000 });
  const [{ event, blobs }, shot] = page.events;
  check('a snapshot is one event of its tab, named after what it followed, with its documents, frames and resources as references and the blobs to store beside it', () => {
    assert.deepEqual(
      { ...event, detail: undefined },
      { id: 'bootaa.1', kind: 'snapshot', t: 1000, tab: 7, frame: 'F0', top: true, url: 'https://blog.example.com/admin', page: 'page_bootaa_3', reason: 'load', of: 'bootaa.1', title: 'Admin', nodes: 43, bytes: event.bytes, ms: 12.3, detail: undefined },
    );
    assert.equal(event.detail.format, 'snapshot/1');
    assert.deepEqual(event.detail.viewport, { w: 1280, h: 800, x: 0, y: 300, dpr: 2 });
    assert.deepEqual(event.detail.frames.map((f) => [f.path, f.url]), [[[0], 'https://pay.example.org/card']]);
    assert.deepEqual(event.detail.resources, [{ url: 'https://blog.example.com/a.css', mimeType: 'text/css', _blob: { digest: D(5), bytes: 50 } }]);
    assert.equal(blobs.length, 2);
    assert.ok(blobs.every((b) => b.have === false && b.encoding === 'text'));
    assert.equal(event.bytes, blobs.reduce((n, b) => n + b.bytes, 0));
    assert.ok(blobs.some((b) => b.payload.includes(`src="../s/${event.detail.frames[0].doc._blob.digest.slice(7)}"`)));
  });
  check("a frame's results are taken only at the path it was asked at; the frames are told the digests of the parts stored", () => {
    assert.ok(!blobs.some((b) => b.payload === 'not mine'));
    assert.deepEqual(deps.calls.done.map(([path, nonce]) => [path, nonce]), [[[], 'NonceNum1'], [[0], 'NonceNum1']]);
    assert.deepEqual(deps.calls.serialize.map(([path, req]) => [path, req.canvasPixels, req.cacheKey]), [[[], 8_000_000, ''], [[0], 8_000_000, '']]);
  });
  check('a page none of whose stylesheets a redirect moved tells the agents of none', () => assert.ok(deps.calls.serialize.every(([, req]) => !('moved' in req))));
  check('a screenshot follows the snapshot, of what it followed, its image a reference to a WebP blob uploaded without a `have`', () => {
    assert.deepEqual(
      { ...shot.event, detail: undefined },
      { id: 'bootaa.2', kind: 'screenshot', t: 1000, tab: 7, top: true, url: 'https://blog.example.com/admin', page: 'page_bootaa_3', reason: 'load', of: 'bootaa.1', w: 1280, h: 800, detail: undefined },
    );
    assert.deepEqual(shot.event.detail.image, { mimeType: 'image/webp', encoding: 'base64', _blob: shot.event.detail.image._blob });
    assert.deepEqual([shot.blobs[0].encoding, shot.blobs[0].have, shot.blobs[0].bytes], ['base64', false, 16]);
  });
}
{
  const deps = fakeDeps();
  const { page, rec } = recorder(deps, { limits: { ...SNAPSHOT_LIMITS, gapMs: 60 }, shots: { ...SCREENSHOT_LIMITS, gapMs: 1000 } });
  await rec.want(7, { reason: 'load', at: 1 });
  const second = rec.want(7, { reason: 'action', of: 'bootaa.9', at: 2 });
  const third = rec.want(7, { reason: 'action', of: 'bootaa.10', at: 3 });
  await Promise.all([second, third]);
  const before = page.events.map(({ event }) => [event.kind, event.reason, event.skipped ?? null]);
  await sleep(120);
  await rec.settled();
  const after = page.events.map(({ event }) => [event.kind, event.of ?? null, event.skipped ?? null]);
  await rec.want(7, { reason: 'manual', at: 4 });
  const manual = page.events.slice(after.length).map(({ event }) => [event.kind, event.reason, event.skipped ?? null]);
  check('a snapshot wanted within its gap waits for it, and one wanted meanwhile takes its place, the one it replaced skipped for the rate', () => {
    assert.deepEqual(before, [
      ['snapshot', 'load', null],
      ['screenshot', 'load', null],
      ['snapshot', 'action', 'rate'],
    ]);
    assert.deepEqual(after.slice(3), [
      ['snapshot', 'bootaa.10', null],
      ['screenshot', 'bootaa.10', 'rate'],
    ]);
  });
  check("Snapshot now does not wait, nor does its screenshot, but a screenshot within its gap otherwise says it was skipped", () => {
    assert.deepEqual(manual, [
      ['snapshot', 'manual', null],
      ['screenshot', 'manual', null],
    ]);
  });
}
{
  const deps = fakeDeps({ truncated: 'time' });
  const { page, rec } = recorder(deps, { limits: { ...SNAPSHOT_LIMITS, gapMs: 10 } });
  rec.screenshots = false;
  await rec.want(7, { reason: 'load', at: 1 });
  const gapAfterOne = rec.gap(rec.tabs.get(7));
  await sleep(25);
  await rec.want(7, { reason: 'route', at: 2 });
  await rec.want(7, { reason: 'action', at: 3 });
  await rec.want(7, { reason: 'manual', at: 4 });
  page.tabs.get(7).document = 2;
  await sleep(15);
  await rec.want(7, { reason: 'action', at: 5 });
  check("a snapshot cut short doubles its document's gap; one cut short twice is snapshotted only at its load and by Snapshot now; the next document starts again", () => {
    assert.equal(gapAfterOne, 20);
    assert.deepEqual(
      page.events.map(({ event }) => [event.reason, event.truncated ?? null]),
      [
        ['load', 'time'],
        ['route', 'time'],
        ['manual', 'time'],
        ['action', 'time'],
      ],
    );
  });
}
{
  const deps = fakeDeps();
  const { page, rec } = recorder(deps, { limits: { ...SNAPSHOT_LIMITS, perCapture: 1, gapMs: 0 } });
  rec.screenshots = false;
  await rec.want(7, { reason: 'load', at: 1000 });
  await rec.want(7, { reason: 'action', at: 2000 });
  await rec.want(7, { reason: 'action', at: 3000 });
  await rec.want(7, { reason: 'action', at: 70_000 });
  check('past the cap, a tab says once a minute that its snapshots are skipped', () => {
    assert.deepEqual(
      page.events.map(({ event }) => [event.t, event.skipped ?? null]),
      [
        [1000, null],
        [2000, 'cap'],
        [70_000, 'cap'],
      ],
    );
  });
}
{
  const hidden = recorder(fakeDeps({ hidden: true }));
  await hidden.rec.want(7, { reason: 'load', at: 1 });
  const slow = recorder(fakeDeps({ slowTop: true }));
  await slow.rec.want(7, { reason: 'load', at: 1 });
  const stuck = recorder(fakeDeps({ pay: false }), { limits: { ...SNAPSHOT_LIMITS, waitMs: 20 } });
  stuck.rec.screenshots = false;
  await stuck.rec.want(7, { reason: 'load', at: 1 });
  const elsewhere = recorder(fakeDeps());
  elsewhere.page.tabs.get(7).url = 'https://other.example.org/';
  await elsewhere.rec.want(7, { reason: 'load', at: 1 });
  await elsewhere.rec.shot(7, { reason: 'load', at: 1 });
  check('a tab not shown has its screenshot skipped as hidden; a top frame that does not answer is a snapshot skipped for the time; a frame that does not answer is left out after a second', () => {
    assert.deepEqual(hidden.page.events.map(({ event }) => [event.kind, event.skipped ?? null]), [['snapshot', null], ['screenshot', 'hidden']]);
    assert.deepEqual(slow.page.events.map(({ event }) => [event.kind, event.skipped ?? null]), [['snapshot', 'timeout']]);
    const [only] = stuck.page.events;
    assert.equal(only.event.detail.frames, undefined);
    assert.ok(only.blobs[0].payload.includes('src="about:blank" data-nc-missing=""'));
  });
  check('nothing is snapshotted or screenshotted of a tab whose page is not on the page sites', () => assert.deepEqual(elsewhere.page.events, []));
}
{
  // The tab moves to a site the capture does not record while a snapshot
  // or a screenshot of it is under way.
  const surveyed = fakeDeps();
  const survey = surveyed.survey;
  surveyed.survey = async () => (await survey()).map((f) => (f.top ? { ...f, url: 'https://bank.example.test/' } : f));
  const early = recorder(surveyed);
  await early.rec.want(7, { reason: 'load', at: 1 });
  const moving = fakeDeps();
  const serialize = moving.serialize;
  const late = recorder(moving);
  moving.serialize = async (tabId, frame, request) => {
    const reply = await serialize(tabId, frame, request);
    if (frame.path.length === 0) Object.assign(late.page.tabs.get(7), { url: 'https://bank.example.test/', document: 2 });
    return reply;
  };
  await late.rec.want(7, { reason: 'load', at: 1 });
  const shooting = fakeDeps();
  const shoot = recorder(shooting);
  shoot.rec.snapshots = false;
  shooting.screenshot = async () => {
    Object.assign(shoot.page.tabs.get(7), { url: 'https://bank.example.test/', document: 2 });
    return { data: Buffer.from('RIFF....WEBPVP8 ').toString('base64'), w: 1280, h: 800 };
  };
  await shoot.rec.shot(7, { reason: 'action', at: 1 });
  check('a top frame the survey finds on a site the capture does not record, or a tab that moved to one while it was serialized or its screenshot taken, records nothing', () => {
    assert.deepEqual(early.page.events, []);
    assert.deepEqual(late.page.events, []);
    assert.deepEqual(shoot.page.events, []);
  });
}
{
  const deps = fakeDeps();
  const { page, rec } = recorder(deps, { shots: { ...SCREENSHOT_LIMITS, perCapture: 1, gapMs: 0 } });
  rec.snapshots = false;
  await rec.shot(7, { reason: 'action', of: 'bootaa.4', at: 10 });
  await rec.shot(7, { reason: 'action', at: 20 });
  await rec.shot(7, { reason: 'action', at: 30 });
  deps.screenshot = async () => ({ skipped: 'timeout' });
  const timedOut = recorder(deps).rec;
  timedOut.snapshots = false;
  await timedOut.shot(7, { reason: 'action', at: 40 });
  check("with snapshots off a screenshot follows an outline; past the cap it says once a minute that it was skipped; one Chrome did not answer in time says so", () => {
    assert.deepEqual(page.events.map(({ event }) => [event.t, event.of ?? null, event.skipped ?? null]), [[10, 'bootaa.4', null], [20, null, 'cap']]);
    assert.deepEqual(timedOut.page.events.map(({ event }) => event.skipped), ['timeout']);
  });
}
{
  // Stop waits a bounded time for its snapshots: one not done by then is
  // recorded as not taken, for the time, and never recorded after.
  const slowDeps = fakeDeps();
  const serialize = slowDeps.serialize;
  slowDeps.serialize = async (...args) => {
    await sleep(150);
    return serialize(...args);
  };
  const slow = recorder(slowDeps);
  await slow.rec.final([7], 30);
  const atStop = slow.page.events.map(({ event }) => [event.kind, event.reason, event.skipped ?? null]);
  await sleep(250);
  const shotDeps = fakeDeps();
  shotDeps.screenshot = async () => {
    await sleep(150);
    return { data: Buffer.from('RIFF....WEBPVP8 ').toString('base64'), w: 1280, h: 800 };
  };
  const shooting = recorder(shotDeps);
  await shooting.rec.final([7], 60);
  const shotAtStop = shooting.page.events.map(({ event }) => [event.kind, event.reason, event.skipped ?? null]);
  const quick = recorder(fakeDeps());
  await quick.rec.final([7], 1000);
  await sleep(250);
  check("Stop's snapshot not done in time is recorded as skipped for the time, and nothing of it after; one done whose screenshot is not has the screenshot skipped", () => {
    assert.deepEqual(atStop, [['snapshot', 'stop', 'timeout']]);
    assert.deepEqual(slow.page.events.map(({ event }) => [event.kind, event.reason, event.skipped ?? null]), atStop);
    assert.deepEqual(shotAtStop, [
      ['snapshot', 'stop', null],
      ['screenshot', 'stop', 'timeout'],
    ]);
    assert.deepEqual(shooting.page.events.length, 2);
    assert.deepEqual(quick.page.events.map(({ event }) => [event.kind, event.reason, event.skipped ?? null]), [
      ['snapshot', 'stop', null],
      ['screenshot', 'stop', null],
    ]);
    assert.equal(quick.rec.closed, true);
  });
}

{
  // A dashboard of 3,000 small canvases: each a part of its own.
  const deps = fakeDeps();
  const many = 3000;
  deps.serialize = async (tabId, frame, request) => ({
    results: [
      {
        path: [],
        html: Array.from({ length: many }, (_, i) => `<canvas data-nc-canvas="webp" style="background-image:url(&quot;../b/nc-part:${request.nonce}:${i}.webp&quot;)"></canvas>`).join(''),
        url: 'https://blog.example.com/admin',
        nodes: many,
        urls: [],
        parts: Array.from({ length: many }, (_, i) => ({ part: `nc-part:${request.nonce}:${i}`, mimeType: 'image/webp', encoding: 'base64', data: Buffer.from(`RIFF${i}WEBP`).toString('base64') })),
        reused: [],
      },
    ],
  });
  deps.survey = async () => [{ frameId: 0, documentId: 'D0', path: [], url: 'https://blog.example.com/admin', top: true, visible: true, children: [] }];
  const { page, rec } = recorder(deps);
  rec.screenshots = false;
  await rec.want(7, { reason: 'load', at: 1 });
  const [{ event, blobs }] = page.events;
  const doc = blobs.find((b) => b.digest === event.detail.doc._blob.digest).payload;
  check('a snapshot names at most SNAPSHOT_LIMITS.parts parts, the rest missing in its document, so that its event fits 256 KiB with its documents', () => {
    assert.ok(Buffer.byteLength(JSON.stringify(event)) <= SNAPSHOT_MAX_BYTES, `${Buffer.byteLength(JSON.stringify(event))} bytes`);
    assert.equal(SNAPSHOT_LIMITS.parts, 1000);
    assert.equal(event.detail.parts.length, SNAPSHOT_LIMITS.parts);
    assert.equal((doc.match(/\.\.\/b\/missing-\d+\.webp/g) ?? []).length, many - SNAPSHOT_LIMITS.parts);
    assert.equal(blobs.length, 1 + SNAPSHOT_LIMITS.parts);
  });
}

{
  // A snapshot the queue could not store: its agents are not told of its
  // parts, and write its sheets again in the next one, whose parts then go
  // with it, rather than naming blobs the capture does not have.
  const deps = fakeDeps();
  const { page, rec } = recorder(deps);
  rec.screenshots = false;
  page.stores = false;
  await rec.want(7, { reason: 'load', at: 1 });
  check('an agent is told the digests of a snapshot only once it is stored', () => {
    assert.equal(page.events.filter(({ event }) => event.kind === 'snapshot').length, 1);
    assert.deepEqual(deps.calls.done, []);
  });
}

{
  // A document larger than one blob op carries: cut there, rather than thrown away.
  const ROOM = 3000;
  const fitsRoom = (blob) => (blob.encoding === 'text' ? jsonStringBytes(blob.payload) <= ROOM : blob.payload.length <= ROOM);
  const deps = fakeDeps();
  deps.survey = async () => [
    { frameId: 0, documentId: 'D0', path: [], url: 'https://blog.example.com/admin', top: true, visible: true, children: [{ i: 0, url: 'https://blog.example.com/f', w: 300, h: 150, shown: true }] },
    { frameId: 9, documentId: 'D9', path: [0], url: 'https://blog.example.com/f' },
  ];
  deps.serialize = async (tabId, frame, request) => {
    deps.calls.serialize.push([frame.path, request]);
    if (frame.path.length) return { results: [{ path: [0], html: '<p>frame</p>', url: 'https://blog.example.com/f', nodes: 1, urls: [], parts: [], reused: [] }] };
    const rows = Array.from({ length: 400 }, (_, i) => `<p class="row">Row "${i}" é</p>`).join('');
    return {
      results: [
        {
          path: [],
          html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"></head><body>${rows}<iframe src="nc-frame:${request.nonce}:0"></iframe><link rel="stylesheet" href="../b/nc-part:${request.nonce}:0.css"></body></html>`,
          url: 'https://blog.example.com/admin',
          nodes: 404,
          urls: [],
          parts: [{ part: `nc-part:${request.nonce}:0`, mimeType: 'text/css', text: '.late { color: red }' }],
          reused: [],
        },
      ],
    };
  };
  deps.fits = fitsRoom;
  deps.blobRoom = () => ROOM;
  const { page, rec } = recorder(deps);
  rec.screenshots = false;
  await rec.want(7, { reason: 'load', at: 1 });
  const [{ event, blobs } = {}] = page.events;
  const doc = blobs?.find((b) => b.digest === event.detail.doc._blob.digest)?.payload ?? '';
  check("a document larger than one upload carries is cut there, at a tag, said to be cut short (bytes), and what it no longer names is left out; the agent is asked to stop there too", () => {
    assert.equal(event?.skipped, undefined, JSON.stringify(event));
    assert.equal(event.truncated, 'bytes');
    assert.ok(jsonStringBytes(doc) <= ROOM, String(jsonStringBytes(doc)));
    assert.ok(doc.startsWith('<!DOCTYPE html><html data-nc-truncated="bytes" lang="en"><head>') && doc.endsWith('</p>'), doc.slice(0, 80) + ' … ' + doc.slice(-40));
    assert.deepEqual([event.detail.frames, event.detail.parts], [undefined, undefined]);
    assert.equal(blobs.length, 1);
    assert.ok(deps.calls.done.length && deps.calls.done.every(([, , digests]) => Object.keys(digests).length === 0), 'no part the agents would name later without its blob');
    assert.equal(deps.calls.serialize[0][1].chars, ROOM);
  });
  check("a snapshot cut to fit doubles its document's gap, as one the walk cut short does", () => assert.equal(rec.gap(rec.tabs.get(7)), 2 * SNAPSHOT_LIMITS.gapMs));
}

{
  // The page's stylesheets a redirect served from another URL, which the agents resolve a sheet a script changed against.
  const P = 'page_bootaa_3';
  const assets = new AssetsMap();
  assets.note(entry({ url: 'https://blog.example.com/a.css', digest: D(5), page: P }));
  assets.note(entry({ url: 'https://blog.example.com/old.css?token=[masked]', status: 302, redirect: '/hop.css', page: P }));
  assets.note(entry({ url: 'https://blog.example.com/hop.css', status: 301, redirect: 'https://blog.example.com/v2/new.css', page: P }));
  assets.note(entry({ url: 'https://blog.example.com/v2/new.css', digest: D(6), page: P }));
  assets.note(entry({ url: 'https://blog.example.com/old.png', type: 'Image', status: 302, redirect: '/v2/new.png', page: P }));
  assets.note(entry({ url: 'https://blog.example.com/v2/new.png', type: 'Image', mime: 'image/png', digest: D(7), page: P }));
  assets.note(entry({ url: 'https://blog.example.com/gone.css', status: 302, redirect: '/nowhere.css', page: P }));
  assets.note(entry({ url: 'https://blog.example.com/other.css', status: 302, redirect: '/v2/other.css', page: 'page_bootaa_2' }));
  assets.note(entry({ url: 'https://blog.example.com/v2/other.css', digest: D(8), page: 'page_bootaa_2' }));
  const deps = fakeDeps();
  const rec = new SnapshotRecorder({ page: fakePage(), assets, snapshots: true, deps, nonce: () => 'NonceNumM' });
  await rec.want(7, { reason: 'load', at: 1 });
  const moved = { 'https://blog.example.com/old.css?token=[masked]': 'https://blog.example.com/v2/new.css', 'https://blog.example.com/hop.css': 'https://blog.example.com/v2/new.css' };
  check("every agent is told where a redirect served each of its page's stylesheets from, by the URL asked for, as the assets map keeps it: none of another page's, no image, none whose body was not stored, at most SNAPSHOT_LIMITS.movedSheets", () => {
    assert.deepEqual(deps.calls.serialize.map(([path, req]) => [path, req.moved]), [[[], moved], [[0], moved]]);
    assert.equal(SNAPSHOT_LIMITS.movedSheets, 100);
    assert.deepEqual(assets.movedSheets(P, { max: 1 }), { 'https://blog.example.com/old.css?token=[masked]': 'https://blog.example.com/v2/new.css' });
    assert.deepEqual(assets.movedSheets('page_bootaa_9'), {});
  });
}

console.log(results.join('\n'));
console.log(process.exitCode ? '\nsome checks failed' : `\nall ${results.length} checks passed`);
