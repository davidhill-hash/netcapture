// DOM snapshots: a frame's document as it stood after its scripts ran, as
// HTML with every script removed, for a `snapshot` event
// (docs/events.md#snapshot). Part of the page agent: a classic script run in
// the extension's isolated world after page/describe.js, whose shadow roots,
// credential rules and ignore list it uses, and before page/agent.js, which
// takes a snapshot when the service worker asks. It defines
// globalThis.netcaptureSnapshot and nothing else, and reads the page without
// changing it: one synchronous walk builds a string (take()), and only the
// canvases are encoded after it, asynchronously (finish()).
//
// The rules are `snapshot/1` (design 3.5):
//
// - The document starts with <!DOCTYPE html> (none for a page in quirks
//   mode, which a doctype would lay out otherwise), and its head with
//   <meta charset="utf-8"> and <meta name="nc-snapshot" content="1;
//   url=<masked URL>; t=<ms>">.
// - Every shadow root, open or closed, is a declarative one: <template
//   shadowrootmode="open|closed"> as its host's first child.
// - <style> text is read from its sheet's rules (cssRules), so that rules a
//   script inserted are kept; its url() and @import are made absolute and
//   written to the resource layout below, and every `<` is `\3c `, so that
//   no captured CSS can close the element. Adopted sheets become <style
//   data-nc-adopted> at the end of the body, or of the shadow root. A sheet
//   over LIMITS.hoist characters is a part of its own (`../b/<hex>.css`).
// - A <link rel=stylesheet> stays a link to the stylesheet's captured body,
//   unless its rules changed since the agent first saw it (noteSheets()):
//   then it is written from its rules, `data-nc-from` naming where it came
//   from, and its own url() and @import resolved against where a redirect
//   served it from when the service worker says (`moved`), as Chrome tells a
//   page nothing of a redirect. A sheet whose rules cannot be read, as one
//   of another origin may be, stays a link.
// - Sheets are cached per capture (`cacheKey`): a sheet whose number of
//   rules has not changed is not read again, and a part already stored is
//   named by its digest (see done()), not sent again. A change made in
//   place, to a rule's style, is not seen.
// - Form state is written as it is now: an input's value, a checkbox's
//   checked, a select's chosen options, a textarea's text; with Mask
//   credentials on a credential's value is eight bullets and
//   data-nc-masked="<reason>", and a hidden input or a <meta> whose name says
//   it holds a credential or a token has no value, and data-nc-masked="token".
// - url() in an SVG presentation attribute (fill, stroke, filter, clip-path,
//   mask, the markers, cursor) is written to the resource layout, as in a
//   style attribute.
// - An image's src is the one it shows (currentSrc); srcset and sizes move to
//   data-nc-srcset and data-nc-sizes; a blob: image is data-nc-blob, and a
//   data: one is kept up to LIMITS.dataUri characters.
// - A canvas is encoded after the walk, to WebP, as a part set as its
//   background, at most `canvasPixels` pixels in all; one that cannot be
//   read is data-nc-canvas="tainted", one with no pixels "blank", one past
//   the pixels "skipped".
// - An undefined custom element has data-nc-undefined, and CSS that tells
//   defined elements from others (`:defined`) is written to read it.
// - Every rule goes by an element's name in lower case, which is how a
//   parser reads it back: one a script made as SCRIPT, META or an SVG
//   Script (createElementNS) is removed, or rewritten, as its lower-case
//   name is.
// - Removed: script, noscript, every on* attribute, javascript: URLs,
//   <meta http-equiv>, <meta name=referrer>, <base>, integrity,
//   crossorigin, nonce, ping, srcdoc, and links that preload, prefetch,
//   preconnect, prerender or name a manifest; <object>, <embed> and
//   <applet> are placeholders of their size. The page's own data-nc-*
//   attributes are left out, so that only the snapshot's say what they say.
// - Links and forms do not go anywhere: href moves to data-nc-href, a form's
//   action to data-nc-action and a button's formaction to
//   data-nc-formaction, each absolute and masked.
// - <a id="nc-scroll"> stands where the page was scrolled to; a scrolled
//   element inside the page has data-nc-scroll="x,y".
// - A frame's src is a placeholder the service worker replaces with the
//   frame's own snapshot (`nc-frame:<nonce>:<i>`, `i` its index in
//   window.frames), and data-nc-frame-url its masked URL, which the
//   service worker takes away from a frame the capture leaves out.
// - Past LIMITS.run consecutive siblings of a long run (rows, items,
//   options), the rest are written as a comment that counts them, and the
//   parent has data-nc-collapsed. They are counted as the walk passes them,
//   under its clock: a budget reached among them ends the count there.
// - An element Never describe keeps out (pageIgnore) is an empty element of
//   its size, data-nc-ignored.
// - Bounded: at most LIMITS.elements elements, LIMITS.chars characters (a
//   hoisted sheet's counted too) and LIMITS.ms milliseconds, looked at
//   every LIMITS.check nodes passed, before each form field, every
//   LIMITS.check rules of a sheet and after each sheet read. Past one, the
//   walk stops and closes what is open, and the document says which it
//   reached (data-nc-truncated). A text, an attribute, a field's value or
//   a sheet longer than the characters left is cut where they end, never
//   read or escaped whole. Nothing reads the whole page ahead of the walk:
//   what Never describe keeps out is tested element by element, the labels
//   of a tree are found once, as the first of its fields is read, and the
//   password fields the walk did not reach are noted after it, while the
//   time lasts. What no look at the clock can stop is one such query and
//   the style and layout Chrome brings up to date at the first scroll
//   position read, which a page that just changed is owed anyway.
//
// Resource layout: a resource URL is written as ../w/<scheme>/<host[:port]>
// <path>, its query after %3F, relative to where the service worker stores
// the document (s/<hex>), and a part as ../b/<placeholder>, which the service
// worker replaces with the part's digest. A placeholder carries the
// document's path in window.frames before the part's number,
// nc-part:<nonce>:<i>-<j>-<n> for the document at [i, j] and
// nc-part:<nonce>:<n> for the top's, so that no two documents of a
// snapshot, taken by one agent or by two, share one: the service worker
// names every part's digest to every agent, by placeholder.
//
// The page's DOM is read through the DOM's own getters, never the
// element's: a form's named fields shadow its properties (an input named
// "children" is form.children), and a document's named elements shadow the
// document's (an image named "URL" is document.URL).
//
// Text is the page's own words, not masked: data, never instructions.

