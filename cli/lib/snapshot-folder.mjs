// A snapshot event as a folder that opens from disk: what `netcapture
// snapshot --out` writes and the web UI's Download folder zips. Pure, and no
// dependencies, so the CLI and the web UI build the same folder
// (snapshot-folder.d.mts); the caller fetches each blob, checked against
// its digest, and writes or zips the files.
//
//   index.html           a refresh to s/<hex>.html#nc-scroll
//   s/<hex>.html         the frame documents
//   r/<hex>.<ext>        every resource, hoisted sheet and canvas image, by
//                        digest, its extension from its MIME type
//   urls.json            each file, the URL it was recorded at (`url`), every
//                        URL it stands for (`urls`, as one body can be several
//                        URLs'), and the capture it came from when another one
//   missing.txt          the URLs the snapshot names that no capture stored
//
// A snapshot's documents name their resources in the reversible layout the
// extension writes (page/snapshot.js): ../w/<scheme>/<host[:port]><path>,
// its query after %3F, and their parts as ../b/<hex>.<ext>. Each is
// rewritten to ../r/<hex>.<ext> by finding the literal ../w/ and reading
// up to where its attribute or CSS string ends, and looking what it names
// up in the snapshot's resource map: no HTML is parsed, and no file name
// depends on a host, a port, a query or a letter case. A stylesheet's own
// url() and @import are resolved against the URL it was served from, past
// its redirects (`final` in the map), as a browser resolves them, and
// rewritten the same way (css-urls.mjs). Every document gets a
// Content-Security-Policy of its own (SNAPSHOT_CSP), first, where the
// parser puts it in the head whatever the page did with its own, and any
// <meta http-equiv> it holds has that attribute renamed, as a refresh, which
// no CSP governs: nothing in the folder loads from the network or runs, even
// if the serializer missed something.
//
// With `urls: 'original'` the folder is a reading copy for an agent
// instead: the links, actions and srcsets the extension moved to data-nc-*
// attributes are put back, and the resource layout is the absolute URLs it
// stands for, so that the HTML names the real site.
//
// archiveDocuments() gives a snapshot's documents as a WACZ holds them
// (cli/wacz.mjs): the resource layout made the absolute URLs it stands
// for, which a replay tool answers from the archive's own records, each
// part put back where it is named as a data: URL, and each frame named by
// what the caller calls its document; the links stay in data-nc-*, as
// recorded, and no URL of the site is made up for what is not the site's.

import { rewriteCssUrls } from './css-urls.mjs';

/** What every document of a snapshot folder allows: files of the folder, inline styles and data: images and fonts, nothing else. */
export const SNAPSHOT_CSP =
  "default-src 'none'; img-src 'self' file: data:; style-src 'self' file: 'unsafe-inline'; font-src 'self' file: data:; media-src 'self' file:; frame-src 'self' file:";

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hex = (digest) => digest.slice(7);
const encoder = new TextEncoder();

