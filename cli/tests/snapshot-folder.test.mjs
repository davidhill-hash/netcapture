// A snapshot as a folder (cli/lib/snapshot-folder.mjs), with the CSS
// rewriter it uses (cli/lib/css-urls.mjs) and the web UI's ZIP of it
// (cli/lib/zip-store.mjs): the r/ rewrite of resources in the reversible
// layout, a query and a file with no extension included, the frames'
// documents, the meta CSP in every document, stylesheets' own URLs, the
// cross-capture fallback, --urls original, and the ZIP read back by unzip.
// That the folder opens from disk with no network request is checked in
// Chrome (test/e2e/scenarios/full-site.mjs).
//
//   node cli/tests/snapshot-folder.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cssUrls, rewriteCssUrls, scanCssUrls, unescapeCss } from '../lib/css-urls.mjs';
import { SNAPSHOT_CSP, buildSnapshotFolder, extensionOf, inertDocument, layoutKey, layoutSheet, originalUrl, resourcePath, snapshotParts } from '../lib/snapshot-folder.mjs';
import { crc32, zipFiles } from '../lib/zip-store.mjs';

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

const enc = new TextEncoder();
const dec = new TextDecoder();
const digestOf = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const hex = (digest) => digest.slice(7);

// --- the CSS rewriter -------------------------------------------------------------
check('url() in its three forms and @import with a string are rewritten against the stylesheet, a fragment alone and data: left', () => {
  const css = `@import "a.css"; @import 'b.css' print; .x { background: url(img/x.png?v=1) } .y { background: url( "../y.png#h" ) } .z { mask: url('#m') } .d { background: url(data:image/png;base64,AA==) }`;
  const out = rewriteCssUrls(css, 'https://blog.example.com/css/site.css', (abs) => `<${abs}>`);
  assert.equal(
    out,
    '@import "<https://blog.example.com/css/a.css>"; @import "<https://blog.example.com/css/b.css>" print; .x { background: url("<https://blog.example.com/css/img/x.png?v=1>") } .y { background: url("<https://blog.example.com/y.png#h>") } .z { mask: url(\'#m\') } .d { background: url(data:image/png;base64,AA==) }',
  );
  assert.deepEqual(cssUrls(css, 'https://blog.example.com/css/site.css'), [
    'https://blog.example.com/css/a.css',
    'https://blog.example.com/css/b.css',
    'https://blog.example.com/css/img/x.png?v=1',
    'https://blog.example.com/y.png',
  ]);
  assert.equal(rewriteCssUrls('a { b: url(x.png) }', 'https://blog.example.com/', () => null), 'a { b: url(x.png) }');
  assert.equal(unescapeCss('\\3c /style\\3e \\"'), '</style>"');
});

