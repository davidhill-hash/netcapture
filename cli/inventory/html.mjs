// What the reports read of an HTML body: its title, its <meta> tags and its
// hidden fields, the places a page hands a value to its scripts and forms,
// as a CSRF token, which data flows look for (docs/export.md, Data flows);
// and what the page offers a person, its forms, links, clickable controls
// and url-attributes, which the screens and coverage reports read
// (pageFacts(); docs/export.md, Screens).
//
// A hand-written tokenizer, linear in the length of the body, with no
// regular expression that can backtrack: it finds each `<`, reads a tag's
// name and attributes, quoted or not, gives the text between tags and the
// end tags, passes over comments and declarations and the text of script,
// style and textarea elements, and stops after LIMITS.tags tags or
// LIMITS.chars characters. Frameworks' attributes are read by the
// conventions table, conventions.json, which a rules file extends. Pure.

import { readFileSync } from 'node:fs';

import { originalUrl } from '../lib/snapshot-folder.mjs';

export const LIMITS = Object.freeze({ chars: 5_000_000, tags: 20_000, valueChars: 4096 });

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'template', 'plaintext']);
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '\u2013', mdash: '\u2014', middot: '\u00b7', hellip: '\u2026',
  laquo: '\u00ab', raquo: '\u00bb', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', copy: '\u00a9', reg: '\u00ae', bull: '\u2022',
};

/** How many characters after its & a character reference's ; may be, at most. */
const REF_MAX = 10;
/** How much of a title's text is read: what a report keeps of one is far shorter. */
const TITLE_CHARS = 2000;

/**
 * Character references decoded: the named ones titles use most, decimal
 * and hex. Linear in the length of `text`: each & looks for its ; within
 * REF_MAX characters, never further.
 */
export function decodeEntities(text) {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const amp = text.indexOf('&', i);
    if (amp === -1) break;
    out += text.slice(i, amp);
    const near = text.slice(amp + 1, amp + 1 + REF_MAX).indexOf(';');
    const semi = near === -1 ? -1 : amp + 1 + near;
    const ref = semi !== -1 ? text.slice(amp + 1, semi) : null;
    let ch = null;
    if (ref && ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) ch = String.fromCodePoint(code);
    } else if (ref && Object.hasOwn(NAMED, ref)) ch = NAMED[ref];
    if (ch === null) {
      out += '&';
      i = amp + 1;
    } else {
      out += ch;
      i = semi + 1;
    }
  }
  return out + text.slice(i);
}

const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isNameEnd = (c) => isSpace(c) || c === 62 || c === 47 || c === 61;

/**
 * The tokens of `input`, in order: onStart(name, attrs, inner, at) for each
 * start tag, its name in lower case, its attributes as an object with no
 * prototype (names in lower case, values decoded, the first of a name kept),
 * and for an element of `raw` (script, style, title, ...) `inner` the text
 * it holds, else null, `at` where the tag began; onEnd(name) for each end
 * tag; onText(text) for the text between tags, as written (its references
 * not decoded). Comments, declarations and processing instructions are
 * passed over. Stops after LIMITS.tags start tags or LIMITS.chars
 * characters. Returns { tags, truncated }.
 */
export function tokenize(input, { raw = RAW_TEXT, onStart = null, onEnd = null, onText = null } = {}) {
  const truncated = input.length > LIMITS.chars;
  const text = truncated ? input.slice(0, LIMITS.chars) : input;
  const lower = text.toLowerCase();
  let i = 0;
  let tags = 0;
  while (i < text.length && tags < LIMITS.tags) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      if (onText && i < text.length) onText(text.slice(i));
      i = text.length;
      break;
    }
    if (onText && lt > i) onText(text.slice(i, lt));
    const next = text.charCodeAt(lt + 1);
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      i = end === -1 ? text.length : end + 3;
      continue;
    }
    if (next === 47) {
      // An end tag: its name, then anything up to its >.
      let j = lt + 2;
      while (j < text.length && !isNameEnd(text.charCodeAt(j))) j += 1;
      const name = lower.slice(lt + 2, j);
      const end = text.indexOf('>', j);
      i = end === -1 ? text.length : end + 1;
      if (onEnd && name && /^[a-z]/.test(name)) onEnd(name);
      continue;
    }
    if (next === 33 || next === 63) {
      // A declaration or a processing instruction.
      const end = text.indexOf('>', lt + 1);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (!((next >= 65 && next <= 90) || (next >= 97 && next <= 122))) {
      if (onText) onText('<');
      i = lt + 1;
      continue;
    }
    let j = lt + 1;
    while (j < text.length && !isNameEnd(text.charCodeAt(j))) j += 1;
    const name = lower.slice(lt + 1, j);
    const attrs = Object.create(null);
    // Attributes, until the tag's >.
    while (j < text.length) {
      while (j < text.length && (isSpace(text.charCodeAt(j)) || text.charCodeAt(j) === 47)) j += 1;
      if (j >= text.length || text.charCodeAt(j) === 62) break;
      const from = j;
      while (j < text.length && !isNameEnd(text.charCodeAt(j))) j += 1;
      if (j === from) j += 1;
      const attr = lower.slice(from, j);
      while (j < text.length && isSpace(text.charCodeAt(j))) j += 1;
      let value = '';
      if (text.charCodeAt(j) === 61) {
        j += 1;
        while (j < text.length && isSpace(text.charCodeAt(j))) j += 1;
        const quote = text.charCodeAt(j);
        if (quote === 34 || quote === 39) {
          const end = text.indexOf(quote === 34 ? '"' : "'", j + 1);
          const stop = end === -1 ? text.length : end;
          value = text.slice(j + 1, stop);
          j = stop + 1;
        } else {
          const from2 = j;
          while (j < text.length && !isSpace(text.charCodeAt(j)) && text.charCodeAt(j) !== 62) j += 1;
          value = text.slice(from2, j);
        }
      }
      if (attr && !Object.hasOwn(attrs, attr)) {
        Object.defineProperty(attrs, attr, { value: decodeEntities(value.length > LIMITS.valueChars ? value.slice(0, LIMITS.valueChars) : value), enumerable: true, writable: true, configurable: true });
      }
    }
    tags += 1;
    let at = Math.min(j + 1, text.length);
    let inner = null;
    if (raw.has(name)) {
      const close = lower.indexOf(`</${name}`, at);
      const end = close === -1 ? text.length : close;
      inner = text.slice(at, end);
      at = end;
    }
    if (onStart) onStart(name, attrs, inner, lt);
    i = at;
  }
  return { tags, truncated: truncated || (tags >= LIMITS.tags && i < text.length) };
}