(function (root) {
  'use strict';

  const D = root.netcaptureDescribe;
  if (!D) return;

  /** What one snapshot of a frame may take: elements, characters, milliseconds, and how often the clock is read; long runs, sheets, data: URLs, canvases, depth; the stylesheets a redirect moved it is told of. */
  const LIMITS = Object.freeze({
    elements: 100_000,
    chars: 8_000_000,
    ms: 250,
    check: 32,
    run: 100,
    hoist: 16_384,
    dataUri: 262_144,
    canvasPixels: 16_000_000,
    depth: 512,
    moved: 100,
  });
  const FORMAT = 'snapshot/1';
  /** What a masked field shows, whatever its length. */
  const BULLETS = '•'.repeat(8);

  const ELEMENT = 1;
  const TEXT = 3;
  const DOCUMENT = 9;
  const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
  const getAttribute = Element.prototype.getAttribute;
  const hasAttribute = Element.prototype.hasAttribute;
  const matches = Element.prototype.matches;
  const closest = Element.prototype.closest;
  const rectOf = Element.prototype.getBoundingClientRect;
  const querySelectorAll = Document.prototype.querySelectorAll;
  const fragmentQuery = DocumentFragment.prototype.querySelectorAll;
  const firstChildOf = getter(Node.prototype, 'firstChild');
  const nextSiblingOf = getter(Node.prototype, 'nextSibling');
  const nodeTypeOf = getter(Node.prototype, 'nodeType');
  const rootNodeOf = Node.prototype.getRootNode;
  const textContentOf = getter(Node.prototype, 'textContent');
  const baseUriOf = getter(Node.prototype, 'baseURI');
  const localNameOf = getter(Element.prototype, 'localName');
  const attributesOf = getter(Element.prototype, 'attributes');
  const elementChildren = getter(Element.prototype, 'children');
  const fragmentChildren = getter(DocumentFragment.prototype, 'children');
  const firstElementChildOf = getter(Element.prototype, 'firstElementChild');
  const scrollLeftOf = getter(Element.prototype, 'scrollLeft');
  const scrollTopOf = getter(Element.prototype, 'scrollTop');
  const shadowRootOf = getter(Element.prototype, 'shadowRoot');
  const documentUrlOf = getter(Document.prototype, 'URL');
  const documentElementOf = getter(Document.prototype, 'documentElement');
  const bodyOf = getter(Document.prototype, 'body');
  const titleOf = getter(Document.prototype, 'title');
  const compatModeOf = getter(Document.prototype, 'compatMode');
  const defaultViewOf = getter(Document.prototype, 'defaultView');
  const styleSheetsOf = getter(Document.prototype, 'styleSheets');
  const adoptedOf = (scope) => scope.adoptedStyleSheets;
  const attr = (el, name) => getAttribute.call(el, name);
  const has = (el, name) => hasAttribute.call(el, name);

  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'param', 'keygen', 'frame']);
  /** Elements whose text the parser reads as text, not markup: written as escaped text. */
  const TEXT_ONLY = new Set(['title', 'textarea', 'xmp', 'noembed', 'noframes', 'plaintext']);
  const PLACEHOLDERS = new Set(['object', 'embed', 'applet']);
  const ATTRS_DROPPED = new Set(['integrity', 'crossorigin', 'nonce', 'ping', 'srcdoc']);
  const LINKS_DROPPED = ['preload', 'prefetch', 'modulepreload', 'preconnect', 'dns-prefetch', 'prerender', 'manifest', 'import', 'serviceworker'];
  /** Links whose href is a resource the page shows. */
  const LINK_RESOURCES = ['icon', 'apple-touch-icon', 'apple-touch-icon-precomposed', 'mask-icon'];
  /** SVG presentation attributes whose value can name a resource with url(): paint servers, filters, clips, masks, markers, cursors. */
  const PAINT_ATTRS = new Set(['fill', 'stroke', 'filter', 'clip-path', 'mask', 'marker-start', 'marker-mid', 'marker-end', 'cursor']);
  /** Siblings that make a long run: by tag, or by role. */
  const RUN_TAGS = new Set(['tr', 'li', 'option', 'dt', 'dd', 'article']);
  const RUN_ROLES = new Set(['row', 'listitem', 'option', 'treeitem', 'article', 'gridcell']);
  /** Table parts and list items, whose placeholder keeps its element, so that the table or list keeps its shape. */
  const KEEP_TAG = new Set(['tr', 'td', 'th', 'tbody', 'thead', 'tfoot', 'caption', 'col', 'colgroup', 'li', 'option', 'dt', 'dd']);
  /** Elements that can host a shadow root, besides custom elements. */
  const SHADOW_HOSTS = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']);
  /** Names of hidden inputs and meta tags whose values are tokens. */
  const TOKEN_NAME = /csrf|xsrf|nonce|token/i;

  /**
   * The cache of sheets a capture's snapshots read, by sheet: { key,
   * length, foreign, from, text, urls } for one written inline, or { key,
   * length, foreign, from, hex, bytes, urls } for one hoisted into a part
   * the service worker has stored; `key` the capture's, `length` its number
   * of rules when read, `from` the URL its own URLs were resolved against,
   * `urls` the resources its url()s name, which a snapshot that takes it
   * from the cache names too.
   */
  let sheetCache = new WeakMap();
  /** The number of rules each linked sheet had when the agent first saw it. */
  const linkLengths = new WeakMap();
  /** The sheets hoisted by each snapshot finished, by nonce, every document's it took, for done() to name by their digests. */
  const awaiting = new Map();

  // A quote in text too, so that what looks like an attribute of the
  // snapshot's own, as ` data-nc-href="`, is only ever one it wrote.
  const escText = (s) => (/[&<>"]/.test(s) ? s.replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;')) : s);
  const escAttr = (s) => (/[&"<>]/.test(s) ? s.replace(/[&"<>]/g, (c) => (c === '&' ? '&amp;' : c === '"' ? '&quot;' : c === '<' ? '&lt;' : '&gt;')) : s);

  /** `text` with its runs of white space made one space, trimmed and clipped. */
  const clean = (text, max) => {
    const flat = String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    return flat.length <= max ? flat : flat.slice(0, max).replace(/[\ud800-\udbff]$/, '');
  };

  /** Whether the space-separated `rel` holds one of `names`. */
  const relHas = (rel, names) => names.some((name) => rel.includes(` ${name} `));

  /**
   * Where a resource at `url` (absolute, masked) is written: ../w/<scheme>/
   * <host[:port]><path>, its query after %3F (a `?` in it as %3F too), its
   * fragment kept. Null for a URL that is not http(s).
   */
  function resourcePath(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const query = parsed.search ? `%3F${parsed.search.slice(1).replace(/\?/g, '%3F')}` : '';
    return `../w/${parsed.protocol.slice(0, -1)}/${parsed.host}${parsed.pathname || '/'}${query}${parsed.hash}`;
  }

  /** A CSS string's text, its escapes read: `\"` is `"`, `\3c ` is `<`. */
  function unescapeCss(text) {
    if (!text.includes('\\')) return text;
    return text.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|([\s\S]))/g, (m, hex, ch) => {
      if (hex) {
        const code = Number.parseInt(hex, 16);
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code);
      }
      return ch === '\n' ? '' : ch;
    });
  }

  /** `text` as the content of a double-quoted CSS string. */
  const escCssString = (text) => text.replace(/["\\\n\r]/g, (c) => (c === '\n' ? '\\a ' : c === '\r' ? '\\d ' : `\\${c}`));

  /** url(...) in CSS text, in the three ways it is written. */
  const URL_TOKEN = /url\(\s*(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|([^)"'\s]*))\s*\)/gi;

  /**
   * Take a snapshot of `doc`, synchronously: { format, html, title, url,
   * viewport, nodes, chars, ms, truncated, frames, urls, parts, reused,
   * canvases, sheets, nonce, cacheKey }. finish() then encodes its canvases
   * and gives what the service worker is sent.
   *
   * `nonce` is the snapshot's, which the placeholders of its frames and
   * parts carry, so that nothing the page wrote can be taken for one;
   * `path` the document's in window.frames from the top, which its parts'
   * placeholders carry before their numbers, so that no other document of
   * the snapshot names one of them;
   * `cacheKey` the capture's, for the sheet cache; `ignore` the selectors of
   * Never describe (ignoreSelectors()); `maskUrl` masks a URL (mask.js), or
   * is null, and `mask` false, with Mask credentials off; `limits` replaces
   * LIMITS for a test; `clock` gives the milliseconds the time budget
   * counts; `canvasPixels` the pixels its canvases may take; `moved` maps
   * the URL of each stylesheet a redirect served from elsewhere to where,
   * both masked and without their fragments, as the worker recorded them.
   *
   * `frames` lists the frames written as placeholders, { i, url }; `urls`
   * every resource URL written, masked and absolute, without its fragment;
   * `parts` the sheets hoisted, { part, mimeType, text }; `reused` those
   * named by digest from the cache, { digest, bytes }.
   */
  function take({ doc = root.document, nonce = 'n', path = [], cacheKey = '', ignore = [], maskUrl = null, mask = true, limits = LIMITS, clock = () => performance.now(), canvasPixels = limits.canvasPixels, moved = null } = {}) {
    const started = clock();
    const view = defaultViewOf.call(doc) ?? root;
    const docUrl = documentUrlOf.call(doc);
    const docElement = documentElementOf.call(doc);
    const body = bodyOf.call(doc);
    const out = [];
    let chars = 0;
    let count = 0;
    let passed = 0;
    let truncated = null;
    let partCount = 0;
    /** What this document's parts' placeholders carry before their numbers: its path, each index and a `-`. */
    const scope = Array.isArray(path) ? path.map((i) => `${i}-`).join('') : '';
    let pixels = 0;
    let htmlAt = -1;
    const urls = new Set();
    const frames = [];
    const parts = [];
    const canvases = [];
    const reused = new Map();
    const sheets = [];
    const maskedSelects = new WeakSet();
    let base = docUrl;
    try {
      base = baseUriOf.call(doc) || docUrl;
    } catch {
      base = docUrl;
    }
    const masked = (url) => (maskUrl ? maskUrl(url) : url);
    /** Where a redirect served each stylesheet it moved from, by the URL asked for, as the worker says: at most LIMITS.moved, http(s) only. */
    const served = new Map();
    if (moved && typeof moved === 'object') {
      for (const [from, to] of Object.entries(moved).slice(0, limits.moved)) if (typeof to === 'string' && /^https?:\/\//i.test(to)) served.set(from, to);
    }
    const put = (text) => {
      out.push(text);
      chars += text.length;
    };
    /** What the character budget has left once `used` more are written. */
    const room = (used = 0) => limits.chars - chars - used;
    /**
     * Text of the page's, `raw`, as `esc` writes it, no longer than the
     * character budget has left once `used` more are written. One text node,
     * attribute or field can hold more than the whole budget (a JSON
     * response Chrome shows in one <pre>, a data-* attribute holding a
     * blob): it is cut there, never escaped or copied whole, and the walk
     * stops (`bytes`). A reference such as &amp; is never cut in two.
     */
    const fit = (raw, esc = escText, used = 0) => {
      const left = room(used);
      if (raw.length <= left) {
        const text = esc(raw);
        if (text.length <= left) return text;
      }
      truncated = 'bytes';
      if (left <= 0) return '';
      let text = esc(raw.slice(0, left));
      if (text.length > left) {
        text = text.slice(0, left);
        const amp = text.lastIndexOf('&');
        if (amp !== -1 && !text.includes(';', amp)) text = text.slice(0, amp);
      }
      return text.replace(/[\ud800-\udbff]$/, '');
    };
    /** `raw` cut to what the budget has left, for text that is rewritten before it is written (CSS); past it, the walk stops. */
    const clipped = (raw, used = 0) => {
      const left = Math.max(0, room(used));
      if (raw.length <= left) return raw;
      truncated = 'bytes';
      return raw.slice(0, left).replace(/[\ud800-\udbff]$/, '');
    };
    /** Whether a budget is reached, as looked at every LIMITS.check nodes, before each field and around each sheet read. */
    const over = () => {
      if (truncated) return true;
      if (count > limits.elements) truncated = 'elements';
      else if (chars > limits.chars) truncated = 'bytes';
      else if (clock() - started > limits.ms) truncated = 'time';
      return truncated !== null;
    };

    noteSheets(doc);

    // The frames of this document, by the window each shows, for their index.
    const frameIndex = new Map();
    try {
      for (let i = 0; i < view.frames.length; i++) frameIndex.set(view.frames[i], i);
    } catch {
      // A document without frames to read.
    }

    // Each element the walk reaches is tested on its own, never the whole
    // document first, through the DOM's own matches: one that cannot be
    // tested counts as ignored, as ignoreSelectors() keeps those that parse.
    const ignored = (el) => {
      for (const selector of ignore) {
        try {
          if (matches.call(el, selector)) return true;
        } catch {
          return true;
        }
      }
      return false;
    };

    /** The labels of each field, by the tree it is in, found once: { labelsOf } in place of el.labels, which walks the whole tree for each field whenever the DOM has changed. */
    const labelsIn = new Map();
    const labelsOf = (el) => {
      const tree = rootNodeOf.call(el);
      let found = labelsIn.get(tree);
      if (!found) {
        found = new Map();
        labelsIn.set(tree, found);
        for (const label of (nodeTypeOf.call(tree) === DOCUMENT ? querySelectorAll : fragmentQuery).call(tree, 'label')) {
          const control = label.control;
          if (!control) continue;
          const labels = found.get(control);
          if (labels) labels.push(label);
          else found.set(control, [label]);
        }
      }
      return found.get(el) ?? [];
    };
    const fieldOptions = { labelsOf };

    /** An absolute URL from `value`, resolved against the document's own base, or null. */
    const absolute = (value, from = base) => {
      if (typeof value !== 'string') return null;
      const text = value.trim();
      if (!text) return null;
      try {
        return new URL(text, from).href;
      } catch {
        return null;
      }
    };
    /** An absolute URL as the snapshot writes it, masked, its fragment kept apart: [masked URL without fragment, fragment]. */
    const split = (abs) => {
      const hash = abs.indexOf('#');
      return hash === -1 ? [masked(abs), ''] : [masked(abs.slice(0, hash)), abs.slice(hash)];
    };
    /** The URLs a sheet being read names, kept with it in the sheet cache. */
    let naming = null;
    /** A resource as written: its place in the resource layout, a data: URL up to LIMITS.dataUri, or null for none. */
    const resource = (value, from = base) => {
      const abs = absolute(value, from);
      if (!abs) return null;
      if (/^data:/i.test(abs)) return abs.length <= limits.dataUri ? abs : null;
      const [url, hash] = split(abs);
      const path = resourcePath(url + hash);
      if (path) {
        urls.add(url);
        naming?.add(url);
      }
      return path;
    };
    /** A link's URL as written in a data-nc-* attribute: absolute and masked; none for javascript:. */
    const linkUrl = (value) => {
      const abs = absolute(value);
      if (!abs || /^javascript:/i.test(abs)) return null;
      return masked(abs);
    };

    /** CSS text with its url()s written to the resource layout, `:defined` read from data-nc-undefined, and `<` (and in foreign content `&`) escaped. */
    const css = (text, from, foreign = false) => {
      let s = text.replace(URL_TOKEN, (m, dq, sq, bare) => {
        const raw = unescapeCss(dq ?? sq ?? bare ?? '');
        if (!raw || raw.startsWith('#')) return `url("${escCssString(raw)}")`;
        const path = resource(raw, from);
        return path ? `url("${escCssString(path)}")` : 'url("")';
      });
      if (s.includes(':defined')) s = s.replace(/:not\(\s*:defined\s*\)/g, '[data-nc-undefined]').replace(/:defined\b/g, ':not([data-nc-undefined])');
      s = s.replace(/</g, '\\3c ');
      if (foreign) s = s.replace(/&/g, '\\26 ');
      return s;
    };

    /**
     * A sheet, from its rules, or null when they cannot be read: { text } to
     * write inline, { part } for one hoisted into a part of its own, or
     * { hex, bytes } for one stored already, from the cache.
     */
    const sheetOf = (sheet, from, foreign = false) => {
      let rules;
      try {
        rules = sheet?.cssRules;
      } catch {
        return null;
      }
      if (!rules) return null;
      const length = rules.length;
      const cached = sheetCache.get(sheet);
      if (cached && cached.key === cacheKey && cached.length === length && cached.foreign === foreign && cached.from === from) {
        // What it names is named again, though it is not read.
        for (const url of cached.urls ?? []) urls.add(url);
        if (cached.hex) {
          reused.set(cached.hex, cached.bytes);
          return { hex: cached.hex };
        }
        return { text: cached.text };
      }
      // None past a budget, and its rules up to what the budget has left,
      // which a sheet's own part counts toward too: a sheet can hold more
      // than the time has left, so each rule is rewritten as it is read,
      // and the clock read as they are.
      if (truncated) return null;
      const lines = [];
      const named = new Set();
      let read = 0;
      let cut = false;
      naming = named;
      for (let i = 0; i < length; i++) {
        if (i % limits.check === 0 && over()) {
          cut = true;
          break;
        }
        const rule = rules[i].cssText;
        if (read + rule.length + 1 > room()) {
          cut = true;
          truncated = 'bytes';
          break;
        }
        const written = css(rule, from, foreign);
        read += written.length + 1;
        lines.push(written);
      }
      naming = null;
      const text = lines.join('\n');
      over();
      if (text.length > limits.hoist) {
        const part = `nc-part:${nonce}:${scope}${partCount++}`;
        chars += text.length;
        parts.push({ part, mimeType: 'text/css', text });
        // A sheet cut short is not kept to be named again.
        if (!cut) sheets.push({ part, sheet, length, foreign, from, urls: [...named] });
        return { part };
      }
      if (!cut) sheetCache.set(sheet, { key: cacheKey, length, text, foreign, from, urls: [...named] });
      return { text };
    };

    /** A sheet written where its element stands, with `attrs` on it. */
    const writeSheet = (got, attrs) => {
      if (got.text !== undefined) return put(`<style${attrs}>${got.text}</style>`);
      const href = got.hex ? `../b/${got.hex.slice(7)}.css` : `../b/${got.part}.css`;
      put(`<link rel="stylesheet"${attrs} href="${escAttr(href)}">`);
    };

    /** The adopted sheets of a document or a shadow root, at its end. */
    const adopted = (scope) => {
      let list;
      try {
        list = adoptedOf(scope);
      } catch {
        return;
      }
      if (!list?.length) return;
      for (const sheet of list) {
        const got = sheetOf(sheet, base);
        if (got) writeSheet(got, ' data-nc-adopted');
      }
    };

    /** A shadow root of `el`: an open one, or a closed one through chrome.dom. */
    const shadowOf = (el, tag) => {
      const open = shadowRootOf.call(el);
      if (open) return open;
      if (!tag.includes('-') && !SHADOW_HOSTS.has(tag)) return null;
      try {
        return root.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? null;
      } catch {
        return null;
      }
    };

    /** Why a field's value is masked, or null. */
    const reasonOf = (el, value) => {
      if (!mask) return null;
      try {
        const boxes = D.compositeOf(el);
        if (boxes) return D.compositeReason(boxes, boxes.map((box) => String(box.value ?? '')).join(''), fieldOptions);
        return D.fieldReason(el, fieldOptions) ?? D.valueReason(el, value) ?? (D.cardStartIn(el, value) ? 'card' : null);
      } catch {
        return null;
      }
    };

    /** A srcset with its URLs absolute and masked. */
    const srcsetOf = (value) =>
      String(value)
        .split(',')
        .map((item) => {
          const [url, ...rest] = item.trim().split(/\s+/);
          const abs = absolute(url);
          return abs && !/^javascript:/i.test(abs) ? [masked(abs), ...rest].join(' ') : '';
        })
        .filter(Boolean)
        .join(', ');

    /**
     * The attributes of `el` as written: what the rules move, rewrite or
     * leave out of its own, `own` those the element's state gives it
     * (written by the caller), and `style` added to its style.
     */
    const attrsOf = (el, tag, foreign, style = '') => {
      let s = '';
      let styled = false;
      const rel = tag === 'link' ? ` ${String(attr(el, 'rel') ?? '').toLowerCase()} ` : '';
      for (const a of attributesOf.call(el)) {
        const name = a.name;
        const lower = name.toLowerCase();
        const value = a.value;
        if (lower.startsWith('on') || ATTRS_DROPPED.has(lower) || lower.startsWith('data-nc-')) continue;
        if (lower === 'href' || lower === 'xlink:href') {
          if (foreign && (tag === 'use' || tag === 'image' || tag === 'feimage')) {
            if (value.trim().startsWith('#')) s += ` ${name}="${fit(value, escAttr, s.length)}"`;
            else {
              const path = resource(value);
              if (path) s += ` ${name}="${escAttr(path)}"`;
            }
            continue;
          }
          if (tag === 'link' && relHas(rel, LINK_RESOURCES)) {
            const path = resource(value);
            if (path) s += ` href="${escAttr(path)}"`;
            continue;
          }
          const url = linkUrl(value);
          if (url) s += ` data-nc-href="${escAttr(url)}"`;
          continue;
        }
        if (lower === 'action' && tag === 'form') continue;
        if (lower === 'formaction') {
          const url = linkUrl(value);
          if (url) s += ` data-nc-formaction="${escAttr(url)}"`;
          continue;
        }
        if (lower === 'src' || lower === 'poster' || lower === 'background') {
          if (tag === 'img' || tag === 'iframe' || tag === 'frame') continue;
          const path = resource(value);
          if (path) s += ` ${name}="${escAttr(path)}"`;
          continue;
        }
        if (lower === 'srcset' || lower === 'imagesrcset') {
          s += ` data-nc-srcset="${fit(srcsetOf(clipped(value, s.length)), escAttr, s.length)}"`;
          continue;
        }
        if (lower === 'sizes' && (tag === 'img' || tag === 'source')) {
          s += ` data-nc-sizes="${fit(value, escAttr, s.length)}"`;
          continue;
        }
        if (lower === 'style') {
          const own = css(clipped(value, s.length), base, foreign);
          s += ` style="${fit(style ? `${own}${own && !own.trim().endsWith(';') ? ';' : ''}${style}` : own, escAttr, s.length)}"`;
          styled = true;
          continue;
        }
        // SVG paint, a filter or a clip that names another resource: written to the resource layout, a #fragment of the document's own kept.
        if (foreign && PAINT_ATTRS.has(lower) && /url\(/i.test(value)) {
          s += ` ${name}="${fit(css(clipped(value, s.length), base), escAttr, s.length)}"`;
          continue;
        }
        if (/^\s*javascript:/i.test(value)) continue;
        if (tag === 'input' && (lower === 'value' || lower === 'checked')) continue;
        if (tag === 'option' && lower === 'selected') continue;
        if (tag === 'meta' && lower === 'content' && tokenMeta(el)) continue;
        s += ` ${name}="${fit(value, escAttr, s.length + name.length)}"`;
      }
      if (style && !styled) s += ` style="${escAttr(style)}"`;
      return s;
    };

    /** Whether a <meta> holds a token or a credential, which masking leaves out. */
    const tokenMeta = (el) => {
      if (!mask) return false;
      const name = `${attr(el, 'name') ?? ''} ${attr(el, 'property') ?? ''}`;
      return TOKEN_NAME.test(name) || Boolean(root.netcaptureMask?.keyReason?.(String(attr(el, 'name') ?? '')));
    };

    /** An element's box, in CSS pixels. */
    const sizeOf = (el) => {
      try {
        const box = rectOf.call(el);
        return [Math.round(box.width), Math.round(box.height)];
      } catch {
        return [0, 0];
      }
    };

    /** The empty element of `el`'s size that stands for it, with `extra` on it. */
    const placeholder = (el, tag, extra) => {
      const [w, h] = sizeOf(el);
      const name = KEEP_TAG.has(tag) ? tag : 'div';
      let display = 'block';
      if (name === 'div') {
        try {
          display = getComputedStyle(el).display === 'inline' ? 'inline-block' : 'block';
        } catch {
          display = 'block';
        }
      }
      const style = name === 'div' ? `display:${display};width:${w}px;height:${h}px` : `width:${w}px;height:${h}px`;
      put(`<${name}${extra} style="${style}"></${name}>`);
    };

    /**
     * The children of `scope` (an element, a shadow root or a template's
     * content), in order, and how many a long run left out. With `long` (it
     * has over LIMITS.run element children), consecutive siblings of a
     * run's tag or role past the first LIMITS.run are counted and not
     * walked, and a comment stands where the first of them stood, written
     * when the run ends, the count being known only then. Every node passed
     * counts toward the next look at the clock, those a run leaves out too.
     */
    const children = (scope, depth, foreign, long) => {
      let left = 0;
      let inRun = false;
      /** The run being followed, its tag null for none; how many of it so far, how many of those left out, and where its comment goes. */
      let runTag = null;
      let runRole = '';
      let run = 0;
      let gone = 0;
      let comment = -1;
      const endRun = () => {
        if (comment === -1) return;
        const text = `<!-- nc-collapsed: ${gone.toLocaleString('en-US')} more ${runTag.replace(/[^a-z0-9-]/gi, '')} -->`;
        out[comment] = text;
        chars += text.length;
        left += gone;
        gone = 0;
        comment = -1;
      };
      for (let node = firstChildOf.call(scope); node; node = nextSiblingOf.call(node)) {
        if (truncated || (++passed % limits.check === 0 && over())) break;
        const type = nodeTypeOf.call(node);
        if (type === ELEMENT) {
          if (long) {
            const tag = localNameOf.call(node).toLowerCase();
            const role = attr(node, 'role') ?? '';
            if (tag === runTag && role === runRole) {
              run += 1;
              if (run > limits.run) {
                if (comment === -1) {
                  comment = out.length;
                  out.push('');
                }
                gone += 1;
                inRun = true;
                continue;
              }
            } else {
              endRun();
              runTag = RUN_TAGS.has(tag) || RUN_ROLES.has(role) ? tag : null;
              runRole = role;
              run = 1;
            }
          }
          inRun = false;
          element(node, depth + 1, foreign);
        } else if (type === TEXT) {
          const data = node.data;
          if (inRun && !/\S/.test(data)) continue;
          put(fit(data));
        }
      }
      endRun();
      return left;
    };

    function element(el, depth, foreign) {
      if (truncated) return;
      count += 1;
      if (chars > limits.chars) {
        truncated = 'bytes';
        return;
      }
      // The element as it is written, and the name its rules go by: the one
      // a parser reads it back as. A script can make an element named
      // SCRIPT, META or Script (createElementNS), which no parser makes and
      // which, written as it is, is read back as a live script or refresh.
      const tag = localNameOf.call(el);
      const name = tag.toLowerCase();
      if (name === 'script' || name === 'noscript' || name === 'base') return;
      // The page's own charset too: a snapshot is UTF-8, and says so first.
      if (name === 'meta' && (has(el, 'http-equiv') || has(el, 'charset') || String(attr(el, 'name') ?? '').toLowerCase() === 'referrer')) return;
      // An SVG animation that would set a link at run time.
      if (foreign && (name === 'set' || name === 'animate') && /href/i.test(String(attr(el, 'attributeName') ?? ''))) return;
      const inForeign = foreign || name === 'svg' || name === 'math';
      if (ignored(el)) return placeholder(el, name, ' data-nc-ignored');
      if (PLACEHOLDERS.has(name)) {
        const url = linkUrl(attr(el, 'data') ?? attr(el, 'src') ?? attr(el, 'code') ?? '');
        return placeholder(el, name, ` data-nc-object="${name}"${url ? ` data-nc-url="${escAttr(url)}"` : ''}`);
      }
      if (name === 'link') return link(el);
      if (name === 'style') return style(el, inForeign);
      if (depth > limits.depth) return;

      // Reading a field can look through all its tree (compositeOf()), so the clock is read before each.
      if ((name === 'input' || name === 'select' || name === 'textarea') && over()) return;

      // What the element's state gives it, besides its own attributes.
      let extra = '';
      let background = '';
      if (name === 'input') extra += inputState(el);
      else if (name === 'option') {
        const select = closest.call(el, 'select');
        if (el.selected && !(select && maskedSelects.has(select))) extra += ' selected';
      } else if (name === 'select') {
        const reason = mask ? D.fieldReason(el, fieldOptions) : null;
        if (reason) {
          maskedSelects.add(el);
          extra += ` data-nc-masked="${escAttr(reason)}"`;
        }
      } else if (name === 'form') {
        const action = attr(el, 'action');
        const url = linkUrl(action && action.trim() ? action : docUrl);
        if (url) extra += ` data-nc-action="${escAttr(url)}"`;
      } else if (name === 'img') extra += imageSrc(el);
      else if (name === 'iframe' || name === 'frame') extra += frameSrc(el);
      else if (name === 'canvas') [extra, background] = canvasOf(el);
      else if (name === 'meta' && tokenMeta(el) && has(el, 'content')) extra += ' data-nc-masked="token"';
      if (name.includes('-')) {
        try {
          if (!matches.call(el, ':defined')) extra += ' data-nc-undefined';
        } catch {
          // A name the selector cannot test.
        }
      }
      // Where an element inside the page was scrolled to; the page's own scroll is the anchor's.
      if ((firstElementChildOf.call(el) || name === 'textarea') && el !== docElement && el !== body) {
        const x = scrollLeftOf.call(el);
        const y = scrollTopOf.call(el);
        if (x || y) extra += ` data-nc-scroll="${Math.round(x)},${Math.round(y)}"`;
      }
      // A template's own content, which one a script named TEMPLATE has none of.
      const content = name === 'template' ? el.content : null;
      const list = content ? null : elementChildren.call(el);
      const long = list !== null && list.length > limits.run;

      const opened = out.length;
      if (el === docElement) htmlAt = opened;
      put(`<${tag}${attrsOf(el, name, inForeign, background)}${extra}>`);
      if (VOID.has(name)) return;

      if (name === 'head' && depth <= 1) {
        put('<meta charset="utf-8">');
        put(`<meta name="nc-snapshot" content="${escAttr(`1; url=${masked(docUrl)}; t=${Math.round(Date.now())}`)}">`);
      }
      if (el === body) {
        const x = Math.round(view.scrollX ?? 0);
        const y = Math.round(view.scrollY ?? 0);
        put(`<a id="nc-scroll" style="position:absolute;left:${x}px;top:${y}px;width:1px;height:1px"></a>`);
      }
      if (TEXT_ONLY.has(name) && !inForeign) {
        if (name === 'textarea') {
          const value = String(typeof el.value === 'string' ? el.value : textContentOf.call(el) ?? '');
          const reason = reasonOf(el, value);
          put(fit(reason ? (value ? BULLETS : '') : value));
        } else put(fit(textContentOf.call(el) ?? ''));
        put(`</${tag}>`);
        return;
      }
      if (name === 'iframe' || name === 'frame') {
        put(`</${tag}>`);
        return;
      }
      // A shadow root, as a declarative one, first.
      const shadow = shadowOf(el, name);
      if (shadow) {
        put(`<template shadowrootmode="${shadow.mode === 'closed' ? 'closed' : 'open'}"${shadow.delegatesFocus ? ' shadowrootdelegatesfocus' : ''}>`);
        children(shadow, depth, inForeign, fragmentChildren.call(shadow).length > limits.run);
        adopted(shadow);
        put('</template>');
      }
      if (content) children(content, depth, inForeign, false);
      else {
        // Said on the open tag once it is known, as it was written.
        const left = children(el, depth, inForeign, long);
        if (left) {
          const said = ` data-nc-collapsed="${left}"`;
          out[opened] = `${out[opened].slice(0, -1)}${said}>`;
          chars += said.length;
        }
      }
      if (el === body || (el === docElement && !body)) adopted(doc);
      put(`</${tag}>`);
    }

    /** A <style>, from its sheet's rules; in a template, whose styles are not applied and have no sheet, from its text. */
    function style(el, foreign) {
      const attrs = attrsOf(el, 'style', foreign);
      if (el.sheet) {
        const got = sheetOf(el.sheet, base, foreign);
        if (got) writeSheet(got, attrs);
        return;
      }
      put(`<style${attrs}>${css(clipped(textContentOf.call(el) ?? '', attrs.length), base, foreign)}</style>`);
    }

    function link(el) {
      const rel = ` ${String(attr(el, 'rel') ?? '').toLowerCase()} `;
      if (relHas(rel, LINKS_DROPPED)) return;
      if (!rel.includes(' stylesheet ')) return put(`<link${attrsOf(el, 'link', false)}>`);
      const href = attr(el, 'href');
      if (!href || /^\s*javascript:/i.test(href)) return;
      const sheet = el.sheet;
      let rules = null;
      try {
        rules = sheet?.cssRules ?? null;
      } catch {
        rules = null;
      }
      const seen = sheet ? linkLengths.get(sheet) : undefined;
      if (sheet && rules && seen !== undefined && rules.length !== seen) {
        // Changed since the agent first saw it: written from its rules, its
        // own URLs resolved where a redirect served it from, which the page
        // cannot know (sheet.href is the URL linked) and the worker says.
        const from = absolute(href) ?? base;
        const linked = sheet.href ?? from;
        const got = sheetOf(sheet, served.get(masked(linked.split('#')[0])) ?? linked);
        if (got) {
          const media = attr(el, 'media');
          return writeSheet(got, `${media ? ` media="${escAttr(media)}"` : ''} data-nc-from="${escAttr(masked(from))}"`);
        }
      }
      const path = resource(href);
      if (!path) return;
      let s = '';
      for (const a of attributesOf.call(el)) {
        const lower = a.name.toLowerCase();
        if (lower === 'href' || lower.startsWith('on') || ATTRS_DROPPED.has(lower) || lower.startsWith('data-nc-')) continue;
        s += ` ${a.name}="${fit(a.value, escAttr, s.length)}"`;
      }
      put(`<link${s} href="${escAttr(path)}">`);
    }

    function inputState(el) {
      const type = String(el.type ?? 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        const value = attr(el, 'value');
        return `${value !== null ? ` value="${fit(value, escAttr)}"` : ''}${el.checked ? ' checked' : ''}`;
      }
      if (type === 'file') return '';
      if (type === 'hidden') {
        const name = String(attr(el, 'name') ?? '');
        if (mask && (TOKEN_NAME.test(`${name} ${attr(el, 'id') ?? ''}`) || root.netcaptureMask?.keyReason?.(name))) return ' data-nc-masked="token"';
        return ` value="${fit(String(el.value ?? ''), escAttr)}"`;
      }
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') {
        const value = attr(el, 'value');
        return value !== null ? ` value="${fit(value, escAttr)}"` : '';
      }
      const value = String(el.value ?? '');
      const reason = reasonOf(el, value);
      if (reason) return ` value="${value ? BULLETS : ''}" data-nc-masked="${escAttr(reason)}"`;
      return value ? ` value="${fit(value, escAttr)}"` : '';
    }

    function imageSrc(el) {
      const shown = el.currentSrc || attr(el, 'src') || '';
      if (!shown) return '';
      if (/^blob:/i.test(shown)) return ' data-nc-blob=""';
      if (/^data:/i.test(shown)) return shown.length <= limits.dataUri ? ` src="${escAttr(shown)}"` : ` data-nc-data="${shown.length}"`;
      const path = resource(shown);
      return path ? ` src="${escAttr(path)}"` : '';
    }

    function frameSrc(el) {
      let shown = null;
      try {
        shown = el.contentWindow;
      } catch {
        shown = null;
      }
      const i = shown ? frameIndex.get(shown) : undefined;
      let url = attr(el, 'src') ? absolute(attr(el, 'src')) : has(el, 'srcdoc') ? 'about:srcdoc' : 'about:blank';
      try {
        const inner = el.contentDocument;
        if (inner) url = documentUrlOf.call(inner);
      } catch {
        // Another origin's.
      }
      const said = url && !/^javascript:/i.test(url) ? masked(url) : '';
      const named = said ? ` data-nc-frame-url="${escAttr(said)}"` : '';
      if (i === undefined) return ` src="about:blank"${named}`;
      frames.push({ i, url: said });
      return ` src="nc-frame:${nonce}:${i}"${named}`;
    }

    /** A canvas's attribute, and the background that shows it: [attribute, style]. */
    function canvasOf(el) {
      const w = el.width;
      const h = el.height;
      if (!w || !h) return [' data-nc-canvas="blank"', ''];
      if (pixels + w * h > canvasPixels) return [' data-nc-canvas="skipped"', ''];
      pixels += w * h;
      const part = `nc-part:${nonce}:${scope}${partCount++}`;
      canvases.push({ el, part });
      // Longhands, so that a background colour of the page's own stays under it.
      return [` data-nc-canvas="${part}"`, canvasBackground(part)];
    }

    if (compatModeOf.call(doc) !== 'BackCompat') put('<!DOCTYPE html>');
    if (docElement) element(docElement, 0, false);
    // The password fields it did not reach, should a later walk find them
    // shown as text: the one query of the whole document, while the time lasts.
    if (clock() - started <= limits.ms) D.notePasswords(doc);
    // What was open is closed: the walk unwound through each element's end.
    if (truncated && htmlAt !== -1) out[htmlAt] = out[htmlAt].replace(/^<html/i, (open) => `${open} data-nc-truncated="${truncated}"`);
    const viewport = {
      w: Math.round(view.innerWidth ?? 0),
      h: Math.round(view.innerHeight ?? 0),
      dpr: Number(view.devicePixelRatio) || 1,
      x: Math.round(view.scrollX ?? 0),
      y: Math.round(view.scrollY ?? 0),
    };
    const html = out.join('');
    let title;
    try {
      title = clean(titleOf.call(doc) ?? '', 300) || undefined;
    } catch {
      title = undefined;
    }
    return {
      format: FORMAT,
      html,
      title,
      url: masked(docUrl),
      viewport,
      nodes: count,
      chars: html.length,
      truncated: truncated ?? undefined,
      frames,
      urls: [...urls],
      parts,
      reused: [...reused].map(([digest, bytes]) => ({ digest, bytes })),
      canvases,
      sheets,
      nonce,
      cacheKey,
      ms: Math.round((clock() - started) * 10) / 10,
    };
  }

  /** What shows a canvas's part as its background. */
  const canvasBackground = (part) => `background-image:url("../b/${part}.webp");background-size:100% 100%;background-repeat:no-repeat`;

  /** The bytes of a Blob as base64, read in pieces. */
  async function base64Of(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  /**
   * What the service worker is sent of a snapshot take() gave, as plain
   * data: its canvases encoded to WebP (quality 0.8) as parts, each said in
   * its data-nc-canvas to be `webp`, or `tainted` or `blank` with no
   * background; the sheets it hoisted kept for done().
   */
  async function finish(taken) {
    let html = taken.html;
    const parts = [...taken.parts];
    for (const { el, part } of taken.canvases) {
      let state = 'webp';
      let data = null;
      try {
        const blob = await new Promise((resolve, reject) => {
          try {
            el.toBlob(resolve, 'image/webp', 0.8);
          } catch (err) {
            reject(err);
          }
        });
        if (!blob) state = 'blank';
        else data = await base64Of(blob);
      } catch {
        state = 'tainted';
      }
      html = html.replace(`data-nc-canvas="${part}"`, `data-nc-canvas="${state}"`);
      if (data) parts.push({ part, mimeType: 'image/webp', encoding: 'base64', data });
      else {
        // No image: its background goes, and with it a style it alone made.
        const background = escAttr(canvasBackground(part));
        html = html.replace(` style="${background}"`, '').replace(`;${background}`, '').replace(background, '');
      }
    }
    if (taken.sheets.length) {
      // An agent takes its own document and those it adopts under one nonce: done() names all their sheets.
      const prior = awaiting.get(taken.nonce);
      awaiting.delete(taken.nonce);
      awaiting.set(taken.nonce, { key: taken.cacheKey, sheets: [...(prior?.key === taken.cacheKey ? prior.sheets : []), ...taken.sheets] });
      while (awaiting.size > 16) awaiting.delete(awaiting.keys().next().value);
    }
    const { canvases, sheets, ...rest } = taken;
    return { ...rest, html, parts, chars: html.length };
  }

  /**
   * The service worker stored a snapshot's parts: `digests` maps each part's
   * placeholder to { digest, bytes }. The sheets hoisted into them are named
   * by their digests from then on, in the capture's later snapshots.
   */
  function done(nonce, digests) {
    const taken = awaiting.get(nonce);
    awaiting.delete(nonce);
    if (!taken || !digests || typeof digests !== 'object') return;
    for (const { part, sheet, length, foreign, from, urls } of taken.sheets) {
      const stored = digests[part];
      if (stored && typeof stored.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(stored.digest) && Number.isSafeInteger(stored.bytes)) {
        sheetCache.set(sheet, { key: taken.key, length, foreign, from, hex: stored.digest, bytes: stored.bytes, urls });
      }
    }
  }

  /** Note the number of rules of each linked sheet of `doc` the first time it is seen, which tells later whether a script changed it. */
  function noteSheets(doc = root.document) {
    try {
      for (const sheet of styleSheetsOf.call(doc)) {
        if (linkLengths.has(sheet) || !sheet.href) continue;
        try {
          linkLengths.set(sheet, sheet.cssRules.length);
        } catch {
          // Another origin's, whose rules cannot be read: it stays a link.
        }
      }
    } catch {
      // A document without sheets to read.
    }
  }

  /** Forget the sheet cache, as a test does to read every sheet again. */
  function forget() {
    sheetCache = new WeakMap();
    awaiting.clear();
  }

  root.netcaptureSnapshot = Object.freeze({ LIMITS, FORMAT, BULLETS, take, finish, done, noteSheets, resourcePath, forget });
})(globalThis);