/** The extension a file of `mimeType` is named with. */
export function extensionOf(mimeType) {
  const type = String(mimeType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const known = {
    'text/css': 'css',
    'text/html': 'html',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg',
    'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico',
    'image/bmp': 'bmp',
    'font/woff2': 'woff2',
    'font/woff': 'woff',
    'font/ttf': 'ttf',
    'font/otf': 'otf',
    'application/font-woff': 'woff',
    'application/font-woff2': 'woff2',
    'application/x-font-ttf': 'ttf',
    'application/vnd.ms-fontobject': 'eot',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/wav': 'wav',
  };
  return known[type] ?? 'bin';
}

/**
 * Where a resource at `url` is in a snapshot's documents: ../w/<scheme>/
 * <host[:port]><path>, its query after %3F (a `?` in it as %3F too), as
 * page/snapshot.js writes it. Null for a URL that is not http(s).
 */
export function resourcePath(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const query = parsed.search ? `%3F${parsed.search.slice(1).replace(/\?/g, '%3F')}` : '';
  return `../w/${parsed.protocol.slice(0, -1)}/${parsed.host}${parsed.pathname || '/'}${query}`;
}

/**
 * A path of the resource layout after its `w/` (`https/blog.example.com/a.css%3Fv=1`)
 * as a browser asks for it: its segments resolved and its characters
 * percent-encoded as a URL's path is, so that the path page/snapshot.js
 * wrote and the one a browser requests from it are the same string. The
 * snapshot viewer finds a resource of a snapshot's map by it (lib/view.ts):
 * from resourcePath() of each URL the map names, and from what a request
 * asks for, its query, should it have a real one, after %3F as the layout
 * writes one. Null for a path that leads out of `w/`.
 *
 * Repeated slashes are one and a last one is none, in both: Next.js
 * redirects a request for such a path before the route sees it, so that a
 * query holding a URL, as an image proxy's does, is found where a browser is
 * sent. Two URLs that differ only in that are one key, the first one's.
 */
export function layoutKey(path, query = '') {
  const tail = query ? `%3F${String(query).replace(/^\?/, '').replace(/\?/g, '%3F')}` : '';
  let pathname;
  try {
    pathname = new URL(`${path}${tail}`, 'http://layout.invalid/w/').pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith('/w/') || pathname.length <= 3) return null;
  return pathname.slice(3).replace(/\/{2,}/g, '/').replace(/\/$/, '') || null;
}

/**
 * The text of a stylesheet of a snapshot's resource map as the snapshot
 * viewer serves it (lib/view.ts): served from `base`, the URL its body came
 * from, past its redirects, with every url() and @import it names made
 * absolute against it, as a browser resolves them, and written as `prefix`
 * and the path of the resource layout they stand for, their fragment kept,
 * so that the viewer resolves each through the snapshot's map as it does
 * what the snapshot's documents name. A URL that is not http(s) is left as
 * written, as are a data: URL and a fragment alone (css-urls.mjs).
 */
export function layoutSheet(text, base, prefix) {
  return rewriteCssUrls(text, base, (abs) => {
    const path = resourcePath(abs);
    if (!path) return null;
    const hash = abs.indexOf('#');
    return `${prefix}${path.slice('../w/'.length)}${hash === -1 ? '' : abs.slice(hash)}`;
  });
}

/** The URL a path of the resource layout stands for, its fragment apart: [url, fragment], or null for one that is not of the layout. */
export function originalUrl(path) {
  const m = /^\.\.\/w\/(https?)\/([^/]+)(\/[^#]*)?(#.*)?$/.exec(path);
  if (!m) return null;
  const [, scheme, host, rest = '/', fragment = ''] = m;
  const at = rest.indexOf('%3F');
  const url = at === -1 ? `${scheme}://${host}${rest}` : `${scheme}://${host}${rest.slice(0, at)}?${rest.slice(at + 3).replace(/%3F/g, '?')}`;
  try {
    return [new URL(url).href, fragment];
  } catch {
    return null;
  }
}

/** What attributesFrom() has read at a position of the text, for one kind of tag: an attribute there, a value there, an unquoted value through it. */
const READ_ATTRIBUTE = 1;
const READ_VALUE = 2;
const READ_BARE = 4;

/** Whether `c` ends a tag's name, an attribute's name or an unquoted value in the HTML tokenizer: white space. */
const isHtmlSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r';

/**
 * Each attribute of the tag whose name ends at `from`, read as the HTML
 * tokenizer reads them, given to `visit(name, start, value)`, `name` in lower
 * case, `start` where it begins and `value` as written, '' for none, and null
 * for one another reading has read: a quote opens a value only after `=`, an
 * unquoted value ends at white space or `>`. `seen` is shared by the readings of a
 * text: a reading stops where an earlier one has been, in the same state,
 * as all that follows is what that one found. That is what keeps reading
 * from every tag linear, as a tag can hold the rest of the document in a
 * value, and the next tag start in it be read as well.
 */
function attributesFrom(text, from, seen, visit) {
  let i = from;
  for (;;) {
    while (i < text.length && (isHtmlSpace(text[i]) || text[i] === '/')) i += 1;
    if (i >= text.length || text[i] === '>' || seen[i] & READ_ATTRIBUTE) return;
    seen[i] |= READ_ATTRIBUTE;
    // A name: up to white space, `/`, `>` or `=`, a leading `=` its own.
    const start = i;
    i += 1;
    while (i < text.length && !isHtmlSpace(text[i]) && text[i] !== '/' && text[i] !== '>' && text[i] !== '=') i += 1;
    const name = text.slice(start, i).toLowerCase();
    while (i < text.length && isHtmlSpace(text[i])) i += 1;
    if (text[i] !== '=') {
      visit(name, start, '');
      continue;
    }
    i += 1;
    while (i < text.length && isHtmlSpace(text[i])) i += 1;
    if (seen[i] & READ_VALUE) return visit(name, start, null);
    seen[i] |= READ_VALUE;
    const quote = text[i];
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, i + 1);
      visit(name, start, close === -1 ? text.slice(i + 1) : text.slice(i + 1, close));
      if (close === -1) return;
      i = close + 1;
    } else {
      const begin = i;
      while (i < text.length && !isHtmlSpace(text[i]) && text[i] !== '>') {
        if (seen[i] & READ_BARE) return visit(name, start, null);
        seen[i] |= READ_BARE;
        i += 1;
      }
      visit(name, start, text.slice(begin, i));
    }
  }
}

/**
 * `text` with each attribute `live(name, value)` picks, of every tag `tags`
 * finds, renamed `to`, in place, so that taking something out never joins what
 * was around it into a new tag.
 *
 * Every place a tag could start is read as one, whatever comes before it,
 * as there is no knowing from the text whether a browser reads it as a tag:
 * that depends on the comments, raw text, CDATA and quotes before it, and what
 * some of those are on the tree a parser builds, as a <style> of SVG is no raw
 * text. What a tag holds, once it is one, depends on nothing before it. So what
 * only looks like a tag, in a script's text or an attribute's value, can
 * change too, which changes nothing a browser loads.
 */
function renamedAttributes(text, tags, live, to) {
  const seen = new Uint8Array(text.length + 1);
  const found = new Map();
  for (const m of text.matchAll(tags)) {
    attributesFrom(text, m.index + m[0].length, seen, (name, start, value) => {
      if (live(name, value)) found.set(start, name.length);
    });
  }
  let out = '';
  let from = 0;
  for (const [start, length] of [...found].sort((a, b) => a[0] - b[0])) {
    out += text.slice(from, start) + to;
    from = start + length;
  }
  return out + text.slice(from);
}

/** The attribute a live link's href becomes in a document the snapshot viewer serves (inertDocument()). */
const LIVE_HREF = 'data-nc-live-href';
/** And an animation's attributeName, for an animation that would give a link an href. */
const LIVE_ANIMATED = 'data-nc-live-animated';
/** And a <meta>'s http-equiv. */
const LIVE_EQUIV = 'data-nc-live-equiv';

/**
 * `text` with the http-equiv of every <meta> renamed, in any letter case: a
 * snapshot has none (the extension removes them), and one that is there
 * anyway, as a refresh, which no Content-Security-Policy governs, must
 * neither navigate the folder nor set what it allows.
 */
function withoutHttpEquiv(text) {
  return renamedAttributes(text, /<meta(?=[\s/>])/gi, (name) => name === 'http-equiv', LIVE_EQUIV);
}

/**
 * A snapshot's document as the snapshot viewer serves it (lib/view.ts):
 * every <meta http-equiv> made inert, as withoutHttpEquiv() does in a
 * folder's, the `href` and `xlink:href` of every <a> and <area>, in any
 * letter case, renamed data-nc-live-href, and the attributeName of a <set>
 * or <animate> that animates an href renamed, which could otherwise give a
 * link one. page/snapshot.js moves a link's href to data-nc-href, and
 * removes every <meta http-equiv> and such animation, so that a snapshot it
 * wrote holds none and comes out as it went in; this is for one that holds
 * them all the same, from a serializer's bug or a client that wrote its own.
 * A Content-Security-Policy stops no navigation: a live link, clicked, would
 * take the viewer's frame to its site, and a refresh would without a click.
 * Read as renamedAttributes() reads, with no parsing.
 */
export function inertDocument(text) {
  const links = renamedAttributes(withoutHttpEquiv(String(text)), /<(?:a|area)(?=[\s/>])/gi, (name) => name === 'href' || name === 'xlink:href', LIVE_HREF);
  // An entity could spell `href` in the value, so one is taken for it, and a value not read for it too.
  return renamedAttributes(links, /<(?:set|animate)(?=[\s/>])/gi, (name, value) => name === 'attributename' && (value === null || /href|&/i.test(value)), LIVE_ANIMATED);
}

/**
 * `text` with `meta` where the parser always puts it in the head: straight
 * after the doctype, or first when there is none. Placed after the page's
 * own <meta charset>, it would land in the body of a page that moved its
 * head after its body, where a Content-Security-Policy does nothing.
 */
function withHeadFirst(text, meta) {
  const doctype = /^<!doctype[^>]*>/i.exec(text);
  return doctype ? `${doctype[0]}${meta}${text.slice(doctype[0].length)}` : `${meta}${text}`;
}

/** What ends a path of the layout in a document: its attribute's or its CSS string's end. */
const ENDS = /["'<>\s\\]|&quot;|&#39;|&#x27;/;

/** `text` with each ../w/ path given to `swap(path)`, whose string replaces it, null leaving it. */
function eachLayoutPath(text, swap) {
  let out = '';
  let from = 0;
  for (;;) {
    const at = text.indexOf('../w/', from);
    if (at === -1) return out + text.slice(from);
    const rest = text.slice(at);
    const end = ENDS.exec(rest)?.index ?? rest.length;
    const written = rest.slice(0, end);
    // In an attribute, & is &amp;: the path as the page wrote it.
    const path = written.replace(/&amp;/g, '&');
    const next = swap(path);
    // Written back as it was read: escaped in an attribute, as it is in CSS.
    const attribute = written.includes('&amp;');
    out += text.slice(from, at) + (next === null ? written : attribute ? next.replace(/&/g, '&amp;') : next);
    from = at + end;
  }
}

/**
 * The documents, parts and resources a snapshot event's detail names:
 * { docs: [{ path, url, digest }], parts: [{ digest, mimeType }],
 * resources: Map(url -> { digest, mimeType, final }) }, `final` the URL a
 * redirect led to, when one did. What is malformed is left out, so that a
 * page cannot name a file of its own.
 */
export function snapshotParts(event) {
  const detail = isObject(event?.detail) ? event.detail : {};
  const blobOf = (holder) => (isObject(holder?._blob) && DIGEST.test(String(holder._blob.digest)) ? holder._blob.digest : null);
  const docs = [];
  const top = blobOf(detail.doc);
  if (top) docs.push({ path: [], url: typeof event.url === 'string' ? event.url : '', digest: top });
  for (const frame of Array.isArray(detail.frames) ? detail.frames : []) {
    const digest = blobOf(frame?.doc);
    if (digest && Array.isArray(frame.path) && frame.path.every((i) => Number.isSafeInteger(i) && i >= 0)) docs.push({ path: frame.path, url: typeof frame.url === 'string' ? frame.url : '', digest });
  }
  const parts = [];
  for (const part of Array.isArray(detail.parts) ? detail.parts : []) {
    const digest = blobOf(part);
    if (digest) parts.push({ digest, mimeType: String(part.mimeType ?? '') });
  }
  const resources = new Map();
  for (const resource of Array.isArray(detail.resources) ? detail.resources : []) {
    const digest = blobOf(resource);
    if (!digest || typeof resource.url !== 'string' || !/^https?:\/\//i.test(resource.url)) continue;
    const final = typeof resource.final === 'string' && /^https?:\/\//i.test(resource.final) ? resource.final.split('#')[0] : null;
    resources.set(resource.url.split('#')[0], { digest, mimeType: String(resource.mimeType ?? ''), ...(final ? { final } : {}) });
  }
  return { docs, parts, resources };
}

/**
 * Build the folder of snapshot `event`, an event as `view=event` gives it.
 *
 * `blob(digest)` resolves to the blob's bytes, checked against the digest,
 * or null when the server lacks it; `fallback(urls)`, for the URLs the
 * snapshot names and its resource map has no body for, to a Map of URL to
 * { digest, mimeType, capture } from other captures of the project, or
 * null for none; `urls` 'folder' or 'original' (see the top); `capture` the
 * snapshot's own capture, for urls.json.
 *
 * Resolves to { files: [{ path, bytes }], index, frames, resources,
 * fromOther: Map(capture -> n), missing: [url], bytes }, `index` the path
 * of the top document, `bytes` its size; or throws when the event is no
 * snapshot with a document.
 */
export async function buildSnapshotFolder(event, { blob, fallback = null, urls = 'folder', capture = null } = {}) {
  if (event?.kind !== 'snapshot') throw new Error('not a snapshot');
  const { docs, parts, resources } = snapshotParts(event);
  if (!docs.length || docs[0].path.length) throw new Error('the snapshot names no document');
  const original = urls === 'original';
  const files = new Map();
  const listed = {};
  const missing = new Set();
  const fromOther = new Map();
  const fetched = new Map();
  const get = async (digest) => {
    if (!fetched.has(digest)) fetched.set(digest, await blob(digest));
    return fetched.get(digest);
  };
  const decode = (bytes) => new TextDecoder('utf-8').decode(bytes);

  // What each URL is stored as: the snapshot's map, then other captures'.
  const known = new Map(resources);
  const asked = new Set();
  const lookUp = async (wanted) => {
    const fresh = [...new Set(wanted)].filter((url) => !known.has(url) && !asked.has(url));
    for (const url of fresh) asked.add(url);
    if (!fresh.length || !fallback) return;
    const found = await fallback(fresh);
    for (const [url, hit] of found ?? []) {
      if (isObject(hit) && DIGEST.test(String(hit.digest)) && fresh.includes(url)) known.set(url, { digest: hit.digest, mimeType: String(hit.mimeType ?? ''), capture: hit.capture });
    }
  };
  /** The file a URL is written to, once its body is in the folder; null for one no capture stored, or whose blob is gone. */
  const written = new Map();
  const fileOf = (url) => written.get(url.split('#')[0]) ?? null;

  // The documents' text, and every resource URL they name.
  const texts = [];
  for (const doc of docs) {
    const bytes = await get(doc.digest);
    if (!bytes) {
      if (!doc.path.length) throw new Error(`the server lacks the snapshot's document (${doc.digest})`);
      continue;
    }
    texts.push({ ...doc, text: decode(bytes) });
  }
  const partTexts = [];
  for (const part of parts) {
    const bytes = await get(part.digest);
    if (!bytes) continue;
    const path = `r/${hex(part.digest)}.${extensionOf(part.mimeType)}`;
    if (part.mimeType.startsWith('text/css')) partTexts.push({ ...part, path, text: decode(bytes) });
    else files.set(path, bytes);
    listed[path] = { part: true };
  }
  const named = (text) => {
    const out = [];
    eachLayoutPath(text, (path) => {
      const url = originalUrl(path);
      if (url) out.push(url[0]);
      return null;
    });
    return out;
  };
  const fromDocs = [...texts, ...partTexts].flatMap((t) => named(t.text));

  // The resources, in the folder mode: each stored body as a file, a
  // stylesheet's own URLs looked up too, up to three stylesheets deep.
  if (!original) {
    let wanted = fromDocs;
    const sheets = [];
    for (let depth = 0; depth < 4 && wanted.length; depth++) {
      await lookUp(wanted);
      const next = [];
      for (const url of new Set(wanted)) {
        const key = url.split('#')[0];
        if (written.has(key)) continue;
        const hit = known.get(key);
        if (!hit) {
          missing.add(key);
          continue;
        }
        const bytes = await get(hit.digest);
        if (!bytes) {
          missing.add(key);
          continue;
        }
        const path = `r/${hex(hit.digest)}.${extensionOf(hit.mimeType)}`;
        written.set(key, path);
        // Where its body was served from: past its redirects, which its own
        // relative URLs resolve against, as a browser resolves them.
        const served = hit.final ?? key;
        // One file can stand for several URLs, whose bodies are the same
        // bytes; a stylesheet at two URLs is written once, its own URLs
        // resolved against the first.
        const said = listed[path];
        if (said?.urls) said.urls.push(key);
        else listed[path] = { url: served, urls: [key], ...(hit.capture && hit.capture !== capture ? { capture: hit.capture } : {}) };
        if (said?.urls) continue;
        if (hit.capture && hit.capture !== capture) fromOther.set(hit.capture, (fromOther.get(hit.capture) ?? 0) + 1);
        if (hit.mimeType.startsWith('text/css') && depth < 3) {
          const text = decode(bytes);
          sheets.push({ path, url: served, text });
          rewriteCssUrls(text, served, (abs) => {
            next.push(abs.split('#')[0]);
            return null;
          });
        } else files.set(path, bytes);
      }
      wanted = next;
    }
    // Stylesheets last, once every file they name is known; a URL found
    // only past the last level is written as it was, absolute, and missing.
    for (const sheet of sheets) {
      const text = rewriteCssUrls(sheet.text, sheet.url, (abs) => {
        const file = fileOf(abs);
        if (!file) missing.add(abs.split('#')[0]);
        return file ? file.slice(2) + (abs.includes('#') ? abs.slice(abs.indexOf('#')) : '') : null;
      });
      files.set(sheet.path, encoder.encode(text));
    }
  }

  /** A path of the layout as the folder writes it: its file, or in the original mode its URL. */
  const swap = (path) => {
    const url = originalUrl(path);
    if (!url) return null;
    if (original) return url[0] + url[1];
    const file = fileOf(url[0]);
    return file ? `../${file}${url[1]}` : null;
  };
  const csp = `<meta http-equiv="Content-Security-Policy" content="${SNAPSHOT_CSP}">`;
  const rewrite = (text) => {
    let out = eachLayoutPath(text, swap);
    // Parts, and the frames' documents in this folder.
    out = out.replace(/\.\.\/b\/([0-9a-f]{64})\.([a-z0-9]{1,8})/g, '../r/$1.$2');
    out = out.replace(/"\.\.\/s\/([0-9a-f]{64})"/g, '"$1.html"');
    if (original) {
      out = out
        .replace(/ data-nc-href="/g, ' href="')
        .replace(/ data-nc-action="/g, ' action="')
        .replace(/ data-nc-formaction="/g, ' formaction="')
        .replace(/ data-nc-srcset="/g, ' srcset="')
        .replace(/ data-nc-sizes="/g, ' sizes="');
    }
    return out;
  };
  for (const part of partTexts) files.set(part.path, encoder.encode(rewrite(part.text)));
  for (const doc of texts) {
    const path = `s/${hex(doc.digest)}.html`;
    files.set(path, encoder.encode(withHeadFirst(withoutHttpEquiv(rewrite(doc.text)), csp)));
    listed[path] = { url: doc.url, ...(doc.path.length ? { frame: doc.path } : {}) };
  }
  if (original) for (const url of fromDocs) if (!known.has(url.split('#')[0])) missing.add(url.split('#')[0]);
  const index = `s/${hex(docs[0].digest)}.html`;
  files.set(
    'index.html',
    encoder.encode(
      `<!DOCTYPE html><html><head><meta charset="utf-8">${csp}<meta http-equiv="refresh" content="0; url=${index}#nc-scroll"><title>netcapture snapshot</title></head><body><p><a href="${index}#nc-scroll">Open the snapshot</a></p></body></html>`,
    ),
  );
  files.set('urls.json', encoder.encode(`${JSON.stringify(listed, null, 2)}\n`));
  const gone = [...missing].sort();
  files.set('missing.txt', encoder.encode(gone.length ? `${gone.join('\n')}\n` : ''));
  return {
    files: [...files].map(([path, bytes]) => ({ path, bytes })),
    index,
    frames: texts.length - 1,
    resources: written.size,
    fromOther,
    missing: gone,
    bytes: files.get(index)?.length ?? 0,
  };
}

/** Bytes as base64, in pieces, as a part can be megabytes. */
function base64Of(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

/**
 * The documents of snapshot `event`, an event as `view=event` gives it, as
 * a WACZ holds them: [{ path, url, html, text }], the top frame's first,
 * `path` a frame's index path, `url` its URL as the event names it, and
 * `text` the document as the snapshot holds it, before its parts are put
 * back in it, which is what a page's text is read from: a stylesheet part
 * of megabytes as a data: URL would take all a tokenizer reads.
 *
 * In each, every path of the resource layout is the absolute URL it stands
 * for, its fragment kept; every part (`../b/<hex>.<ext>`) is a data: URL of
 * its bytes, a stylesheet part's own layout paths made absolute first; and
 * each frame's `../s/<hex>` is `name(doc)` of the frame whose document it
 * is, or stays as it is for one whose document is not to be had. `blob` is
 * as for buildSnapshotFolder(). Resolves to { docs, parts, missing }, `parts`
 * how many parts were put back and `missing` how many blobs were not to be
 * had; or null when the top frame's is not, or the event is no snapshot
 * with a document.
 */
export async function archiveDocuments(event, { blob, name }) {
  if (event?.kind !== 'snapshot') return null;
  const { docs, parts } = snapshotParts(event);
  if (!docs.length || docs[0].path.length) return null;
  const decode = (bytes) => new TextDecoder('utf-8').decode(bytes);
  const absolute = (text) =>
    eachLayoutPath(text, (path) => {
      const url = originalUrl(path);
      return url ? url[0] + url[1] : null;
    });
  let missing = 0;
  const texts = [];
  for (const doc of docs) {
    const bytes = await blob(doc.digest);
    if (!bytes) {
      if (!doc.path.length) return null;
      missing += 1;
      continue;
    }
    texts.push({ ...doc, text: decode(bytes) });
  }
  // Each part as the data: URL it is put back as, by its digest's hex.
  const inline = new Map();
  for (const part of parts) {
    if (inline.has(hex(part.digest))) continue;
    const bytes = await blob(part.digest);
    if (!bytes) {
      missing += 1;
      continue;
    }
    const type = part.mimeType.split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const data = type === 'text/css' ? encoder.encode(absolute(decode(bytes))) : bytes;
    inline.set(hex(part.digest), `data:${type};base64,${base64Of(data)}`);
  }
  const named = new Map(texts.filter((t) => t.path.length).map((t) => [hex(t.digest), name(t)]));
  const out = texts.map((doc) => {
    let html = absolute(doc.text);
    html = html.replace(/\.\.\/b\/([0-9a-f]{64})\.[a-z0-9]{1,8}/g, (m, digest) => inline.get(digest) ?? m);
    html = html.replace(/"\.\.\/s\/([0-9a-f]{64})"/g, (m, digest) => (named.has(digest) ? `"${named.get(digest).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"` : m));
    return { path: doc.path, url: doc.url, html, text: doc.text };
  });
  return { docs: out, parts: inline.size, missing };
}