/**
 * Each start tag of `text`, in order, as onTag(name, attrs, inner): see
 * tokenize(), whose raw-text elements these are. Returns how many tags
 * were read.
 */
export function scanTags(input, onTag) {
  return tokenize(input, { onStart: (name, attrs, inner) => onTag(name, attrs, inner) }).tags;
}

/**
 * An HTML body's facts as data flows and screens read them: { title,
 * metas: [{ name, content }], inputs: [{ name, value }] }, the title's text
 * with its whitespace collapsed, each <meta> with a name (or property, or
 * http-equiv) and content, and each hidden <input> with a name and a value.
 */
export function htmlFacts(text) {
  const facts = { title: null, metas: [], inputs: [] };
  if (typeof text !== 'string' || !text) return facts;
  scanTags(text, (name, attrs, inner) => {
    if (name === 'title' && facts.title === null && inner !== null) facts.title = decodeEntities(inner.slice(0, TITLE_CHARS)).replace(/\s+/g, ' ').trim();
    else if (name === 'meta') {
      const key = attrs.name ?? attrs.property ?? attrs['http-equiv'];
      if (key && attrs.content !== undefined) facts.metas.push({ name: key, content: attrs.content });
    } else if (name === 'input' && String(attrs.type ?? '').toLowerCase() === 'hidden' && attrs.name && attrs.value !== undefined) {
      facts.inputs.push({ name: attrs.name, value: attrs.value });
    }
  });
  return facts;
}

// --- what a page shows: its text ----------------------------------------------

/** The elements whose text read as text: raw text but a template's, whose content a shadow root's template shows. */
const TEXT_RAW = new Set([...RAW_TEXT].filter((name) => name !== 'template'));
/** Elements whose content is not shown: of the head, and a template that is no shadow root's. */
const UNSHOWN = new Set(['head', 'select', 'datalist', 'svg', 'math', 'object', 'iframe', 'frame', 'canvas']);
/** Elements a line breaks at, so that the words of two are never run together. */
const BLOCKS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul', 'label', 'button', 'option', 'img', 'input', 'textarea',
]);
/** How much text visibleText() gives at most, by default. */
export const TEXT_MAX = 100_000;

/**
 * The text a document shows, as a replay tool's search reads it: the text
 * of its body, a textarea's included, its whitespace collapsed, at most
 * `max` characters, with nothing of its head, its styles and scripts, a
 * select's options, an element `hidden`, a template that is no shadow
 * root's or a comment. A DOM snapshot's declarative shadow roots
 * (`<template shadowrootmode>`) are shown, so their text is read. Read by
 * the tokenizer, so as far as its tags and characters go (LIMITS).
 */