// What a recorded stylesheet holds is the page's, and may be written to cost as
// much as it can: reading it looks at each character a few times at most,
// whatever it is, so that a sheet cannot stall a server, a tab or the CLI.
{
  const SIZE = 1 << 20;
  const fill = (unit) => unit.repeat(Math.ceil(SIZE / unit.length));
  const sheets = {
    'url(': fill('url('),
    'url(a': fill('url(a'),
    'url( ': fill('url( '),
    'url(" then no close': fill('url("'),
    'url(\' and url(" in turn': fill(`url('url("`),
    'url("\\': fill('url("\\'),
    'a space run': `url(${' '.repeat(SIZE)}`,
    'space runs after each url(': fill(`url(${' '.repeat(512)}`),
    'a space run before no )': `url(a${' '.repeat(SIZE)}`,
    'a string never closed': `url("${'a'.repeat(SIZE)}`,
    'backslashes': `url("${'\\'.repeat(SIZE)}`,
    '@import': fill('@import '),
    '@import "': fill('@import "'),
    '@import and a space run': `@import${' '.repeat(SIZE)}`,
    '@import, a space run, and again': fill(`@import${' '.repeat(512)}`),
  };
  for (const [name, text] of Object.entries(sheets)) {
    check(`a sheet of ${name} is read in time linear in its length`, () => {
      const { steps } = scanCssUrls(text);
      assert.ok(steps <= 4 * text.length, `${steps} steps for ${text.length} characters`);
    });
  }
  // Such a sheet of 1 MB is a matter of hours to a backtracking pattern: run apart, to be stopped.
  const module = new URL('../lib/css-urls.mjs', import.meta.url).href;
  const script = `import { rewriteCssUrls } from ${JSON.stringify(module)}; rewriteCssUrls('url('.repeat(262144), 'https://blog.example.com/a.css', () => 'x'); rewriteCssUrls('url(' + ' '.repeat(1048576), 'https://blog.example.com/a.css', () => 'x');`;
  check('and rewritten, whole, within a minute on the slowest machine', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 60_000, stdio: 'pipe' });
  });
}
check('a url() is read as a browser reads it: a bare one ends at white space, ( or a quote, a string at its quote, past its escapes', () => {
  const names = (css) => scanCssUrls(css).tokens.map((t) => t.raw);
  assert.deepEqual(names('url(a.png) URL( b.png ) url("c\\".png") url(\'d)e.png\') url()'), ['a.png', 'b.png', 'c\\".png', 'd)e.png', '']);
  assert.deepEqual(names('url(a(b.png) url(a b.png) url(a"b.png) url("a\nb.png") url("a" b)'), []);
  assert.deepEqual(names('@import "a.css"; @import\n\'b.css\'; @import url(c.css); @import d.css; @import"e.css"'), ['a.css', 'b.css', 'c.css']);
  assert.deepEqual(names('url("unclosed url(ok.png)'), ['ok.png']);
  assert.equal(rewriteCssUrls('@import\t"a.css"; b { c: url( \'d.png\' ) }', 'https://blog.example.com/', (abs) => abs.slice(8)), '@import\t"blog.example.com/a.css"; b { c: url("blog.example.com/d.png") }');
});

// --- the layout -------------------------------------------------------------------
check("the resource layout is the extension's, reversible, a query after %3F, a ? in it as %3F, its fragment apart", () => {
  assert.equal(resourcePath('https://blog.example.com:8443/a/b.css?v=1&t=2'), '../w/https/blog.example.com:8443/a/b.css%3Fv=1&t=2');
  assert.equal(resourcePath('http://cdn.example.com/x?y?z'), '../w/http/cdn.example.com/x%3Fy%3Fz');
  assert.equal(resourcePath('data:text/css,a'), null);
  assert.deepEqual(originalUrl('../w/https/blog.example.com:8443/a/b.css%3Fv=1&t=2#frag'), ['https://blog.example.com:8443/a/b.css?v=1&t=2', '#frag']);
  assert.deepEqual(originalUrl('../w/http/cdn.example.com/x%3Fy%3Fz'), ['http://cdn.example.com/x?y?z', '']);
  assert.equal(originalUrl('../w/ftp/x/y'), null);
  assert.deepEqual([extensionOf('text/css; charset=utf-8'), extensionOf('font/woff2'), extensionOf('image/svg+xml'), extensionOf('application/x-unknown')], ['css', 'woff2', 'svg', 'bin']);
});

