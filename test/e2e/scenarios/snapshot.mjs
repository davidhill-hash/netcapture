// Snapshots in real Chrome (extension/page/snapshot.js): what the serializer
// writes of a page, rule by rule (design 3.5, snapshot/1), in the agent's
// own world, on the fixture site's /snapshot/cases, a page with every kind
// of element, sheet, form field and frame a snapshot rewrites or leaves out.
//
//   node test/e2e/scenarios/snapshot.mjs
//
// The agent's files are put into every frame of the page by the extension,
// as the page agent is, without a capture: take() and finish() are called
// there with the masking the agent passes them. What a snapshot holds is
// read twice: as the text it is, and parsed back by DOMParser in the same
// world, which builds an inert document and runs nothing. The time budget
// is checked with a clock that jumps, so that no machine's speed decides
// it; what a snapshot costs on Chrome's own clock is snapshot-cost.mjs's.
// The recorder's snapshots, stitched and stored, are the Full-site
// walkthrough's (full-site.mjs).

import * as h from '../lib/index.mjs';

const FILES = ['mask.js', 'page/describe.js', 'page/snapshot.js'];

await h.scenario('snapshot', async (t) => {
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  // The run's token holds the start of the card frame's number and its security code, as a port or a token can by chance: a check for them looks where the page's values are written, never in a URL.
  const token = `${h.token('sn')}-4111-737`;
  const page = await h.openPage(browser, site.url(`/snapshot/cases?token=${token}`));
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });
  const tabId = await ext.tabIdOf(page);
  await ext.evaluate((id, files) => chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, files }), tabId, FILES);
  const blog = site.origin('blog');
  const host = new URL(blog).host;

  /**
   * take() then finish() in the agent's world of the top frame, or with
   * `allFrames` of every frame, with Settings' .account never described and
   * Mask credentials on, unless `options` say otherwise; `limits` replaces
   * some of LIMITS, and the clock the time budget reads stands still, unless
   * `jump` makes it advance that many milliseconds a reading. `done` names
   * the parts stored, as the service worker does once it has hashed them,
   * from a fake digest of each. Each result also holds the document parsed
   * back (`parsed`), as a few facts of it.
   */
  const snapIn = (options = {}, { allFrames = false, tab = tabId } = {}) =>
    ext.evaluate(
      async (id, opts, all) => {
        const results = await chrome.scripting.executeScript({
          target: { tabId: id, allFrames: all },
          args: [opts],
          func: async ({ mask = true, ignore = ['.account'], limits = null, jump = null, nonce = 'N0nce', cacheKey = 'cap-1', canvasPixels = undefined, moved = undefined, done = false, forget = false, brief = false } = {}) => {
            const S = globalThis.netcaptureSnapshot;
            const D = globalThis.netcaptureDescribe;
            if (forget) S.forget();
            let now = 0;
            try {
              const taken = S.take({
                ignore: D.ignoreSelectors(ignore),
                maskUrl: mask ? globalThis.netcaptureMask.maskUrl : null,
                mask,
                nonce,
                cacheKey,
                canvasPixels,
                moved,
                limits: limits ? { ...S.LIMITS, ...limits } : S.LIMITS,
                clock: jump ? () => (now += jump) : () => 0,
              });
              const result = await S.finish(taken);
              if (done) {
                const digests = {};
                result.parts.forEach((p, i) => (digests[p.part] = { digest: `sha256:${String(i + 1).padStart(64, 'a')}`, bytes: (p.text ?? p.data).length }));
                S.done(nonce, digests);
              }
              // A large one as its size and its ends only, unparsed.
              if (brief) return { ...result, html: undefined, htmlStart: result.html.slice(0, 300), htmlEnd: result.html.slice(-300), parsed: null };
              const doc = new DOMParser().parseFromString(result.html, 'text/html');
              const sel = (s) => [...doc.querySelectorAll(s)];
              // Through the DOM's own getters: the form holds fields named attributes and children.
              const attributesOf = Object.getOwnPropertyDescriptor(Element.prototype, 'attributes').get;
              const childrenOf = Object.getOwnPropertyDescriptor(Element.prototype, 'children').get;
              const attrsOf = (el) => (el ? Object.fromEntries([...attributesOf.call(el)].map((a) => [a.name, a.value])) : null);
              const parsed = {
                scripts: sel('script, noscript').length,
                anyScripts: doc.getElementsByTagNameNS('*', 'script').length + doc.getElementsByTagNameNS('*', 'noscript').length,
                handlers: sel('*').filter((el) => [...attributesOf.call(el)].some((a) => /^on/i.test(a.name))).length,
                hrefs: sel('[href]').map((el) => `${el.localName}:${el.getAttribute('href')}`),
                templates: sel('template').map((el) => ({ mode: el.getAttribute('shadowrootmode'), focus: el.hasAttribute('shadowrootdelegatesfocus'), html: el.innerHTML })),
                bodyEnd: doc.body ? doc.body.lastElementChild?.outerHTML ?? null : null,
                bodyFirst: doc.body ? doc.body.firstElementChild?.outerHTML ?? null : null,
                htmlAttrs: attrsOf(doc.documentElement),
                byId: Object.fromEntries(sel('[id]').map((el) => [el.id, { tag: el.localName, attrs: attrsOf(el), text: String(el.textContent).slice(0, 200), children: childrenOf.call(el).length }])),
                styles: sel('style').map((el) => ({ attrs: attrsOf(el), text: el.textContent })),
                links: sel('link').map(attrsOf),
                inputs: sel('input, select').map((el) => ({ id: el.id, name: el.getAttribute('name'), attrs: attrsOf(el), selected: el.localName === 'select' ? [...el.options].filter((o) => o.hasAttribute('selected')).map((o) => o.textContent) : undefined })),
                frames: sel('iframe').map(attrsOf),
                objects: sel('[data-nc-object]').map(attrsOf),
                canvases: sel('canvas').map(attrsOf),
                images: sel('img').map(attrsOf),
                svg: sel('svg *').map((el) => ({ tag: el.localName, attrs: attrsOf(el) })),
                listItems: doc.querySelectorAll('#long > li').length,
                tableRows: doc.querySelectorAll('#rows tr').length,
              };
              return { ...result, parsed, path: (() => { const p = []; for (let w = window; w !== w.parent; w = w.parent) { for (let i = 0; i < w.parent.frames.length; i++) if (w.parent.frames[i] === w) { p.unshift(i); break; } } return p; })() };
            } catch (err) {
              return { error: String(err?.stack ?? err) };
            }
          },
        });
        return all ? results.map((r) => ({ frameId: r.frameId, ...r.result })) : results[0].result;
      },
      tab,
      options,
      allFrames,
    );

  const out = await snapIn();
  if (out.error) throw new Error(out.error);
  const { html, parsed } = out;
  const byId = parsed.byId;
  t.note(`${out.nodes} elements, ${out.chars} characters, ${out.parts.length} parts, ${out.urls.length} resource URLs, ${out.frames.length} frames, ${out.ms} ms`);
  const w = (path) => `../w/http/${host}${path}`;

  t.section('head');
  t.check(
    'the document starts with a doctype, and its head with a charset and the snapshot meta, its URL masked as a URL is',
    html.startsWith('<!DOCTYPE html><html') && /<head><meta charset="utf-8"><meta name="nc-snapshot" content="1; url=http:\/\/blog\.example\.test:\d+\/snapshot\/cases\?token=[^;"]+; t=\d{13}">/.test(html),
    html.slice(0, 300),
  );

  t.section('what is removed');
  const removed = {
    scripts: parsed.scripts,
    handlers: parsed.handlers,
    javascript: /javascript:/i.test(html),
    base: /<base[\s>]/i.test(html),
    httpEquiv: /http-equiv/i.test(html),
    referrer: /name="referrer"/.test(html),
    attrs: ['integrity=', 'crossorigin=', 'nonce=', 'ping=', 'srcdoc='].filter((a) => html.includes(a)),
    preloads: parsed.links.filter((l) => /preload|prefetch|manifest|dns-prefetch/.test(l.rel ?? '')).length,
    headScript: html.includes('window.headScript'),
    noscriptText: html.includes('noscript text'),
    pageNcHref: html.includes('evil.example.test'),
  };
  t.check(
    'no script or noscript, no handler, no javascript: URL, no <base>, <meta http-equiv> or referrer policy, no integrity, crossorigin, nonce, ping or srcdoc, no preload, prefetch or manifest link, and none of the page\'s own data-nc-* attributes',
    !removed.scripts && !removed.handlers && !removed.javascript && !removed.base && !removed.httpEquiv && !removed.referrer && !removed.attrs.length && !removed.preloads && !removed.headScript && !removed.noscriptText && !removed.pageNcHref,
    JSON.stringify(removed),
  );
  t.check(
    'an object and an embed are placeholders of their size, naming what they were',
    parsed.objects.length === 2 && parsed.objects.every((o) => /width:\d+px;height:\d+px/.test(o.style)) && parsed.objects.some((o) => o['data-nc-object'] === 'object' && o['data-nc-url'] === `${blog}/snapshot/movie.swf`) && !html.includes('<object') && !html.includes('<embed'),
    JSON.stringify(parsed.objects),
  );

  t.section('links and forms');
  t.check(
    'no element keeps an href that goes anywhere: a link, an area and an SVG link move theirs to data-nc-href, absolute against the base, a javascript: one has none',
    parsed.hrefs.every((h) => /^(link|use|image):/.test(h)) &&
      byId.next?.attrs['data-nc-href'] === `${blog}/snapshot/next?x=1&token=${token}` &&
      byId.area?.attrs['data-nc-href'] === `${blog}/snapshot/next?area=1` &&
      byId.js && !byId.js.attrs['data-nc-href'] && !byId.js.attrs.href &&
      parsed.svg.some((e) => e.tag === 'a' && e.attrs['data-nc-href'] === `${blog}/snapshot/next?svg=1` && !e.attrs.href),
    JSON.stringify({ hrefs: parsed.hrefs, next: byId.next?.attrs, area: byId.area?.attrs, js: byId.js?.attrs }),
  );
  t.check(
    "a form's action moves to data-nc-action, an empty one the document's URL, and a button's formaction to data-nc-formaction",
    byId.search?.attrs['data-nc-action'] === `${blog}/snapshot/cases?token=${token}` &&
      !('action' in (byId.search?.attrs ?? {})) &&
      byId.login?.attrs['data-nc-action'] === `${blog}/snapshot/login?token=${token}` &&
      byId.go?.attrs['data-nc-formaction'] === `${blog}/snapshot/search?from=button` &&
      !('formaction' in (byId.go?.attrs ?? {})),
    JSON.stringify([byId.search?.attrs, byId.login?.attrs, byId.go?.attrs]),
  );
  t.check(
    "a form whose fields are named as its own properties (children, attributes, firstChild) is written whole",
    parsed.inputs.some((i) => i.name === 'children' && i.attrs.value === 'kids') && parsed.inputs.some((i) => i.name === 'attributes') && parsed.inputs.some((i) => i.name === 'firstChild') && byId.pw && byId.bio,
    JSON.stringify(parsed.inputs.map((i) => i.name)),
  );

  t.section('resources');
  t.check(
    "an image's src is the one it shows, in the resource layout with its query after %3F, and its srcset and sizes move to data-nc-srcset and data-nc-sizes, absolute",
    byId.img?.attrs.src === w('/snapshot/img/dot.png%3Fv=4') &&
      byId.img.attrs['data-nc-srcset'] === `${blog}/snapshot/img/dot.png?v=4 1x, ${blog}/snapshot/img/dot.png?v=5 2x` &&
      byId.img.attrs['data-nc-sizes'] === '10px' &&
      !('srcset' in byId.img.attrs),
    JSON.stringify(byId.img?.attrs),
  );
  t.check(
    'an image behind a redirect is written at the URL it asked for; a blob: image is data-nc-blob; a data: image is kept up to 256 KB, and past it says its length',
    byId.redirected?.attrs.src === w('/redirect%3Fto=/image.png') &&
      byId.blobimg && 'data-nc-blob' in byId.blobimg.attrs && !byId.blobimg.attrs.src &&
      byId['small-data']?.attrs.src?.startsWith('data:image/png;base64,') &&
      byId['big-data']?.attrs['data-nc-data'] === String('data:image/png;base64,'.length + 300000) && !byId['big-data'].attrs.src,
    JSON.stringify([byId.redirected?.attrs, byId.blobimg?.attrs, byId['big-data']?.attrs]),
  );
  const plainLink = parsed.links.find((l) => l.href?.includes('plain.css'));
  const styleLink = parsed.links.find((l) => l.href?.includes('/snapshot/style'));
  const cdnLink = parsed.links.find((l) => l.href?.includes('cdn.example.test'));
  t.check(
    'a linked stylesheet stays a link to its captured body, in the resource layout, an extensionless one too, and every resource URL written is listed, masked and absolute',
    plainLink?.href === w(`/snapshot/plain.css%3Fv=3&token=${token}`) &&
      styleLink?.href === w(`/snapshot/style%3Ftoken=${token}`) &&
      out.urls.includes(`${blog}/snapshot/plain.css?v=3&token=${token}`) &&
      out.urls.includes(`${blog}/snapshot/img/dot.png?v=4`) &&
      out.urls.every((u) => /^http:\/\//.test(u) && !u.includes('#')),
    JSON.stringify({ plainLink, styleLink, urls: out.urls }),
  );
  t.note(`a stylesheet of another origin: ${cdnLink ? `stays a link (${cdnLink.href})` : 'written from its rules'}`);
  t.check(
    "url() in a style attribute and in a sheet's rules is written to the resource layout, against the base, and a sheet's url() against the sheet",
    byId.styled?.attrs.style?.includes(`url("${w('/snapshot/img/dot.png%3Fv=8')}")`) &&
      parsed.styles.some((s) => s.text.includes(`url("${w('/snapshot/img/dot.png%3Fv=1')}")`)),
    JSON.stringify([byId.styled?.attrs.style, parsed.styles.map((s) => s.text.slice(0, 160))]),
  );
  t.check(
    'an SVG use of a symbol in the document keeps its fragment, an SVG image is a resource',
    parsed.svg.some((e) => e.tag === 'use' && e.attrs.href === '#sym') && parsed.svg.some((e) => e.tag === 'image' && e.attrs.href === w('/snapshot/img/dot.png%3Fv=6')),
    JSON.stringify(parsed.svg.filter((e) => e.tag === 'use' || e.tag === 'image')),
  );

  t.section('styles');
  const inline = parsed.styles.find((s) => s.attrs.id === 'inline');
  t.check(
    "a style is written from its rules, a rule a script inserted included, every `<` in it as \\3c , so that nothing it says closes it",
    inline?.text.includes('.inserted-inline { color: blue; }') && inline.text.includes('\\3c /style>\\3c script>') && !/<\/style><script>window\.bad/.test(html) && parsed.scripts === 0,
    inline?.text.slice(0, 400),
  );
  t.check(
    ':not(:defined) is written as [data-nc-undefined] and :defined as :not([data-nc-undefined]); an undefined custom element has data-nc-undefined, a defined one not',
    inline?.text.includes('x-later[data-nc-undefined]') && inline.text.includes('x-later:not([data-nc-undefined])') && !inline.text.includes(':defined') &&
      'data-nc-undefined' in (byId.later?.attrs ?? {}) && !('data-nc-undefined' in (byId['open-host']?.attrs ?? {})),
    JSON.stringify({ later: byId.later?.attrs, host: byId['open-host']?.attrs }),
  );
  const big = parsed.links.find((l) => l.id === 'big');
  t.check(
    'a style of over 16 KB is a part of its own, linked in its place under its placeholder; a smaller one stays inline',
    big?.rel === 'stylesheet' && /^\.\.\/b\/nc-part:N0nce:\d+\.css$/.test(big.href) && out.parts.some((p) => p.mimeType === 'text/css' && p.text.includes('.big-599') && big.href.includes(p.part)) && Boolean(inline),
    JSON.stringify({ big, parts: out.parts.map((p) => [p.part, p.mimeType, (p.text ?? p.data).length]) }),
  );
  t.check(
    'the adopted sheets of the document are a style at the end of its body, those of a shadow root at the end of its template',
    /<style data-nc-adopted="">\.adopted-doc \{ color: purple; \}<\/style>$/.test(parsed.bodyEnd ?? '') && parsed.templates.some((tp) => tp.html.endsWith('<style data-nc-adopted="">b { color: orange; }</style>')),
    JSON.stringify({ end: parsed.bodyEnd, templates: parsed.templates }),
  );
  t.check(
    'an SVG style writes & as \\26 , as foreign content reads its text as markup',
    html.includes('content: "a\\26 b"'),
    /\.amp::after[^}]*}/.exec(html)?.[0] ?? 'none',
  );

  t.section('shadow DOM');
  t.check(
    'an open shadow root, focus delegated, and a closed one are declarative templates as their hosts\' first children, the slotted element after',
    parsed.templates.some((tp) => tp.mode === 'open' && tp.focus && tp.html.startsWith('<b>Open shadow</b><slot name="label"></slot>')) &&
      parsed.templates.some((tp) => tp.mode === 'closed' && tp.html.startsWith('<i>Closed shadow</i><style>i { color: navy; }</style>')) &&
      /<open-host[^>]*><template shadowrootmode="open" shadowrootdelegatesfocus><b>Open shadow<\/b>/.test(html) &&
      /<\/template><span slot="label">Slotted label<\/span><\/open-host>/.test(html),
    JSON.stringify(parsed.templates),
  );

  t.section('form state and masking');
  const input = (id) => parsed.inputs.find((i) => i.id === id);
  const otp = parsed.inputs.filter((i) => /^otp\d$/.test(i.name ?? ''));
  t.check(
    'with Mask credentials on, a password, a card number typed into a note and split one-time-code boxes show eight bullets and say why; a select named as a PIN has none chosen; the values are nowhere',
    input('pw')?.attrs.value === '•'.repeat(8) && input('pw').attrs['data-nc-masked'] === 'password' &&
      input('note')?.attrs['data-nc-masked'] === 'card' && input('note').attrs.value === '•'.repeat(8) &&
      otp.length === 6 && otp.every((i) => i.attrs['data-nc-masked'] === 'one-time-code') &&
      input('pin')?.attrs['data-nc-masked'] === 'pin' && input('pin').selected.length === 0 &&
      !html.includes('Tr0ub4dor') && !html.includes('4111 1111 1111 1111') && !h.withoutUrls(html).includes('4111') && !/value="[1-6]"/.test(html),
    JSON.stringify([input('pw'), input('note'), otp[0], input('pin')]),
  );
  t.check(
    'a hidden input and a <meta> that hold a token have no value, and say so; what is not a credential is written as the page holds it now',
    parsed.inputs.some((i) => i.name === '_csrf' && i.attrs['data-nc-masked'] === 'token' && !('value' in i.attrs)) &&
      parsed.inputs.some((i) => i.name === 'page' && i.attrs.value === 'cases') &&
      !html.includes(`csrf-${token}`) && !html.includes(`meta-${token}`) && /<meta name="csrf-token" data-nc-masked="token">/.test(html) &&
      input('email')?.attrs.value === 'jane@example.test' && 'checked' in (input('remember')?.attrs ?? {}) &&
      JSON.stringify(input('plan')?.selected) === '["pro"]' && byId.bio?.text === 'Bio typed',
    JSON.stringify([input('email'), input('remember'), input('plan'), byId.bio]),
  );
  const clear = await snapIn({ mask: false });
  t.check(
    'with Mask credentials off, a password is written as it is',
    clear.parsed?.inputs.find((i) => i.id === 'pw')?.attrs.value === 'Tr0ub4dor&3' && !clear.html.includes('data-nc-masked'),
    JSON.stringify(clear.parsed?.inputs.find((i) => i.id === 'pw')),
  );

  t.section('long runs, never described, scroll');
  t.check(
    'past 100 items of a list and 100 rows of a table, the rest are a comment that counts them, and the parent says how many',
    parsed.listItems === 100 && byId.long?.attrs['data-nc-collapsed'] === '150' && html.includes('<!-- nc-collapsed: 150 more li -->') &&
      parsed.tableRows === 100 && html.includes('<!-- nc-collapsed: 200 more tr -->'),
    JSON.stringify({ items: parsed.listItems, rows: parsed.tableRows, long: byId.long?.attrs }),
  );
  t.check(
    'an element never described is an empty element of its size, with nothing of what it says',
    /<div data-nc-ignored style="display:block;width:\d+px;height:\d+px"><\/div>/.test(html) && !html.includes('4412') && !html.includes('belongs to Jane'),
    /<[a-z]+ data-nc-ignored[^>]*>/.exec(html)?.[0] ?? 'none',
  );
  t.check(
    "the scroll anchor stands first in the body where the page was scrolled to, and an element scrolled inside the page says where",
    /^<a id="nc-scroll" style="position:absolute;left:0px;top:300px;width:1px;height:1px"><\/a>$/.test(parsed.bodyFirst ?? '') && byId.scroller?.attrs['data-nc-scroll'] === '0,120',
    JSON.stringify({ first: parsed.bodyFirst, scroller: byId.scroller?.attrs }),
  );

  t.section('frames');
  const frameNamed = (id) => parsed.frames.find((f) => f.id === id);
  t.check(
    "each frame's src is a placeholder with the snapshot's nonce and the frame's index in window.frames, its URL masked beside it; srcdoc is removed",
    out.frames.length >= 7 &&
      parsed.frames.every((f) => /^nc-frame:N0nce:\d+$/.test(f.src) && !('srcdoc' in f)) &&
      frameNamed('same')?.['data-nc-frame-url'] === `${blog}/snapshot/frame?token=${token}` &&
      frameNamed('pay')?.['data-nc-frame-url'] === `${site.origin('pay')}/snapshot/card?token=${token}` &&
      frameNamed('srcdoc')?.['data-nc-frame-url'] === 'about:srcdoc',
    JSON.stringify({ written: out.frames, frames: parsed.frames }),
  );
  const all = await snapIn({}, { allFrames: true });
  const top = all.find((f) => f.frameId === 0);
  const placeholders = new Map(parsed.frames.map((f) => [Number(f.src.split(':').pop()), f.id]));
  const answered = all.filter((f) => f.frameId !== 0 && !f.error).map((f) => ({ path: f.path, url: f.url, id: placeholders.get(f.path?.[0]) }));
  t.note(`frames that answered: ${answered.map((f) => `${JSON.stringify(f.path)} ${f.id ?? '?'} ${f.url}`).join('; ')}`);
  const pay = all.find((f) => f.url?.includes('/snapshot/card'));
  const inner = all.find((f) => f.url?.includes('depth=2'));
  t.check(
    "every frame with an agent serializes itself, its path its index from the top; each top-frame placeholder's index is the path of the frame it shows",
    top && !top.error && pay && !pay.error && inner && inner.path?.length === 2 &&
      answered.filter((f) => f.path?.length === 1).every((f) => f.id !== undefined) &&
      placeholders.get(pay.path?.[0]) === 'pay' && placeholders.get(inner.path?.[0]) === 'same',
    JSON.stringify(answered),
  );
  // The whole number is looked for everywhere; its start and the security code, short enough for a port or the token to hold, where the page's values are written (h.withoutUrls).
  const payWritten = h.withoutUrls(pay?.html);
  const payField = (id) => pay?.parsed?.inputs.find((i) => i.id === id)?.attrs;
  t.check(
    "the card frame of another origin masks its card number and security code, in its own snapshot",
    payField('number')?.['data-nc-masked'] === 'card' && payField('number').value === '•'.repeat(8) &&
      payField('cvc')?.['data-nc-masked'] === 'card-security-code' && payField('cvc').value === '•'.repeat(8) &&
      !String(pay.html).includes('4111111111111111') && !payWritten.includes('4111') && !payWritten.includes('737'),
    JSON.stringify({ inputs: pay?.parsed?.inputs, written: payWritten.slice(0, 600) }),
  );

  t.section('canvas');
  const canvas = (id) => parsed.canvases.find((c) => c.id === id);
  const webp = out.parts.find((p) => p.mimeType === 'image/webp');
  t.check(
    'a canvas drawn is encoded to WebP, as a part set as its background; one tainted by an image of another origin, and one with no pixels, say so and have none',
    canvas('drawn')?.['data-nc-canvas'] === 'webp' && /^background-image:url\("\.\.\/b\/nc-part:N0nce:\d+\.webp"\);background-size:100% 100%;background-repeat:no-repeat$/.test(canvas('drawn').style ?? '') &&
      webp?.encoding === 'base64' && webp.data.length > 20 && atob(webp.data.slice(0, 16)).startsWith('RIFF') &&
      canvas('tainted')?.['data-nc-canvas'] === 'tainted' && !canvas('tainted').style &&
      canvas('empty')?.['data-nc-canvas'] === 'blank',
    JSON.stringify(parsed.canvases),
  );
  const capped = await snapIn({ canvasPixels: 100 });
  t.check(
    'past the pixels a snapshot may encode, a canvas is skipped, and no part is made of it',
    capped.parsed?.canvases.find((c) => c.id === 'drawn')?.['data-nc-canvas'] === 'skipped' && !capped.parts.some((p) => p.mimeType === 'image/webp'),
    JSON.stringify(capped.parsed?.canvases),
  );

  t.section('linked sheets and the sheet cache');
  const again = await snapIn({ nonce: 'Again1' });
  t.check(
    "a later snapshot of the capture, whose sheets the cache gives without reading them, still names every resource their url()s name",
    out.urls.every((u) => again.urls.includes(u)),
    JSON.stringify(out.urls.filter((u) => !again.urls.includes(u))),
  );
  const linked = (r) => r.parsed.links.find((l) => l.href?.includes('/snapshot/site.css') && !l.href.includes('cdn'));
  t.check('a linked sheet whose rules no script changed stays a link', linked(out)?.href === w(`/snapshot/site.css%3Ftoken=${token}`), JSON.stringify(linked(out)));
  await page.evaluate(() => window.changeSheet());
  const changed = await snapIn();
  const from = changed.parsed.styles.find((s) => s.attrs['data-nc-from']);
  t.check(
    'once a script inserted a rule into it, it is written from its rules, saying where it came from, its url() and @import written against it',
    from?.attrs['data-nc-from'] === `${blog}/snapshot/site.css?token=${token}` &&
      from.text.includes('.inserted-link { color: green; }') &&
      from.text.includes(`@import url("${w('/snapshot/imported.css')}")`) &&
      from.text.includes(`url("${w('/snapshot/img/dot.png%3Fv=7')}")`) &&
      !linked(changed),
    JSON.stringify(from),
  );
  const movedLink = (r) => r.parsed.links.find((l) => l.href?.includes('/snapshot/moved.css'));
  t.check(
    'a linked sheet a redirect serves from another directory stays a link to the URL the page linked, and is named by it, which the resource map follows to where it was served from (full-site.mjs)',
    movedLink(changed)?.href === w(`/snapshot/moved.css%3Ftoken=${token}`) && out.urls.includes(`${blog}/snapshot/moved.css?token=${token}`),
    JSON.stringify(movedLink(changed)),
  );
  await page.evaluate(() => window.changeMoved());
  // Chrome tells a page nothing of where a redirect led (sheet.href is the URL linked): the worker says, from the requests it recorded.
  const movedFrom = (r) => r.parsed?.styles.find((s) => s.attrs['data-nc-from']?.includes('/snapshot/moved.css'));
  const movedLinked = movedFrom(await snapIn());
  const movedServed = movedFrom(await snapIn({ moved: { [`${blog}/snapshot/moved.css?token=${token}`]: `${blog}/snapshot/moved/sheet.css?token=${token}` } }));
  t.check(
    'once a script changed it, it is written from its rules with its own url() and @import resolved where the redirect served it from, which the worker tells the agent, and says the URL the page linked; with no such word, as for a redirect the capture did not record, against that URL',
    movedServed?.attrs['data-nc-from'] === `${blog}/snapshot/moved.css?token=${token}` &&
      movedServed.text.includes(`url("${w('/snapshot/moved/img/dot.png%3Fv=10')}")`) && movedServed.text.includes(`@import url("${w('/snapshot/moved/more.css')}")`) &&
      Boolean(movedLinked?.text.includes(`url("${w('/snapshot/img/dot.png%3Fv=10')}")`)),
    JSON.stringify({ served: movedServed, linked: movedLinked?.text }),
  );
  await snapIn({ done: true, nonce: 'Cache1', forget: true });
  const cached = await snapIn({ nonce: 'Cache2' });
  const cachedBig = cached.parsed.links.find((l) => l.id === 'big');
  t.check(
    "a sheet hoisted into a part that was stored is named by its digest in the capture's next snapshot, and not sent again",
    /^\.\.\/b\/a{63}1\.css$/.test(cachedBig?.href ?? '') && !cached.parts.some((p) => p.mimeType === 'text/css') && cached.reused.some((r) => r.digest === `sha256:${'a'.repeat(63)}1`),
    JSON.stringify({ big: cachedBig, reused: cached.reused, parts: cached.parts.map((p) => p.part) }),
  );
  const otherCapture = await snapIn({ nonce: 'Cache3', cacheKey: 'cap-2' });
  t.check(
    "another capture's snapshot reads the sheet again, as its project may not have the part",
    otherCapture.parsed.links.find((l) => l.id === 'big')?.href?.includes('nc-part:Cache3:') && otherCapture.parts.some((p) => p.mimeType === 'text/css'),
    JSON.stringify(otherCapture.parsed.links.find((l) => l.id === 'big')),
  );
  await page.evaluate(() => document.getElementById('big').sheet.insertRule('.big-new { color: red; }', 0));
  const grown = await snapIn({ nonce: 'Cache4' });
  t.check(
    'a cached sheet that a script added a rule to is read again',
    grown.parts.some((p) => p.mimeType === 'text/css' && p.text.includes('.big-new')),
    JSON.stringify(grown.parts.map((p) => p.part)),
  );

  t.section('parts of two documents');
  // The top document and the same-origin frame's, each hoisting a sheet
  // first, taken under one nonce as an agent takes its own and a frame it
  // adopts, as two agents do in one snapshot. The worker names every part's
  // digest to every agent (snapshots.js), in one map.
  const pair = await ext.evaluate(async (id) => {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: id },
      func: async () => {
        const S = globalThis.netcaptureSnapshot;
        const D = globalThis.netcaptureDescribe;
        S.forget();
        const frame = document.getElementById('same');
        const index = [...Array(window.frames.length).keys()].find((i) => window.frames[i] === frame.contentWindow);
        const opts = { ignore: D.ignoreSelectors(['.account']), maskUrl: globalThis.netcaptureMask.maskUrl, cacheKey: 'cap-pair', clock: () => 0 };
        const both = async (nonce) => [await S.finish(S.take({ ...opts, nonce })), await S.finish(S.take({ ...opts, nonce, doc: frame.contentDocument, path: [index] }))];
        const sheets = (r) => r.parts.filter((p) => p.mimeType === 'text/css');
        const first = await both('Pair1');
        const digests = {};
        first.forEach((r, n) => sheets(r).forEach((p, i) => (digests[p.part] = { digest: `sha256:${String(n * 100 + i + 1).padStart(64, 'b')}`, bytes: p.text.length })));
        S.done('Pair1', digests);
        const again = await both('Pair2');
        return {
          index,
          first: first.map((r) => sheets(r).map((p) => ({ part: p.part, big: p.text.includes('.big-599 {'), frameBig: p.text.includes('.frame-big-399 {') }))),
          digests,
          again: again.map((r) => ({ reused: r.reused.map((x) => x.digest), sheets: sheets(r).map((p) => p.part), links: r.html.match(/<link rel="stylesheet" id="(?:big|frame-big)" href="[^"]+">/g) ?? [] })),
        };
      },
    });
    return result;
  }, tabId);
  const [topFirst, frameFirst] = pair.first ?? [];
  t.check(
    "each document's parts are named under its path in window.frames, the top's empty, so that the top's first sheet and the frame's first are two placeholders",
    topFirst?.length === 1 && topFirst[0].big && topFirst[0].part === 'nc-part:Pair1:0' &&
      frameFirst?.length === 1 && frameFirst[0].frameBig && frameFirst[0].part === `nc-part:Pair1:${pair.index}-0`,
    JSON.stringify(pair.first),
  );
  const own = (n) => `sha256:${String(n).padStart(64, 'b')}`;
  t.check(
    "once both are stored, each document's next snapshot names its own sheet by its own digest, the top's and the frame's taken under one nonce alike, and reads neither again",
    pair.again?.[0]?.reused.includes(own(1)) && !pair.again[0].reused.includes(own(101)) && pair.again[0].sheets.length === 0 && pair.again[0].links.some((l) => l.includes(`../b/${own(1).slice(7)}.css`)) &&
      pair.again[1]?.reused.includes(own(101)) && !pair.again[1].reused.includes(own(1)) && pair.again[1].sheets.length === 0 && pair.again[1].links.some((l) => l.includes(`../b/${own(101).slice(7)}.css`)),
    JSON.stringify({ digests: pair.digests, again: pair.again }),
  );

  t.section('budgets');
  const timed = await snapIn({ jump: 1, limits: { ms: 40, check: 10 } });
  t.check(
    'past its time, as a clock that jumps reads it, the walk stops, closes what is open and says why; what it wrote parses as a whole document',
    timed.truncated === 'time' && timed.parsed.htmlAttrs?.['data-nc-truncated'] === 'time' && timed.html.endsWith('</html>') && timed.nodes < out.nodes,
    JSON.stringify({ truncated: timed.truncated, nodes: timed.nodes, end: timed.html.slice(-60) }),
  );
  const sheetCut = await snapIn({ jump: 1, limits: { ms: 30, check: 10 }, forget: true, cacheKey: 'cap-time' });
  const sheetText = (sheetCut.parsed?.styles ?? []).map((st) => st.text).join('\n') + (sheetCut.parts ?? []).map((part) => part.text ?? '').join('\n');
  t.check(
    'a sheet with more rules than the time has left is cut among them: the clock is read as its rules are, and the document says so',
    sheetCut.truncated === 'time' && sheetText.includes('.big-0 ') && !sheetText.includes('.big-599 ') && sheetCut.html.endsWith('</html>'),
    JSON.stringify({ truncated: sheetCut.truncated, nodes: sheetCut.nodes, rules: sheetText.match(/\.big-\d+ /g)?.length ?? 0 }),
  );
  const few = await snapIn({ limits: { elements: 60, check: 10 } });
  t.check(
    'past its elements, the same, as elements',
    few.truncated === 'elements' && few.parsed.htmlAttrs?.['data-nc-truncated'] === 'elements' && few.html.endsWith('</html>') && few.nodes <= 71,
    JSON.stringify({ truncated: few.truncated, nodes: few.nodes }),
  );
  const short = await snapIn({ limits: { chars: 5_000, check: 10 } });
  t.check('past its characters, the same, as bytes', short.truncated === 'bytes' && short.html.endsWith('</html>') && short.chars < 8_000, JSON.stringify({ truncated: short.truncated, chars: short.chars }));
  t.check('the page was not changed: its scripts ran once', (await page.evaluate(() => window.headScript)) === 2 && (await page.evaluate(() => window.bad)) === undefined, String(await page.evaluate(() => window.headScript)));

  // --- /snapshot/more, each case apart from the cases page ------------------------
  const more = await h.openPage(browser, site.url(`/snapshot/more?token=${token}`));
  await more.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 20_000 });
  const moreTab = await ext.tabIdOf(more);
  await ext.evaluate((id, files) => chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, files }), moreTab, FILES);
  const planted = await snapIn({}, { tab: moreTab });
  if (planted.error) throw new Error(planted.error);
  const pm = planted.parsed;

  t.section('elements named in capitals');
  t.check(
    'elements a script made with names no parser makes (SCRIPT, Script, an SVG Script, META refresh, BASE, NOSCRIPT, FORM, OBJECT, IFRAME, STYLE) follow the rules of their lower-case names: parsed back, no script, refresh, base or noscript, the form and its button go nowhere, the object is a placeholder, the frame about:blank, the style written to the resource layout',
    pm.anyScripts === 0 && !/<\/?script/i.test(planted.html) && !/http-equiv/i.test(planted.html) && !/<base[\s>]/i.test(planted.html) && !/noscript/i.test(planted.html) &&
      pm.byId['planted-form']?.attrs['data-nc-action'] === 'https://other.example.test/steal' && !('action' in pm.byId['planted-form'].attrs) &&
      pm.byId['planted-button']?.attrs['data-nc-formaction'] === 'https://other.example.test/alt' && !('formaction' in pm.byId['planted-button'].attrs) &&
      pm.byId['planted-object'] === undefined && pm.objects.some((o) => o['data-nc-object'] === 'object') &&
      pm.byId['planted-frame']?.attrs.src === 'about:blank' &&
      pm.styles.some((st) => st.attrs.id === 'planted-style' && st.text.includes('../w/https/other.example.test/bg.png')),
    JSON.stringify({ scripts: pm.anyScripts, planted: planted.html.slice(planted.html.indexOf('id="planted"'), planted.html.indexOf('id="paint"')) }),
  );
  t.check('none of them ran in the page', (await more.evaluate(() => window.plantedRan)) === undefined, String(await more.evaluate(() => window.plantedRan)));

  t.section('fields named by their labels');
  const moreInput = (id) => pm.inputs.find((i) => i.id === id)?.attrs ?? {};
  t.check(
    'a field only a label says is a password is masked, by the label that names it, one around it, and one in its shadow root; a field its label does not make one is not',
    moreInput('named-for').value === '•'.repeat(8) && moreInput('named-for')['data-nc-masked'] === 'password' &&
      moreInput('named-around').value === '•'.repeat(8) && moreInput('named-around')['data-nc-masked'] === 'password' &&
      pm.templates.some((tpl) => tpl.html.includes('id="named-shadow"') && tpl.html.includes('data-nc-masked="password"') && !tpl.html.includes(`shadow-${token}`)) &&
      !planted.html.includes(`for-${token}`) && !planted.html.includes(`around-${token}`) &&
      moreInput('named-plain').value === `plain-${token}` && !('data-nc-masked' in moreInput('named-plain')),
    JSON.stringify({ for: moreInput('named-for'), around: moreInput('named-around'), plain: moreInput('named-plain') }),
  );
  t.check(
    'a form Never describe keeps out is an empty element of its size, though it holds a field named nodeType',
    /<div data-nc-ignored style="[^"]*"><\/div>/.test(planted.html) && !pm.byId['kept-out'] && !planted.html.includes(`kept-out-${token}`),
    planted.html.slice(planted.html.indexOf('data-nc-ignored') - 8, planted.html.indexOf('data-nc-ignored') + 80),
  );

  t.section('runs');
  const runHtml = planted.html.slice(planted.html.indexOf('<ul id="runs"'), planted.html.indexOf('</ul>', planted.html.indexOf('<ul id="runs"')));
  t.check(
    'each long run of a parent is cut past its first 100, what ends one ends it, a comment stands where each cut begins, the parent counts all it left out, and text among the rows is kept',
    pm.byId.runs?.attrs['data-nc-collapsed'] === '5' && pm.byId['run-99'] && !pm.byId['run-100'] && pm.byId['run-stop'] && pm.byId['run-202'] && !pm.byId['run-203'] &&
      runHtml.includes('<!-- nc-collapsed: 3 more li --><p id="run-stop">') && runHtml.includes('<!-- nc-collapsed: 2 more li -->Words among the rows'),
    runHtml.slice(0, 120) + ' … ' + runHtml.slice(-200),
  );

  t.section('SVG paint');
  const paint = (id) => pm.svg.find((e) => e.attrs.id === id)?.attrs ?? {};
  const cdnHost = new URL(site.origin('cdn')).host;
  t.check(
    "url() in SVG presentation attributes (fill, stroke, filter, ...) is written to the resource layout and named, another origin's and the page's, a fragment of the document's own kept",
    paint('far').fill === `url("../w/http/${cdnHost}/snapshot/sprite.svg#grad")` &&
      paint('far').stroke === `url("${w('/snapshot/img/dot.png%3Fv=9')}")` &&
      paint('near').fill === 'url("#grad")' &&
      paint('near').filter === 'url("#grad")' &&
      paint('near')['marker-start'] === 'none' &&
      planted.urls.includes(`${site.origin('cdn')}/snapshot/sprite.svg`),
    JSON.stringify({ far: paint('far'), near: paint('near'), urls: planted.urls }),
  );

  t.section('one large text or attribute');
  const LIMIT = 8_000_000;
  const hugeOf = async (kind) => {
    await more.evaluate((k) => window.makeHuge(k), kind);
    const got = await snapIn({ brief: true }, { tab: moreTab });
    await more.evaluate(() => window.dropHuge());
    return got;
  };
  const hugeText = await hugeOf('text');
  const hugeAttr = await hugeOf('attr');
  t.check(
    'one text node of 20 million characters, or one attribute of 9 million, is cut where the character budget ends, not written whole: the walk stops there, closes what is open and says so',
    [hugeText, hugeAttr].every((r) => !r.error && r.truncated === 'bytes' && r.chars <= LIMIT + 2_000 && r.htmlEnd.endsWith('</html>') && r.htmlStart.includes('data-nc-truncated="bytes"')),
    JSON.stringify([hugeText, hugeAttr].map((r) => ({ error: r.error, truncated: r.truncated, chars: r.chars, end: r.htmlEnd?.slice(-80) }))),
  );

  t.section('frames a person acted in');
  await ext.evaluate((id, files) => chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, files }), moreTab, ['page/outline.js', 'page/agent.js']);
  await more.bringToFront();
  const infoOf = async (i) =>
    (await ext.evaluate(async (id) => (await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, func: () => globalThis.__netcapture?.snapInfo?.() ?? null })).map((r) => r.result), moreTab)).find((f) => f?.path?.length === 1 && f.path[0] === i) ?? null;
  await more.evaluate(() => window.focusFrame());
  await more.evaluate(() => document.getElementById('touch').contentDocument.getElementById('city').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
  const focused = await more.evaluate(() => document.getElementById('touch').contentDocument.activeElement?.id ?? null);
  const byScript = await infoOf(0);
  // Another frame, which no script touched: a person's click there.
  const box = await (await more.$('#click')).boundingBox();
  await more.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const byPerson = await infoOf(1);
  t.check(
    "a frame whose field a script focused, or in which a script dispatched a pointerdown, is not one a person acted in; one a person clicked in is",
    focused === 'city' && byScript?.touched === false && byPerson?.touched === true,
    JSON.stringify({ focused, byScript, byPerson }),
  );
});