export function visibleText(input, { max = TEXT_MAX } = {}) {
  if (typeof input !== 'string' || !input) return '';
  const pieces = [];
  let length = 0;
  // The outermost element not shown, and how deep its name is nested in it.
  let hidden = null;
  const add = (text) => {
    if (length > max) return;
    pieces.push(text);
    length += text.length;
  };
  tokenize(input, {
    raw: TEXT_RAW,
    onStart(name, attrs, inner) {
      if (hidden) {
        if (name === hidden.name) hidden.depth += 1;
        return;
      }
      const unshown =
        UNSHOWN.has(name) ||
        (name === 'template' && attrs.shadowrootmode === undefined && attrs.shadowroot === undefined) ||
        (attrs.hidden !== undefined && name !== 'input') ||
        String(attrs['aria-hidden'] ?? '').toLowerCase() === 'true';
      if (unshown && !VOID.has(name)) {
        hidden = { name, depth: 1 };
        return;
      }
      if (BLOCKS.has(name)) add(' ');
      if (name === 'textarea' && inner !== null) add(` ${decodeEntities(inner)} `);
      else if (name === 'img' && attrs.alt) add(` ${attrs.alt} `);
    },
    onEnd(name) {
      if (hidden) {
        if (name === hidden.name && --hidden.depth === 0) hidden = null;
        return;
      }
      if (BLOCKS.has(name)) add(' ');
    },
    onText(text) {
      if (!hidden) add(decodeEntities(text));
    },
  });
  const text = pieces.join('').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max).replace(/[\ud800-\udbff]$/, '') : text;
}

// --- what a DOM snapshot names ------------------------------------------------

/** Attributes that name no resource a page loaded: links, actions, a frame not taken in, and a srcset's candidates the browser did not choose. */
const NOT_LOADED = new Set(['data-nc-href', 'data-nc-action', 'data-nc-formaction', 'data-nc-frame-url', 'data-nc-url', 'data-nc-from', 'data-nc-srcset', 'data-nc-sizes']);

/** The rest of a path of the resource layout: up to where its attribute, CSS string, url() or srcset candidate ends. */
const LAYOUT_PATH = /[^"'()<>\s\\,]*/y;

/**
 * Each path of the resource layout in `text`, as the URL it stands for,
 * without its fragment. The search goes on from where each path ends, as
 * the snapshot folder's does (snapshot-folder.mjs eachLayoutPath()), so a
 * run of ../w/ with nothing to end it, which a page's CSS can hold, is
 * read once: linear in the text.
 */
function layoutUrls(text, add) {
  let at = text.indexOf('../w/');
  while (at !== -1) {
    LAYOUT_PATH.lastIndex = at + 5;
    LAYOUT_PATH.exec(text);
    const end = LAYOUT_PATH.lastIndex;
    const url = originalUrl(text.slice(at, end).replace(/&amp;/g, '&'));
    if (url) add(url[0]);
    at = text.indexOf('../w/', end);
  }
}

/**
 * The resources a DOM snapshot's document, or one of its stylesheets,
 * names in the resource layout (`../w/<scheme>/<host><path>`, docs/events.md):
 * a Map of each URL, without its fragment, to { lazy }, true when only an
 * image that loads lazily names it. A link's, a form's, a frame's and a
 * srcset's URLs are not resources it loaded, and are left out. Read by the
 * tokenizer, as far as it reads (LIMITS); a stylesheet's text (`css`) is
 * read whole.
 */
export function snapshotRefs(input, { css = false } = {}) {
  const refs = new Map();
  if (typeof input !== 'string' || !input.includes('../w/')) return refs;
  const add = (lazy) => (url) => {
    const was = refs.get(url);
    if (!was) refs.set(url, { lazy });
    else if (!lazy) was.lazy = false;
  };
  if (css) {
    layoutUrls(input, add(false));
    return refs;
  }
  tokenize(input, {
    onStart(name, attrs, inner) {
      const lazy = add((name === 'img' || name === 'iframe') && String(attrs.loading ?? '').toLowerCase() === 'lazy');
      for (const [attr, value] of Object.entries(attrs)) if (!NOT_LOADED.has(attr) && value.includes('../w/')) layoutUrls(value, lazy);
      if (name === 'style' && inner) layoutUrls(inner, add(false));
    },
  });
  return refs;
}

// --- what a page offers: forms, links and controls -------------------------

/** The conventions table (conventions.json): the attributes by which frameworks make an element a link, a request or a control. */
export const CONVENTIONS = Object.freeze(JSON.parse(readFileSync(new URL('./conventions.json', import.meta.url), 'utf8')).attributes.map((entry) => Object.freeze({ ...entry })));

/** How many of each a page's facts keep, and how long a name or a link's text is. */
export const PAGE_LIMITS = Object.freeze({ forms: 200, fields: 200, options: 20, links: 2000, controls: 1000, attrs: 200, text: 160, stack: 512 });

/** Elements that have no end tag. */
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
/** Elements whose content is text, for a page's facts: a <template>'s is read, as an inert part of the page. */
const PAGE_RAW = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noscript', 'plaintext', 'iframe', 'noembed', 'noframes']);
/** Elements a start tag of the same name closes, as HTML closes them. */
const SIBLING_CLOSES = new Set(['p', 'li', 'option', 'tr', 'td', 'th', 'dt', 'dd']);
/**
 * What an element with an onclick attribute may not hold and still be a
 * clickable element of its own, as the agent's outlines decide
 * (extension/page/outline.js): an onclick on a <body> or an app's root is
 * no button.
 */
const STRUCTURE = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'main', 'nav', 'header', 'footer', 'aside', 'section', 'form', 'fieldset', 'table', 'ul', 'ol', 'dl', 'dialog', 'iframe', 'frame']);
/** Fields that carry a CSRF token or a page's view state, which a form's facts name and never value. */
const TOKEN_FIELD = /csrf|xsrf|authenticity_token|requestverificationtoken|^_?token$|^__viewstate|^__eventvalidation|^__eventtarget|^__eventargument/i;
/** Elements whose attributes are never url-attributes: links, and what loads a resource or describes the document. */
const NOT_URL_ELEMENTS = new Set(['a', 'area', 'link', 'base', 'meta', 'script', 'style', 'img', 'source', 'picture', 'video', 'audio', 'track', 'iframe', 'frame', 'embed', 'object', 'html', 'head', 'svg', 'use', 'image']);
/** Attributes that hold a resource's URL, a form's target, or text: never url-attributes. */
const NOT_URL_ATTRS = new Set(['href', 'src', 'srcset', 'action', 'formaction', 'poster', 'cite', 'background', 'data', 'manifest', 'longdesc', 'ping', 'itemtype', 'itemid', 'itemprop', 'content', 'codebase', 'archive', 'profile', 'value', 'placeholder', 'title', 'alt', 'label', 'style', 'class', 'id', 'name', 'for', 'type', 'lang', 'dir', 'xmlns']);
const INPUT_SUBMITS = new Set(['submit', 'image']);