// --- what the snapshot viewer serves (lib/view.ts) ------------------------------------
check('a path of the layout as a browser asks for it is the key the viewer finds it by, whether its query came after %3F or as a real one', () => {
  const written = resourcePath('https://blog.example.com:8443/a/b.css?v=1&t={2}`x')?.slice('../w/'.length);
  // A browser percent-encodes in a path what a query keeps as it is.
  const asked = new URL(written, 'https://netcapture.example.com/view/t/w/').pathname.slice('/view/t/w/'.length);
  assert.notEqual(asked, written);
  assert.equal(layoutKey(written), layoutKey(asked));
  assert.equal(layoutKey('https/blog.example.com:8443/a/b.css', '?v=1&t={2}`x'), layoutKey(written));
  assert.equal(layoutKey('http/cdn.example.com/x', '?y?z'), layoutKey('http/cdn.example.com/x%3Fy%3Fz'));
  assert.equal(layoutKey('https/blog.example.com/a/../b.css'), 'https/blog.example.com/b.css');
  // Nothing outside w/.
  assert.equal(layoutKey('../s/abc'), null);
  assert.equal(layoutKey('https/../../s/abc'), null);
  assert.equal(layoutKey(''), null);
});
check("a stylesheet the viewer serves names every URL it holds in the layout under the viewer's path, resolved where it was served from, a fragment kept, data: and what is not http(s) left", () => {
  const css = `@import "theme.css"; .a { background: url(../img/a.png?v=2#x) } .b { background: url(/root.png) } .c { src: url(https://cdn.example.com/f.woff2) } .d { background: url(data:image/png;base64,AA==) } .e { mask: url('#m') } .f { background: url(chrome://x/y) }`;
  const out = layoutSheet(css, 'https://cdn.example.com/moved/css/site.css', '/view/T/w/');
  assert.equal(
    out,
    `@import "/view/T/w/https/cdn.example.com/moved/css/theme.css"; .a { background: url("/view/T/w/https/cdn.example.com/moved/img/a.png%3Fv=2#x") } .b { background: url("/view/T/w/https/cdn.example.com/root.png") } .c { src: url("/view/T/w/https/cdn.example.com/f.woff2") } .d { background: url(data:image/png;base64,AA==) } .e { mask: url('#m') } .f { background: url(chrome://x/y) }`,
  );
});
check('a document the viewer serves has no <meta http-equiv>, in any case, and no live link: <a> and <area> keep their href as data-nc-live-href', () => {
  const html = `<!DOCTYPE html><meta charset="utf-8"><META HTTP-EQUIV=refresh content="0;url=https://evil.example.com/"><meta http-equiv="Content-Security-Policy" content="default-src *"><a data-nc-href="https://blog.example.com/a">kept</a><A HREF="https://evil.example.com/x">live</A><a\nhref='/y' title="t">y</a><area shape=rect href=https://evil.example.com/z><svg><a xlink:href="https://evil.example.com/s"><text>s</text></a></svg><abbr href="x">not a link</abbr><!-- <a title=" --><a href="https://evil.example.com/after-comment">c</a><link rel=stylesheet href="../b/x.css">`;
  const out = inertDocument(html);
  assert.ok(!/http-equiv/i.test(out), out);
  assert.ok(!/<(?:a|area)\b[^>]*\s(?:xlink:)?href=/i.test(out), out);
  assert.equal((out.match(/data-nc-live-href/g) ?? []).length, 5, out);
  for (const kept of ['data-nc-href="https://blog.example.com/a"', '<abbr href="x">', '<link rel=stylesheet href="../b/x.css">', '<meta charset="utf-8">', 'data-nc-live-href="https://evil.example.com/x"']) assert.ok(out.includes(kept), kept);
  // A document page/snapshot.js wrote comes out as it went in.
  const clean = '<!DOCTYPE html><meta charset="utf-8"><a data-nc-href="https://blog.example.com/">a</a><form data-nc-action="https://blog.example.com/x"></form>';
  assert.equal(inertDocument(clean), clean);
});
check('nor an animation that would give a link an href, however it is spelled; any other animation is left alone', () => {
  const html = `<svg><a><animate attributeName="href" to="https://evil.example.com/a"/><text>a</text></a><a><set attributename=xlink:href to=https://evil.example.com/b /><text>b</text></a><a><ANIMATE AttributeName='hr&#101;f' to="https://evil.example.com/c"/><text>c</text></a><rect><animate attributeName="opacity" values="0;1" dur="1s"/></rect></svg>`;
  const out = inertDocument(html);
  assert.ok(!/attributename=["']?(?:xlink:)?hr/i.test(out), out);
  assert.equal((out.match(/data-nc-live-animated/g) ?? []).length, 3, out);
  assert.ok(out.includes('<animate attributeName="opacity" values="0;1" dur="1s"/>'), out);
});

// What only the tree a parser builds could tell: whether a browser reads a
// tag at all depends on what comes before it, a comment, raw text or a quote,
// and each of these is one a scan that follows the tags would pass over.
{
  const url = 'https://evil.example.com/x';
  const link = `<a href=${url}>x</a>`;
  const hidden = {
    'an abrupt comment': `<!-->${link}`,
    'an abrupt comment with a dash': `<!--->${link}`,
    'a comment that ends --!>': `<!-- a --!>${link}`,
    'a comment opening in a title': `<title><!--</title>${link}`,
    'a comment opening in a style': `<style>/*<!--*/</style>${link}`,
    'a comment opening in an attribute': `<img alt="<!--">${link}`,
    'a tag opening in an attribute': `<img alt="<a x='">${link}<img alt="'>">`,
    'a tag opening in a single-quoted attribute': `<p title='<a x="'>${link}`,
    'a tag opening in a textarea': `<textarea><a x='</textarea>${link}'`,
    'a tag opening in a script': `<script>'<a x="'</script>${link}<p title='"'>`,
    'a style of SVG, which is no raw text there': `<svg><style></svg>${link}`,
    'a style of SVG, then a comment opening in a style': `<svg><style></svg><style><!--</style>${link}`,
    'a CDATA section of SVG holding a comment': `<svg><![CDATA[ > <!-- ]]>${link}</svg>`,
    'a bogus comment': `<!a x='>${link}'`,
    'an attribute with no space before it': `<a id="a"href=${url}>x</a>`,
    'a slash before it': `<a/href=${url}>x</a>`,
  };
  for (const [name, html] of Object.entries(hidden)) {
    check(`a live link after ${name} is renamed`, () => {
      const out = inertDocument(html);
      assert.ok(out.includes(`data-nc-live-href=${url}`), out);
      assert.ok(!/[\s/"']href=/i.test(out.replaceAll('data-nc-live-href=', '')), out);
    });
  }
  check('and a refresh or a policy behind a quote, a comment or a title loses its http-equiv, in the folder too', () => {
    for (const html of [`<p title='<meta x="'><meta http-equiv=refresh content="0;url=${url}">`, `<!--><meta http-equiv=refresh content="0;url=${url}">`, `<title><!--</title><META HTTP-EQUIV=refresh content="0;url=${url}">`]) {
      assert.ok(!/http-equiv/i.test(inertDocument(html)), html);
    }
  });
  check('and one that would only appear once another was taken out of the middle of it is no tag either', () => {
    const out = inertDocument(`<me<meta http-equiv=x>ta http-equiv=refresh content="0;url=${url}"><a hr<meta http-equiv=x>ef=${url}>`);
    assert.ok(!/<meta[\s/][^>]*http-equiv/i.test(out) && !/<a\s[^>]*\shref=/i.test(out), out);
  });
  const animated = inertDocument(`<svg><!--><a><set attributeName=href to=${url} /></a></svg>`);
  check('and an animation of an href behind any of them', () => assert.ok(animated.includes('data-nc-live-animated=href'), animated));
  check('what a document holds as text is not read for what is not a tag', () => {
    const clean = '<p title="href=x">a href=b</p><abbr href="x">c</abbr><image href="d"></image><link href="e">';
    assert.equal(inertDocument(clean), clean);
  });
  // Written to cost as much as a scan can be made to: it holds all of it in one pass, or takes hours.
  const module = new URL('../lib/snapshot-folder.mjs', import.meta.url).href;
  const hostile = [`'<a '.repeat(350000)`, `'<a/a='.repeat(170000)`, `'<a x="'.repeat(170000)`, `'<a/x=\\''.repeat(150000)`, `'<meta '.repeat(170000)`, `'<set/attributeName='.repeat(50000)`, `'<a x=\\'"'.repeat(120000)`];
  check('and a document of a million characters written against it is read in time linear in its length', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `import { inertDocument } from ${JSON.stringify(module)}; for (const text of [${hostile.join(',')}]) inertDocument(text);`], { timeout: 60_000, stdio: 'pipe' });
  });
}

// --- a folder ---------------------------------------------------------------------
const B = 'https://blog.example.com';
const css = '.a { background: url(img/dot.png) } @import url("/missing.css");';
const font = 'woff2 bytes';
const png = 'png bytes';
const other = 'logo bytes';
const style = '.style { color: black }';
const part = `.big { background: url("../w/https/blog.example.com/img/dot.png") }`;
const frameHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><p>frame</p></body></html>';
const frameDigest = digestOf(frameHtml);
const top = [
  '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=https://blog.example.com/admin; t=1">',
  `<link rel="stylesheet" href="../w/https/blog.example.com/css/site.css%3Fv=3&amp;t=x">`,
  `<link rel="stylesheet" href="../w/https/blog.example.com/style">`,
  `<link rel="stylesheet" href="../b/${hex(digestOf(part))}.css">`,
  '</head><body>',
  `<div style="background:url(&quot;../w/https/blog.example.com/img/dot.png&quot;)"></div>`,
  `<img src="../w/https/cdn.example.com/logo.png">`,
  `<img src="../w/https/blog.example.com/gone.png">`,
  `<a data-nc-href="https://blog.example.com/next?x=1&amp;y=2">Next</a><form data-nc-action="https://blog.example.com/save"><button data-nc-formaction="https://blog.example.com/alt">Go</button></form>`,
  `<img data-nc-srcset="https://blog.example.com/a.png 1x" src="../w/https/blog.example.com/img/dot.png">`,
  `<iframe src="../s/${hex(frameDigest)}"></iframe>`,
  '<p>text that says ../w/ is left</p>',
  '</body></html>',
].join('');
const topDigest = digestOf(top);
const blobs = new Map(
  [
    [top],
    [frameHtml],
    [css],
    [font],
    [png],
    [style],
    [part],
    [other],
  ].map(([text]) => [digestOf(text), enc.encode(text)]),
);
const event = {
  kind: 'snapshot',
  url: `${B}/admin`,
  detail: {
    doc: { mimeType: 'text/html', _blob: { digest: topDigest, bytes: 1 } },
    frames: [{ path: [0], url: `${B}/frame`, doc: { mimeType: 'text/html', _blob: { digest: frameDigest, bytes: 1 } } }, { path: 'x', doc: { _blob: { digest: 'sha256:nope' } } }],
    parts: [{ mimeType: 'text/css', _blob: { digest: digestOf(part), bytes: 1 } }],
    resources: [
      { url: `${B}/css/site.css?v=3&t=x`, mimeType: 'text/css', _blob: { digest: digestOf(css), bytes: 1 } },
      { url: `${B}/css/img/dot.png`, mimeType: 'image/png', _blob: { digest: digestOf(png), bytes: 1 } },
      { url: `${B}/img/dot.png`, mimeType: 'image/png', _blob: { digest: digestOf(png), bytes: 1 } },
      { url: `${B}/style`, mimeType: 'text/css', _blob: { digest: digestOf(style), bytes: 1 } },
      { url: `${B}/fonts/a.woff2`, mimeType: 'font/woff2', _blob: { digest: digestOf(font), bytes: 1 } },
      { url: 'javascript:alert(1)', mimeType: 'text/css', _blob: { digest: digestOf(css), bytes: 1 } },
    ],
  },
};
const asked = [];
const fallback = async (urls) => {
  asked.push(...urls);
  return new Map([[`https://cdn.example.com/logo.png`, { digest: digestOf(other), mimeType: 'image/png', capture: '20261020-100000-earlier' }]]);
};
const folder = await buildSnapshotFolder(event, { blob: async (d) => blobs.get(d) ?? null, fallback, capture: '20261029-100000-blog' });
const files = new Map(folder.files.map((f) => [f.path, dec.decode(f.bytes)]));
const topOut = files.get(`s/${hex(topDigest)}.html`);
const file = (text) => `r/${hex(digestOf(text))}`;

check('what a snapshot names is read from its detail, and what is malformed left out', () => {
  const parts = snapshotParts(event);
  assert.deepEqual(parts.docs.map((d) => d.path), [[], [0]]);
  assert.ok(!parts.resources.has('javascript:alert(1)'));
});
check('the folder holds index.html, the frame documents in s/, every file in r/ by its digest and type, urls.json and missing.txt', () => {
  assert.deepEqual(
    [...files.keys()].sort(),
    [
      'index.html',
      'missing.txt',
      `${file(css)}.css`,
      `${file(other)}.png`,
      `${file(png)}.png`,
      `${file(part)}.css`,
      `${file(style)}.css`,
      `s/${hex(frameDigest)}.html`,
      `s/${hex(topDigest)}.html`,
      'urls.json',
    ].sort(),
  );
  assert.match(files.get('index.html'), new RegExp(`url=s/${hex(topDigest)}\\.html#nc-scroll`));
  assert.deepEqual([folder.index, folder.frames, folder.resources], [`s/${hex(topDigest)}.html`, 1, 5]);
});
check("each ../w/ path is the file its body is in, a query's and an extensionless one's too, in an attribute, a style attribute and CSS; a part's ../b/ is in r/; a frame its document", () => {
  assert.ok(topOut.includes(`href="../${file(css)}.css"`), topOut);
  assert.ok(topOut.includes(`href="../${file(style)}.css"`));
  assert.ok(topOut.includes(`href="../${file(part)}.css"`));
  assert.ok(topOut.includes(`url(&quot;../${file(png)}.png&quot;)`));
  assert.ok(topOut.includes(`<iframe src="${hex(frameDigest)}.html">`));
  assert.ok(files.get(`${file(part)}.css`).includes(`url("../${file(png)}.png")`));
});
check("a stylesheet's own URLs are resolved against its URL and named by their files beside it; one no capture stored stays as it was, and is missing", () => {
  const sheet = files.get(`${file(css)}.css`);
  assert.ok(sheet.includes(`url("${hex(digestOf(png))}.png")`), sheet);
  assert.ok(sheet.includes('@import url("/missing.css")'), sheet);
  assert.deepEqual(folder.missing, [`${B}/gone.png`, `${B}/missing.css`]);
  assert.equal(files.get('missing.txt'), `${B}/gone.png\n${B}/missing.css\n`);
});
check('what the snapshot names and its capture did not store is looked for in other captures, said in urls.json, and counted', () => {
  assert.deepEqual(asked.sort(), [`${B}/gone.png`, `${B}/missing.css`, 'https://cdn.example.com/logo.png'].sort());
  assert.ok(topOut.includes(`src="../${file(other)}.png"`));
  const listed = JSON.parse(files.get('urls.json'));
  assert.deepEqual(listed[`${file(other)}.png`], { url: 'https://cdn.example.com/logo.png', urls: ['https://cdn.example.com/logo.png'], capture: '20261020-100000-earlier' });
  // One body at two URLs is one file, which says both.
  assert.deepEqual(listed[`${file(png)}.png`].urls.sort(), [`${B}/css/img/dot.png`, `${B}/img/dot.png`]);
  assert.deepEqual(listed[`s/${hex(frameDigest)}.html`], { url: `${B}/frame`, frame: [0] });
  assert.deepEqual([...folder.fromOther], [['20261020-100000-earlier', 1]]);
});
check('every document carries the CSP of the folder, before any of its own markup, which lets nothing load from the network or run', () => {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_CSP}">`;
  for (const [path, text] of files) if (path.endsWith('.html')) assert.ok(text.includes(meta), path);
  assert.ok(topOut.startsWith(`<!DOCTYPE html>${meta}<html><head><meta charset="utf-8">`), topOut.slice(0, 400));
  assert.ok(SNAPSHOT_CSP.startsWith("default-src 'none';") && !/script-src|connect-src|\*/.test(SNAPSHOT_CSP));
});
{
  // A page that moved its head after its body, and a refresh planted in it
  // (written as the serializer should never write one): the CSP still goes
  // where the parser puts it in the head, and no other http-equiv is left.
  const moved = [
    '<!DOCTYPE html><html><body><p>first</p>',
    '<META HTTP-EQUIV="refresh" content="0; url=https://other.example.test/">',
    '<meta content="a" http-equiv=refresh>',
    '<meta a=b"c content=">" http-equiv="refresh">',
    '<p>http-equiv in text stays</p></body>',
    '<head><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=https://blog.example.com/; t=1"><meta http-equiv="Set-Cookie" content="a=b"></head></html>',
  ].join('');
  const quirks = '<html><head><meta http-equiv="refresh" content="0"></head><body>q</body></html>';
  const docs = new Map([moved, quirks].map((text) => [digestOf(text), enc.encode(text)]));
  const shot = (text) => ({ kind: 'snapshot', url: `${B}/`, detail: { doc: { mimeType: 'text/html', _blob: { digest: digestOf(text), bytes: 1 } } } });
  const outOf = async (text) => {
    const built = await buildSnapshotFolder(shot(text), { blob: async (d) => docs.get(d) ?? null });
    return dec.decode(built.files.find((f) => f.path === `s/${hex(digestOf(text))}.html`).bytes);
  };
  const movedOut = await outOf(moved);
  const quirksOut = await outOf(quirks);
  const meta = `<meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_CSP}">`;
  const httpEquivs = (text) => (text.match(/http-equiv/gi) ?? []).length;
  check("a document whose head comes after its body has the CSP straight after its doctype, and one in quirks mode first; no meta http-equiv of the page's is left", () => {
    assert.ok(movedOut.startsWith(`<!DOCTYPE html>${meta}<html><body><p>first</p>`), movedOut.slice(0, 400));
    assert.ok(quirksOut.startsWith(`${meta}<html><head>`), quirksOut);
    // The CSP's own, and the word in the page's text.
    assert.equal(httpEquivs(movedOut), 2, movedOut);
    assert.ok(movedOut.includes('<p>http-equiv in text stays</p>') && movedOut.includes('<meta charset="utf-8"><meta name="nc-snapshot"'), movedOut);
    assert.ok(!/http-equiv=["']?(?:refresh|Set-Cookie)/i.test(movedOut), movedOut);
    assert.equal(httpEquivs(quirksOut), 1, quirksOut);
  });
}
check('links, actions and formactions stay in data-nc-* attributes, and a font of the page no document names is not written', () => {
  assert.ok(topOut.includes('data-nc-href="https://blog.example.com/next?x=1&amp;y=2"') && !/ href="https:/.test(topOut));
  assert.ok(!files.has(`${file(font)}.woff2`));
  assert.ok(topOut.includes('<p>text that says ../w/ is left</p>'));
});
const reading = await buildSnapshotFolder(event, { blob: async (d) => blobs.get(d) ?? null, urls: 'original' });
const readingTop = dec.decode(reading.files.find((f) => f.path === `s/${hex(topDigest)}.html`).bytes);
check('--urls original writes the real URLs back: links, actions, formactions and srcsets, and each resource absolute, in an attribute and in CSS', () => {
  assert.ok(readingTop.includes('<a href="https://blog.example.com/next?x=1&amp;y=2">'));
  assert.ok(readingTop.includes('<form action="https://blog.example.com/save"><button formaction="https://blog.example.com/alt">'));
  assert.ok(readingTop.includes('srcset="https://blog.example.com/a.png 1x"'));
  assert.ok(readingTop.includes('href="https://blog.example.com/css/site.css?v=3&amp;t=x"'));
  assert.ok(readingTop.includes('url(&quot;https://blog.example.com/img/dot.png&quot;)'));
  assert.ok(readingTop.includes(`<iframe src="${hex(frameDigest)}.html">`));
  assert.ok(!reading.files.some((f) => f.path.startsWith('r/') && !f.path.endsWith('.css')), 'no resource files');
  assert.ok(dec.decode(reading.files.find((f) => f.path === `${file(part)}.css`).bytes).includes('url("https://blog.example.com/img/dot.png")'));
});
{
  // A stylesheet a redirect served from another host and directory: its own
  // relative URLs resolve against where it was served from, as a browser
  // resolves them, not against the URL the page linked.
  const C = 'https://cdn.example.com';
  const movedCss = '@import "more.css";\n@font-face { font-family: M; src: url(fonts/m.woff2) }\n.moved { background: url(img/dot.png?v=10) }\n';
  const moreCss = '.more { color: maroon }';
  const movedTop = '<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="../w/https/blog.example.com/old/site.css"></head><body><p class="moved">x</p></body></html>';
  const movedBlobs = new Map([movedCss, moreCss, movedTop, png, font].map((text) => [digestOf(text), enc.encode(text)]));
  const movedEvent = {
    kind: 'snapshot',
    url: `${B}/moved`,
    detail: {
      doc: { mimeType: 'text/html', _blob: { digest: digestOf(movedTop), bytes: 1 } },
      resources: [
        { url: `${B}/old/site.css`, final: `${C}/new/dir/site.css`, mimeType: 'text/css', _blob: { digest: digestOf(movedCss), bytes: 1 } },
        { url: `${C}/new/dir/more.css`, mimeType: 'text/css', _blob: { digest: digestOf(moreCss), bytes: 1 } },
        { url: `${C}/new/dir/img/dot.png?v=10`, mimeType: 'image/png', _blob: { digest: digestOf(png), bytes: 1 } },
        { url: `${C}/new/dir/fonts/m.woff2`, mimeType: 'font/woff2', _blob: { digest: digestOf(font), bytes: 1 } },
        { url: `${B}/odd.css`, final: 'javascript:alert(1)', mimeType: 'text/css', _blob: { digest: digestOf(moreCss), bytes: 1 } },
      ],
    },
  };
  const read = async (d) => movedBlobs.get(d) ?? null;
  const moved = await buildSnapshotFolder(movedEvent, { blob: read });
  const movedFiles = new Map(moved.files.map((f) => [f.path, dec.decode(f.bytes)]));
  const movedSheet = movedFiles.get(`${file(movedCss)}.css`) ?? '';
  const movedOriginal = await buildSnapshotFolder(movedEvent, { blob: read, urls: 'original' });
  const originalTop = dec.decode(movedOriginal.files.find((f) => f.path === `s/${hex(digestOf(movedTop))}.html`).bytes);
  check("a stylesheet a redirect led to another host and directory has its url()s, fonts and @import resolved against where it was served from, as a browser does, and urls.json says it was recorded there; a final URL that is not http(s) is not read", () => {
    assert.ok(movedSheet.includes(`@import "${hex(digestOf(moreCss))}.css"`), movedSheet);
    assert.ok(movedSheet.includes(`url("${hex(digestOf(font))}.woff2")`), movedSheet);
    assert.ok(movedSheet.includes(`url("${hex(digestOf(png))}.png")`), movedSheet);
    assert.deepEqual(moved.missing, []);
    assert.deepEqual(JSON.parse(movedFiles.get('urls.json'))[`${file(movedCss)}.css`], { url: `${C}/new/dir/site.css`, urls: [`${B}/old/site.css`] });
    assert.equal(snapshotParts(movedEvent).resources.get(`${B}/odd.css`).final, undefined);
  });
  check('--urls original keeps a stylesheet a redirect moved as a link to the URL the page linked, which a browser follows to where it was served from, and writes no resource', () => {
    assert.ok(originalTop.includes('<link rel="stylesheet" href="https://blog.example.com/old/site.css">'), originalTop);
    assert.ok(!movedOriginal.files.some((f) => f.path.startsWith('r/')));
    assert.deepEqual(movedOriginal.missing, []);
  });
}
let refused = null;
try {
  await buildSnapshotFolder({ kind: 'snapshot', detail: { doc: { _blob: { digest: digestOf('x'), bytes: 1 } } } }, { blob: async () => null });
} catch (err) {
  refused = err;
}
check('a snapshot whose document the server lacks is refused', () => assert.match(String(refused), /lacks the snapshot's document/));

// --- the ZIP ----------------------------------------------------------------------
const zip = zipFiles(folder.files);
const dir = mkdtempSync(join(tmpdir(), 'nc-zip-'));
let listing = '';
let unzipped = null;
try {
  writeFileSync(join(dir, 'snap.zip'), zip);
  listing = execFileSync('unzip', ['-t', join(dir, 'snap.zip')], { encoding: 'utf8' });
  execFileSync('unzip', ['-q', join(dir, 'snap.zip'), '-d', join(dir, 'out')]);
  unzipped = readFileSync(join(dir, 'out', `s/${hex(topDigest)}.html`), 'utf8');
} catch (err) {
  listing = String(err);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
check("the web UI's ZIP of the folder is read back whole by unzip, each file as the folder holds it", () => {
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  assert.match(listing, /No errors detected/);
  assert.equal(unzipped, topOut);
  assert.throws(() => zipFiles([{ path: '../x', bytes: new Uint8Array() }]), /not a file name/);
});

console.log('snapshot-folder');
console.log(results.join('\n'));