const collapse = (text) => text.replace(/\s+/g, ' ').trim();
const clipText = (text, max = PAGE_LIMITS.text) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const has = (attrs, name) => Object.hasOwn(attrs, name);
const lowerWord = (value) => String(value ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';

/** `href` made absolute against `base`, or null when it is not a URL. */
function resolve(href, base) {
  try {
    return new URL(String(href), base ?? undefined).href;
  } catch {
    return null;
  }
}

/** The conventions of `table` by attribute name, for conventionsOf(). */
function conventionIndex(table) {
  const byName = new Map();
  for (const entry of table) if (!byName.has(entry.name)) byName.set(entry.name, entry);
  return byName;
}
const DEFAULT_INDEX = conventionIndex(CONVENTIONS);

/** The entry of the conventions an attribute matches: by its name, or its name before a dot and its modifiers. */
function conventionFor(index, attr) {
  const exact = index.get(attr);
  if (exact) return exact;
  const dot = attr.indexOf('.', 1);
  return dot === -1 ? null : (index.get(attr.slice(0, dot)) ?? null);
}

/** Whether a click convention's `value` holds for what an attribute says: it names the event, or no event. */
function clickValue(entry, value) {
  if (!entry.value) return true;
  const text = String(value ?? '');
  return !text.includes('->') || text.split(/\s+/).some((action) => action.startsWith(`${entry.value}->`));
}

/**
 * What a page offers, read from its HTML: the title, its first <h1>, its
 * <base>; its forms (their name, method, enctype, action, the method a
 * `_method` field asks for, their fields with their types, whether they are
 * required, a select's options (at most 20), a file field's accept, their
 * submitters' formaction, formmethod and formenctype, the names of the
 * fields that hold a CSRF token or view state, and whether the form is
 * inert, in a <template>); its links (each one's URL, made absolute
 * against the document's base, its text, at most 160 characters, rel,
 * download, and the method and attribute a convention gives it); its
 * clickable controls, which are no links (a link to `#`, `#!` or
 * `javascript:`, an element with an onclick attribute that holds no
 * structure, an element whose role is button, a button that submits no
 * form, and what the conventions table names clickable), each with its
 * role, its name and what made it one; and its url-attributes, an
 * attribute of an element that is no link whose value is a path of the
 * document's origin or an http(s) URL.
 *
 * `url` is the document's URL. A DOM snapshot (a document with `<meta
 * name="nc-snapshot">`, docs/events.md) is read through the data-nc-href,
 * data-nc-action and data-nc-formaction its serializer moved links,
 * actions and formactions to, and is of the URL its meta names when `url`
 * is not given, so that the facts of a snapshot are those of the page's
 * HTML. `conventions` is the conventions table, with what a rules file adds
 * (rules.mjs). Linear in the length of the body: one pass of tokenize(), a
 * stack of at most PAGE_LIMITS.stack open elements. Pure.
 */
export function pageFacts(input, { url = null, conventions = null } = {}) {
  const index = conventions ? conventionIndex(conventions) : DEFAULT_INDEX;
  const facts = { url, snapshot: false, title: null, h1: null, base: null, forms: [], links: [], controls: [], attrs: [], truncated: false };
  if (typeof input !== 'string' || !input) return facts;
  let base = url;
  const stack = [];
  // Scopes of forms: a <template> holds forms of its own, inert.
  const scopes = [{ form: null }];
  let inert = 0;
  const owned = [];
  const formsById = new Map();
  const collectors = [];

  const scope = () => scopes[scopes.length - 1];
  const docUrl = () => facts.url ?? base;
  const addLink = (link) => {
    if (facts.links.length < PAGE_LIMITS.links) facts.links.push(link);
  };
  const addControl = (control) => {
    if (facts.controls.length < PAGE_LIMITS.controls) facts.controls.push(control);
  };

  /** What the conventions say of an element's attributes. */
  function conventionsOf(attrs) {
    const out = { click: null, opens: null, link: null, method: null, remote: false, requests: [], used: new Set() };
    for (const attr of Object.keys(attrs)) {
      const entry = conventionFor(index, attr);
      if (!entry) continue;
      const value = attrs[attr];
      if (entry.means === 'click') {
        if (clickValue(entry, value) && !out.click) out.click = attr;
      } else if (entry.means === 'opens') {
        if (String(value).trim() && !out.opens) out.opens = String(value).trim();
      } else if (entry.means === 'link') {
        if (String(value).trim() && !out.link) out.link = { attr, value };
      } else if (entry.means === 'method') {
        if (/^[a-z]+$/i.test(String(value).trim()) && !out.method) out.method = { attr, value: String(value).trim().toUpperCase() };
      } else if (entry.means === 'remote') {
        if (String(value).trim().toLowerCase() !== 'false') out.remote = true;
      } else if (entry.means === 'request' && String(value).trim()) {
        out.requests.push({ attr, method: String(entry.method ?? 'GET').toUpperCase(), value });
      }
      out.used.add(attr);
    }
    return out;
  }

  /** A form the element belongs to: its form= owner, found once the page is read, or the form it is in. */
  function ownerOf(attrs, add) {
    if (has(attrs, 'form')) {
      owned.push([String(attrs.form), add]);
      return true;
    }
    const form = scope().form;
    if (form) {
      add(form);
      return true;
    }
    return false;
  }

  /** The name an element is given: its aria-label, else what it holds, else its value or title. */
  const nameOf = (attrs, text = '', value = null) => clipText(collapse(String(attrs['aria-label'] ?? '')) || collapse(text) || collapse(String(value ?? '')) || collapse(String(attrs.title ?? '')));

  function addField(form, field) {
    if (form.fields.length < PAGE_LIMITS.fields) form.fields.push(field);
  }

  function fieldOf(attrs, type) {
    const field = { name: String(attrs.name), type };
    if (has(attrs, 'required')) field.required = true;
    if (has(attrs, 'multiple')) field.multiple = true;
    if (type === 'file' && has(attrs, 'accept')) field.accept = clipText(collapse(String(attrs.accept)), 200);
    return field;
  }

  /** Finish an element taken off the stack: what it held makes its name. */
  function finish(entry) {
    if (entry.collect) {
      const at = collectors.indexOf(entry.collect);
      if (at !== -1) collectors.splice(at, 1);
    }
    if (entry.template) {
      scopes.pop();
      inert -= 1;
    }
    if (entry.form && scope().form === entry.form) scope().form = null;
    const text = entry.collect?.text ?? '';
    if (entry.link) {
      entry.link.text = clipText(collapse(String(entry.attrs['aria-label'] ?? '')) || collapse(text) || collapse(String(entry.attrs.title ?? '')));
      addLink(entry.link);
    }
    if (entry.h1 && facts.h1 === null) facts.h1 = clipText(collapse(text)) || null;
    if (entry.option) {
      const value = has(entry.attrs, 'value') ? String(entry.attrs.value) : collapse(text);
      if (entry.option.options.length < PAGE_LIMITS.options) entry.option.options.push(clipText(value, 80));
      else entry.option.more = true;
    }
    if (entry.submitter) entry.submitter.text = nameOf(entry.attrs, text) || 'Submit';
    if (entry.control && !(entry.control.via === 'onclick' && entry.structure)) {
      entry.control.name = nameOf(entry.attrs, text);
      addControl(entry.control);
    }
    for (const request of entry.requests ?? []) {
      request.text = nameOf(entry.attrs, text);
      addLink(request);
    }
  }

  /** Take elements off the stack down to the `k`th, finishing each. */
  function popTo(k) {
    while (stack.length > k) finish(stack.pop());
  }

  function onText(raw) {
    if (!collectors.length) return;
    const piece = decodeEntities(raw.length > 2000 ? raw.slice(0, 2000) : raw);
    for (const c of collectors) if (c.text.length < PAGE_LIMITS.text * 2) c.text += piece;
  }

  function onStart(name, attrs, inner) {
    if (name === 'title') {
      if (facts.title === null && inner !== null) facts.title = clipText(collapse(decodeEntities(inner.slice(0, TITLE_CHARS))), 300);
      return;
    }
    if (name === 'base') {
      if (facts.base === null && has(attrs, 'href')) {
        facts.base = resolve(String(attrs.href).trim(), url);
        if (facts.base) base = facts.base;
      }
      return;
    }
    if (name === 'meta') {
      if (lowerWord(attrs.name) === 'nc-snapshot') {
        facts.snapshot = true;
        const at = /(?:^|;)\s*url=([^;]*)/i.exec(String(attrs.content ?? ''));
        if (at && facts.url === null) {
          facts.url = resolve(at[1].trim(), undefined);
          if (facts.base === null) base = facts.url;
        }
      }
      return;
    }
    // An element that opens a sibling of its own name closes the one before.
    if (SIBLING_CLOSES.has(name) && stack.length && stack[stack.length - 1].name === name) popTo(stack.length - 1);
    if (name === 'a' || name === 'button' || name === 'option' || name === 'select') {
      for (let k = stack.length - 1; k >= 0 && k >= stack.length - 64; k--) {
        if (stack[k].name === name) {
          popTo(k);
          break;
        }
        if (stack[k].template) break;
      }
    }
    const role = lowerWord(attrs.role);
    const conv = conventionsOf(attrs);
    const structural = STRUCTURE.has(name) || has(attrs, 'role') || has(attrs, 'onclick') || has(attrs, 'tabindex') || has(attrs, 'contenteditable');
    if (structural) for (const open of stack) if (open.control?.via === 'onclick') open.structure = true;
    if (name === 'img' && collectors.length && has(attrs, 'alt')) onText(` ${attrs.alt} `);
    const entry = { name, attrs, collect: null };
    const isInert = inert > 0;
    const collect = () => {
      entry.collect = { text: '' };
      collectors.push(entry.collect);
    };

    if (name === 'template') {
      entry.template = true;
      scopes.push({ form: null });
      inert += 1;
    } else if (name === 'form') {
      if (scope().form) return;
      const form = {
        name: clipText(collapse(String(attrs['aria-label'] || attrs.name || attrs.title || ''))) || null,
        id: has(attrs, 'id') ? clipText(String(attrs.id), 80) : null,
        method: lowerWord(attrs.method) || 'get',
        enctype: lowerWord(attrs.enctype) || null,
        action: null,
        override: null,
        inert: isInert,
        fields: [],
        submitters: [],
        tokens: [],
      };
      form.method = ['get', 'post', 'dialog'].includes(form.method) ? form.method.toUpperCase() : 'GET';
      const written = facts.snapshot ? attrs['data-nc-action'] : attrs.action;
      form.action = written === undefined || String(written).trim() === '' ? docUrl() : resolve(String(written).trim(), base);
      if (facts.forms.length < PAGE_LIMITS.forms) facts.forms.push(form);
      if (form.id !== null && !formsById.has(form.id)) formsById.set(form.id, form);
      scope().form = form;
      entry.form = form;
    } else if (name === 'input') {
      const type = lowerWord(attrs.type) || 'text';
      if (INPUT_SUBMITS.has(type)) {
        const submitter = submitterOf(attrs, nameOf(attrs, type === 'image' ? String(attrs.alt ?? '') : '', attrs.value) || 'Submit');
        if (!ownerOf(attrs, (form) => form.submitters.length < PAGE_LIMITS.fields && form.submitters.push(submitter))) addControl({ role: 'button', name: submitter.text, via: 'button', ...(isInert ? { inert: true } : {}) });
      } else if (type === 'button') {
        addControl({ role: 'button', name: nameOf(attrs, '', attrs.value), via: conv.click ?? 'button', ...(conv.opens ? { opens: conv.opens } : {}), ...(isInert ? { inert: true } : {}) });
      } else if (type !== 'reset' && attrs.name) {
        const fieldName = String(attrs.name);
        ownerOf(attrs, (form) => {
          if (type === 'hidden' && fieldName === '_method' && /^[a-z]+$/i.test(String(attrs.value ?? '').trim())) form.override = String(attrs.value).trim().toUpperCase();
          else if (TOKEN_FIELD.test(fieldName)) {
            if (!form.tokens.includes(fieldName) && form.tokens.length < 20) form.tokens.push(clipText(fieldName, 80));
          } else addField(form, fieldOf(attrs, type));
        });
      }
      requestsOf(attrs, conv, isInert, nameOf(attrs, '', attrs.value));
    } else if (name === 'textarea') {
      if (attrs.name) ownerOf(attrs, (form) => addField(form, fieldOf(attrs, 'textarea')));
    } else if (name === 'select') {
      entry.option = null;
      entry.select = attrs.name ? fieldOf(attrs, 'select') : null;
      if (entry.select) {
        entry.select.options = [];
        const field = entry.select;
        ownerOf(attrs, (form) => addField(form, field));
      }
    } else if (name === 'option') {
      // An option is in its select, or an optgroup of it: a few levels up at most.
      let select = null;
      for (let k = stack.length - 1; k >= 0 && k >= stack.length - 4; k--) {
        if (stack[k].name === 'select') {
          select = stack[k];
          break;
        }
      }
      if (select?.select) {
        entry.option = select.select;
        if (!has(attrs, 'value')) collect();
      }
    } else if (name === 'button') {
      const type = lowerWord(attrs.type) || 'submit';
      collect();
      if (type === 'submit') {
        const submitter = submitterOf(attrs, '');
        if (ownerOf(attrs, (form) => form.submitters.length < PAGE_LIMITS.fields && form.submitters.push(submitter))) entry.submitter = submitter;
        else entry.control = { role: 'button', name: '', via: 'button', ...(conv.opens ? { opens: conv.opens } : {}), ...(isInert ? { inert: true } : {}) };
      } else if (type !== 'reset') {
        entry.control = { role: 'button', name: '', via: 'button', ...(conv.opens ? { opens: conv.opens } : {}), ...(isInert ? { inert: true } : {}) };
      }
      entry.requests = requestsOf(attrs, conv, isInert, null, true);
    } else if (name === 'a' || name === 'area') {
      linkOf(entry, attrs, conv, isInert, role);
      if (name === 'a') collect();
      else if (entry.link || entry.control) {
        // An <area> has no content: it is named by its alt.
        if (entry.link) {
          entry.link.text = nameOf(attrs, '', attrs.alt);
          addLink(entry.link);
          entry.link = null;
        }
        if (entry.control) {
          entry.control.name = nameOf(attrs, '', attrs.alt);
          addControl(entry.control);
          entry.control = null;
        }
      }
      entry.requests = requestsOf(attrs, conv, isInert, null, name === 'a');
      if (name === 'area' && entry.requests.length) {
        for (const r of entry.requests) addLink({ ...r, text: nameOf(attrs, '', attrs.alt) });
        entry.requests = [];
      }
    } else {
      if (name === 'h1' && facts.h1 === null) {
        entry.h1 = true;
        collect();
      }
      const via = role === 'button' ? 'role' : conv.click ?? (conv.opens ? Object.keys(attrs).find((a) => conv.used.has(a) && conventionFor(index, a)?.means === 'opens') : null) ?? (has(attrs, 'onclick') ? 'onclick' : null);
      if (via) {
        const control = { role: 'button', name: '', via, ...(conv.opens ? { opens: conv.opens } : {}), ...(isInert ? { inert: true } : {}) };
        if (VOID.has(name)) addControl({ ...control, name: nameOf(attrs, '', attrs.alt) });
        else {
          entry.control = control;
          if (!entry.collect) collect();
        }
      }
      // A link a convention makes of an element that is no <a> (data-go="/x").
      if (conv.link) {
        const target = resolve(String(conv.link.value).trim(), base);
        if (target && /^https?:/i.test(target)) {
          const link = { url: target, text: '', via: conv.link.attr, ...(isInert ? { inert: true } : {}) };
          if (VOID.has(name)) addLink({ ...link, text: nameOf(attrs, '', attrs.alt) });
          else {
            (entry.requests ??= []).push(link);
            if (!entry.collect) collect();
          }
        }
      }
      const requests = [...(entry.requests ?? []), ...requestsOf(attrs, conv, isInert, null, !VOID.has(name))];
      if (VOID.has(name)) for (const r of requests) addLink({ ...r, text: nameOf(attrs, '', attrs.alt) });
      else {
        entry.requests = requests;
        if (requests.length && !entry.collect) collect();
      }
    }
    urlAttributes(name, attrs, conv);
    if (VOID.has(name) || PAGE_RAW.has(name)) {
      if (entry.collect) finish(entry);
      return;
    }
    if (stack.length >= PAGE_LIMITS.stack) {
      if (entry.collect || entry.link || entry.control) finish(entry);
      if (entry.template) {
        scopes.pop();
        inert -= 1;
      }
      return;
    }
    stack.push(entry);
  }

  /** A submitter of a form: its name and text, and the formaction, formmethod and formenctype it sends the form with. */
  function submitterOf(attrs, text) {
    const submitter = { name: attrs.name ? clipText(String(attrs.name), 80) : null, text };
    const written = facts.snapshot ? attrs['data-nc-formaction'] : attrs.formaction;
    if (written !== undefined && String(written).trim() !== '') submitter.action = resolve(String(written).trim(), base);
    const method = lowerWord(attrs.formmethod);
    if (method === 'get' || method === 'post' || method === 'dialog') submitter.method = method.toUpperCase();
    const enctype = lowerWord(attrs.formenctype);
    if (enctype) submitter.enctype = enctype;
    return submitter;
  }

  /** The requests a convention says an element sends (hx-post="/x"), as links of their method; added at once when `defer` is false. */
  function requestsOf(attrs, conv, isInert, text, defer = false) {
    const out = [];
    for (const request of conv.requests) {
      const target = resolve(String(request.value).trim(), base);
      if (!target || !/^https?:/i.test(target)) continue;
      const link = { url: target, text: text ?? '', method: request.method, via: request.attr, ...(isInert ? { inert: true } : {}) };
      if (defer) out.push(link);
      else addLink(link);
    }
    return out;
  }

  /** What an <a> or <area> is: a link, a clickable anchor, a control a convention makes it, or nothing. */
  function linkOf(entry, attrs, conv, isInert, role) {
    const written = facts.snapshot ? attrs['data-nc-href'] : attrs.href;
    const href = written === undefined ? (conv.link ? String(conv.link.value) : undefined) : String(written);
    const flags = isInert ? { inert: true } : {};
    const control = (via, extra = {}, as = role === 'button' ? 'button' : 'link') => {
      entry.control = { role: as, name: '', via, ...extra, ...(conv.opens ? { opens: conv.opens } : {}), ...flags };
    };
    if (href === undefined) {
      // An <a> with no href is no link: a script answers it as it would a <span>.
      const via = role === 'button' ? 'role' : (conv.click ?? (has(attrs, 'onclick') ? 'onclick' : null));
      if (via) control(via, {}, 'button');
      return;
    }
    let trimmed = href.trim();
    // A link to the document itself, but for its fragment, is read as its
    // fragment: `#top` is an anchor in the page unless a <base> makes it
    // another document's, as a browser follows it. A snapshot holds every
    // link made absolute against the <base> it leaves out (docs/events.md),
    // so one with an empty fragment there is read as `#` too.
    if (!/^javascript:/i.test(trimmed)) {
      const target = resolve(trimmed, base);
      const hash = target === null ? -1 : target.indexOf('#');
      if (hash !== -1) {
        const fragment = target.slice(hash);
        if ((facts.snapshot && (fragment === '#' || fragment === '#!')) || (docUrl() && target.slice(0, hash) === String(docUrl()).split('#')[0])) trimmed = fragment;
        else if (trimmed.startsWith('#') && trimmed !== '#' && trimmed !== '#!' && docUrl()) trimmed = target;
      }
    }
    // A link that goes nowhere but runs a script: `#`, `#!` or javascript:.
    if (trimmed === '#' || trimmed === '#!' || /^javascript:/i.test(trimmed)) {
      control('anchor', { href: /^javascript:/i.test(trimmed) ? 'javascript:' : trimmed });
      return;
    }
    if (trimmed.startsWith('#') && !/^#!?\//.test(trimmed)) {
      // An anchor in the page: no link, unless something makes it a control.
      const via = role === 'button' ? 'role' : (conv.click ?? (has(attrs, 'onclick') ? 'onclick' : null));
      if (via) control(via, { opens: conv.opens ?? trimmed });
      return;
    }
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
    if (scheme && scheme !== 'http' && scheme !== 'https') {
      // Of a mailto: or a tel: link only its scheme: the address is a person's.
      entry.link = { url: `${scheme}:`, text: '', scheme, ...flags };
      return;
    }
    const target = resolve(trimmed, base);
    if (!target) return;
    const link = { url: target, text: '' };
    if (has(attrs, 'rel') && collapse(String(attrs.rel))) link.rel = clipText(collapse(String(attrs.rel)).toLowerCase(), 80);
    if (has(attrs, 'download')) link.download = true;
    if (conv.method && conv.method.value !== 'GET') Object.assign(link, { method: conv.method.value, via: conv.method.attr });
    else if (written === undefined && conv.link) link.via = conv.link.attr;
    if (conv.remote) link.remote = true;
    Object.assign(link, flags);
    entry.link = link;
  }

  /** The url-attributes of an element that is no link: an attribute that holds a path of the document's origin, or an http(s) URL. */
  function urlAttributes(name, attrs, conv) {
    if (NOT_URL_ELEMENTS.has(name) || facts.attrs.length >= PAGE_LIMITS.attrs) return;
    for (const attr of Object.keys(attrs)) {
      if (NOT_URL_ATTRS.has(attr) || attr.startsWith('aria-') || attr.startsWith('on') || attr.startsWith('xmlns') || attr.startsWith('data-nc-') || conv.used.has(attr)) continue;
      const value = String(attrs[attr]).trim();
      if (!(/^\/(?!\/)/.test(value) || /^https?:\/\//i.test(value)) || value.length > 2048) continue;
      const target = resolve(value, base);
      if (!target) continue;
      if (/^\//.test(value) && docUrl() && new URL(target).origin !== new URL(docUrl()).origin) continue;
      facts.attrs.push({ element: name, attr: clipText(attr, 80), url: target });
      if (facts.attrs.length >= PAGE_LIMITS.attrs) return;
    }
  }

  function onEnd(name) {
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].name === name) {
        popTo(k);
        return;
      }
      // An end tag inside a <template> closes nothing outside it.
      if (stack[k].template && name !== 'template') return;
    }
  }

  const read = tokenize(input, { raw: PAGE_RAW, onStart, onEnd, onText });
  popTo(0);
  // Fields and submitters whose form= names a form of the page.
  for (const [id, add] of owned) {
    const form = formsById.get(id);
    if (form) add(form);
  }
  facts.truncated = read.truncated;
  return facts;
}
