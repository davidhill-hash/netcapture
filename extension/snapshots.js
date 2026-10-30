// Snapshots and screenshots, as the service worker records them: which
// frames a snapshot takes in, their documents stitched together, the
// assets map of the stylesheets, fonts, images and media a capture stored,
// the resource map each snapshot carries from it, when snapshots and
// screenshots are taken and how often, and the events they are recorded as
// (docs/events.md#snapshot, #screenshot). Pure: every Chrome dependency is
// an argument, so the rules run in Node (tests/snapshots.test.mjs).
//
// A snapshot of a tab (design 3.5 and 4.5):
//
//   1. Its frames are surveyed: every frame's agent says where it is (its
//      path, its index in each window.frames from the top), what it shows,
//      whether a person acted in it, and the size and visibility of each of
//      its own frames, and whether it can read that frame's document.
//   2. At most SNAPSHOT_LIMITS.frames are chosen (selectFrames()): the top
//      frame, then the frames of its site, those a person acted in, and
//      other frames shown at least 200 x 100 CSS pixels, a frame only once
//      the frame it is in is. A frame with no agent of its own, as some
//      about:blank and sandboxed ones, is taken by the frame it is in, when
//      that can read it.
//   3. Each chosen frame serializes its own document (page/snapshot.js),
//      writing its frames as placeholders that name their index. Nothing
//      passes between the frames: no postMessage, which a page could see.
//   4. The documents are stitched from the deepest up (stitch()): each
//      part's placeholder replaced with its digest, each frame's with the
//      digest of the frame's document (`../s/<hex>`), or with about:blank
//      and data-nc-missing for one not taken, then each document hashed.
//   5. The resource map (resourceMap()) gives, for every URL the documents
//      name and every asset of the page, the body the capture stored for
//      it, through redirects, and where a redirect led; what it has none
//      for is counted as missing.
//
// The event carries its documents, parts and resources as blob references
// (`_blob`), and the blobs go with it into the local queue, uploaded before
// the chunk that carries the event (docs/protocol.md, the blobs feature).

import { jsonStringBytes, jsonStringPrefix } from './blobs.js';
import { onPageSites, siteOf } from './policy.js';

/** Snapshots: at most `perCapture` a capture, one a tab every `gapMs`, `frames` frames, `parts` parts, `resources` resources of at most `redirects` hops, frames waited for `waitMs`, canvases of `canvasPixels` in all, `movedSheets` stylesheets a redirect moved told to the agents; a frame is shown when at least `frameW` x `frameH`. */
export const SNAPSHOT_LIMITS = Object.freeze({
  perCapture: 600,
  gapMs: 2000,
  frames: 8,
  // About 120 bytes each in the event: with 8 frames, a snapshot's event
  // fits SNAPSHOT_MAX_BYTES whatever its resources, which go first.
  parts: 1000,
  frameW: 200,
  frameH: 100,
  resources: 1000,
  redirects: 5,
  movedSheets: 100,
  waitMs: 1000,
  canvasPixels: 16_000_000,
  skippedMs: 60_000,
  truncations: 2,
});
/** Screenshots: at most `perCapture` a capture, one a tab every `gapMs`, each waited for `timeoutMs`, `width` image pixels across at most, WebP at `quality`. */
export const SCREENSHOT_LIMITS = Object.freeze({ perCapture: 600, gapMs: 2000, timeoutMs: 3000, width: 1280, quality: 60 });
/** The most URLs a capture's assets map keeps, and the most a page's list of its assets. */
export const ASSET_LIMITS = Object.freeze({ urls: 20_000, perPage: 1000 });
/** The largest snapshot event, its detail included (docs/protocol.md). */
export const SNAPSHOT_MAX_BYTES = 262_144;
/** Why a snapshot is taken, and why one is not. */
export const SNAPSHOT_REASONS = Object.freeze(['load', 'route', 'action', 'manual', 'stop']);
/** The reasons a document whose snapshots were cut short twice is still snapshotted for. */
const AFTER_TRUNCATIONS = new Set(['load', 'manual']);

/** Chrome's resource types of what a snapshot's page uses. */
const ASSET_TYPES = new Set(['Stylesheet', 'Font', 'Image', 'Media']);
/** Types of what a snapshot's page uses, for an entry Chrome gave no resource type, as a 304's. */
const ASSET_MIME = /^(?:text\/css|font\/|image\/|audio\/|video\/|application\/(?:font-|x-font-|vnd\.ms-fontobject))/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const utf8 = new TextEncoder();
const bytesOf = (value) => utf8.encode(JSON.stringify(value)).length;
const keyOf = (path) => path.join('.');
const withoutHash = (url) => {
  const text = String(url ?? '');
  const hash = text.indexOf('#');
  return hash === -1 ? text : text.slice(0, hash);
};

// --- the assets map ----------------------------------------------------------------

/**
 * Whether an entry is a stylesheet, font, image or media resource: what a
 * snapshot's page uses, whose body a capture with snapshots keeps as a blob
 * at any size, for the snapshot to name by its digest (design 3.2).
 */
export function isAsset(entry) {
  if (!isObject(entry)) return false;
  if (ASSET_TYPES.has(entry._resourceType)) return true;
  if (entry._resourceType && entry._resourceType !== 'Other') return false;
  return ASSET_MIME.test(String(entry.response?.content?.mimeType ?? ''));
}

/**
 * What an asset entry adds to the assets map: { url, item }, `item` the
 * body stored, { digest, bytes, mimeType, status }, a 304 that carries a
 * body counted as one; or, for a redirect, { redirect: <target> }. Null for
 * an entry that is no asset, or one whose body was not stored as a blob.
 */
export function assetOf(entry) {
  if (!isAsset(entry)) return null;
  const url = withoutHash(entry.request?.url);
  if (!/^https?:/i.test(url)) return null;
  const status = Number(entry.response?.status) || 0;
  const target = entry.response?.redirectURL;
  if (status >= 300 && status < 400 && status !== 304 && typeof target === 'string' && target) {
    let redirect;
    try {
      redirect = withoutHash(new URL(target, url).href);
    } catch {
      return null;
    }
    return { url, item: { redirect } };
  }
  const content = entry.response?.content;
  const blob = content?._blob;
  if (!isObject(blob) || !DIGEST.test(String(blob.digest)) || !Number.isSafeInteger(blob.bytes)) return null;
  return { url, item: { digest: blob.digest, bytes: blob.bytes, mimeType: String(content.mimeType ?? ''), status, ...(content.encoding === 'base64' ? { encoding: 'base64' } : {}) } };
}

/**
 * A capture's assets map: URL -> { digest, bytes, mimeType, status } or
 * { redirect }, for every stylesheet, font, image and media entry it
 * stored, the latest of each URL, at most ASSET_LIMITS.urls URLs; and for
 * each HAR page, the URLs of its assets, the hops of their redirects among
 * them, at most ASSET_LIMITS.perPage. The map is kept in IndexedDB too
 * (store.js), so that a worker restart does not lose it; the pages' lists
 * are memory only.
 */
export class AssetsMap {
  constructor({ limits = ASSET_LIMITS } = {}) {
    this.limits = limits;
    this.urls = new Map();
    this.pages = new Map();
  }

  /** What the map takes of `entry`, nothing of it kept yet: { url, item }, for the store to keep with the entry, or null. */
  adds(entry) {
    const found = assetOf(entry);
    if (!found) return null;
    return this.urls.has(found.url) || this.urls.size < this.limits.urls ? found : null;
  }

  /** Keep what `entry`, now stored, says of an asset, filed under its page; returns { url, item }, or null. */
  note(entry) {
    const found = this.adds(entry);
    if (!found) return null;
    this.urls.set(found.url, found.item);
    // A redirect's hop too: a URL only a stylesheet names, as an @import or
    // a font, is in the snapshot's map only through its page's list, by the
    // URL the sheet names, which is the hop's.
    const page = entry.pageref;
    if (typeof page === 'string') {
      let list = this.pages.get(page);
      if (!list) {
        list = new Set();
        this.pages.set(page, list);
        if (this.pages.size > 200) this.pages.delete(this.pages.keys().next().value);
      }
      if (list.size < this.limits.perPage) list.add(found.url);
    }
    return found;
  }

  /** What a resumed capture kept: rows of { url, ...item }. */
  load(rows) {
    for (const row of rows) {
      if (!isObject(row) || typeof row.url !== 'string' || this.urls.size >= this.limits.urls) continue;
      const { url, captureId, ...item } = row;
      this.urls.set(url, item);
    }
  }

  /** The body stored for `url`, through at most `hops` redirects: { url, ...item }, or null. */
  resolve(url, hops = SNAPSHOT_LIMITS.redirects) {
    let at = withoutHash(url);
    const seen = new Set();
    for (let i = 0; i <= hops; i++) {
      const item = this.urls.get(at);
      if (!item) return null;
      if (item.digest) return { url: at, ...item };
      if (seen.has(at)) return null;
      seen.add(at);
      at = item.redirect;
    }
    return null;
  }

  /**
   * The stylesheets of HAR page `page` a redirect served from another URL:
   * { [url]: final }, by the URL asked for, at most `max`. The agents
   * resolve a sheet a script changed, which they write from its rules,
   * against it, as Chrome resolved its URLs: Chrome tells a page nothing
   * of where a redirect led.
   */
  movedSheets(page, { max = SNAPSHOT_LIMITS.movedSheets, hops = SNAPSHOT_LIMITS.redirects } = {}) {
    const moved = {};
    let n = 0;
    for (const url of this.pages.get(page) ?? []) {
      if (n >= max) break;
      if (!this.urls.get(url)?.redirect) continue;
      const found = this.resolve(url, hops);
      if (!found || !/^text\/css/i.test(found.mimeType)) continue;
      moved[url] = found.url;
      n += 1;
    }
    return moved;
  }

  /** The URLs of the assets of HAR page `page`, in the order they were stored. */
  pageUrls(page) {
    return [...(this.pages.get(page) ?? [])];
  }

  get size() {
    return this.urls.size;
  }
}

/**
 * A snapshot's resource map (design 3.5): for each URL its documents name
 * (`urls`), then each asset of its page (`pageUrls`), the body the capture
 * stored, as { url, final, mimeType, _blob }, at most `max` of them, through
 * redirects, `final` the URL a redirect led to, when one did: what a
 * stylesheet's relative URLs resolve against, as Chrome resolved them.
 * `missing` counts the URLs named that the capture stored no body for. A
 * page's asset no document names, as a font a stylesheet loads, is in the
 * map when it is stored, by the URL the stylesheet names it by, which can be
 * a redirect's, and not missing when it is not.
 */
export function resourceMap(urls, assets, { pageUrls = [], max = SNAPSHOT_LIMITS.resources, hops = SNAPSHOT_LIMITS.redirects } = {}) {
  const resources = [];
  const listed = new Set();
  let missing = 0;
  const add = (url, named) => {
    const key = withoutHash(url);
    if (listed.has(key)) return;
    listed.add(key);
    const found = assets.resolve(key, hops);
    if (!found) {
      if (named) missing += 1;
      return;
    }
    if (resources.length >= max) {
      if (named) missing += 1;
      return;
    }
    resources.push({ url: key, ...(found.url !== key ? { final: found.url } : {}), mimeType: found.mimeType, ...(found.encoding ? { encoding: found.encoding } : {}), _blob: { digest: found.digest, bytes: found.bytes } });
  };
  for (const url of urls) add(url, true);
  for (const url of pageUrls) add(url, false);
  return { resources, missing };
}

// --- which frames ------------------------------------------------------------------

/** The host a frame's document is of, or that of the frame it is in for a local document (about:, data:, blob:), which shows what that frame wrote. */
function hostOf(url, parentHost) {
  if (/^(?:about|data|blob|javascript):/i.test(String(url ?? ''))) return parentHost;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return parentHost;
  }
}

/**
 * The frames a snapshot takes in, from a survey of the tab's frames: each
 * frame's agent's report, { frameId, documentId, path, url, top, touched,
 * children: [{ i, w, h, shown, url, readable }] }. At most `max`, in this
 * order: the top frame; frames on the top frame's site, its host without
 * www. and every name under it, as the page sites match; frames a person
 * acted in; frames shown at least `minW` x `minH` CSS pixels, by what the
 * frame they are in says of them. A frame is taken only once the frame it
 * is in is, as its document is reached only through the placeholder that
 * one writes. A frame that did not answer the survey, having no agent, is
 * taken by the frame it is in when that can read its document (`readable`).
 *
 * Returns [{ path, frameId, documentId, url, adopt: [i] }] for the frames
 * that serialize, in the order chosen, each with the indexes of the frames
 * it takes for themselves, or [] when no top frame answered.
 */
export function selectFrames(survey, { max = SNAPSHOT_LIMITS.frames, minW = SNAPSHOT_LIMITS.frameW, minH = SNAPSHOT_LIMITS.frameH } = {}) {
  const frames = (Array.isArray(survey) ? survey : []).filter((f) => isObject(f) && Array.isArray(f.path) && f.path.every((i) => Number.isSafeInteger(i) && i >= 0));
  const top = frames.find((f) => f.top === true && f.path.length === 0);
  if (!top) return [];
  const byPath = new Map(frames.map((f) => [keyOf(f.path), f]));
  const topHost = hostOf(top.url, null);
  // The top frame's site, as the page sites name it: its host without www.
  const topSite = siteOf(top.url) ?? topHost;
  // Every frame some frame reported, with what it reported of it.
  const known = [];
  const hosts = new Map([['', topHost]]);
  const ordered = [...frames].sort((a, b) => a.path.length - b.path.length);
  for (const parent of ordered) {
    const parentHost = hosts.get(keyOf(parent.path)) ?? hostOf(parent.url, topHost);
    for (const child of Array.isArray(parent.children) ? parent.children : []) {
      if (!isObject(child) || !Number.isSafeInteger(child.i) || child.i < 0) continue;
      const path = [...parent.path, child.i];
      const own = byPath.get(keyOf(path)) ?? null;
      const url = own?.url ?? child.url;
      const host = hostOf(url, parentHost);
      hosts.set(keyOf(path), host);
      known.push({ path, parent: keyOf(parent.path), own, child, url, host });
    }
  }
  known.sort((a, b) => a.path.length - b.path.length || a.path.at(-1) - b.path.at(-1));
  const chosen = new Map([['', { path: [], frameId: top.frameId, documentId: top.documentId, url: top.url, adopt: [] }]]);
  const tiers = [
    (c) => c.host !== null && topSite !== null && onPageSites(`https://${c.host}/`, [topSite]),
    (c) => c.own?.touched === true,
    (c) => c.child.shown === true && Number(c.child.w) >= minW && Number(c.child.h) >= minH,
  ];
  for (const tier of tiers) {
    for (let added = true; added && chosen.size < max; ) {
      added = false;
      for (const c of known) {
        if (chosen.size >= max) break;
        const key = keyOf(c.path);
        if (chosen.has(key) || !chosen.has(c.parent) || !tier(c)) continue;
        if (!c.own && c.child.readable !== true) continue;
        if (c.own) chosen.set(key, { path: c.path, frameId: c.own.frameId, documentId: c.own.documentId, url: c.url, adopt: [] });
        else {
          // Taken by the frame it is in, which must be one that serializes itself.
          const holder = chosen.get(c.parent);
          if (!holder || holder.adopted) continue;
          holder.adopt.push(c.child.i);
          chosen.set(key, { path: c.path, adopted: true, url: c.url });
        }
        added = true;
      }
    }
  }
  return [...chosen.values()].filter((c) => !c.adopted);
}

// --- stitching ---------------------------------------------------------------------

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const NONCE = /^[A-Za-z0-9]{8,64}$/;

/** Text of an attribute value as page/snapshot.js escapes it, read back. */
const unescapeAttr = (text) => text.replace(/&(?:amp|quot|lt|gt);/g, (m) => ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>' })[m]);

/**
 * A document with the URL of each frame and object it names that the
 * capture leaves out (`frameUrl(url)` false) taken away, its placeholder
 * data-nc-excluded instead: the snapshot's own attributes, which the
 * serializer writes and never the page.
 */
function withoutExcluded(html, frameUrl) {
  if (!html.includes(' data-nc-frame-url="') && !html.includes(' data-nc-url="')) return html;
  return html.replace(/ data-nc-(?:frame-url|url)="([^"]*)"/g, (m, value) => (frameUrl(unescapeAttr(value)) ? m : ' data-nc-excluded=""'));
}

/**
 * Stitch the documents of a snapshot's frames into one: `frames` are the
 * results of page/snapshot.js, each with its `path`, `html` and `parts`,
 * the top frame's path []. `nonce` is the snapshot's, which its
 * placeholders carry; `hash(bytes)` gives a digest (sha256() in blobs.js);
 * `fits(blob)` says whether a blob of { digest, bytes, encoding, payload }
 * fits what one upload may take; `maskText(html)` masks what a document's
 * text holds of the values typed into credential fields; `frameUrl(url)`
 * says whether a frame or an object at `url` is one the capture records
 * anything of, which the exclude filter and the server's origin are not.
 *
 * A frame (data-nc-frame-url) or an object (data-nc-url) the capture leaves
 * out keeps its placeholder, data-nc-excluded, without its URL.
 *
 * Each part is hashed and its placeholder replaced with its digest. A
 * document's parts are named under its path in window.frames
 * (nc-part:<nonce>:<i>-<j>-<n> at [i, j], page/snapshot.js), and one named
 * otherwise is not taken, so that no two documents' parts are one
 * placeholder in `digests`, which every agent is told. Each document, from
 * the deepest frame up, has its frames' placeholders
 * replaced with `../s/<hex>` of the frame's own document, or about:blank
 * and data-nc-missing for one not taken, is masked, made well-formed and
 * hashed. A part or a frame's document too large for one upload is left
 * out as one not taken, as is each part past `maxParts`, so that the event
 * that names them fits its size. A document too large is cut where `room`
 * (what one upload carries of a text, see cutToFit()) ends, and what it no
 * longer names, frames and parts, is left out; a frame's that cannot be is
 * left out, and a top document that cannot be is no snapshot at all. A
 * frame whose placeholder the frame it is in did not write, as one inside
 * an element never described, is left out whole.
 *
 * Resolves to { doc, frames, parts, blobs, digests } — `doc` and each of
 * `frames` ({ path, url, doc }) with `{ mimeType, _blob }`, `parts` their
 * references, `blobs` what is to be stored ({ digest, bytes, encoding,
 * payload, have }), and `digests` each part's placeholder to { digest,
 * bytes }, for the agents' sheet cache, and `cut`, whether a document was
 * cut to fit — or null when the top document did not fit.
 */
export async function stitch(all, { nonce, hash, fits = () => true, maskText = (text) => text, frameUrl = () => true, maxParts = SNAPSHOT_LIMITS.parts, room = Infinity }) {
  if (!NONCE.test(String(nonce))) throw new Error('a snapshot needs a nonce of 8 to 64 letters and digits');
  // Only frames the frame they are in wrote a placeholder for, from the top
  // down: one inside an element never described has none, and nothing of it
  // is kept.
  const raw = new Map(all.map((f) => [keyOf(f.path), String(f.html ?? '')]));
  const included = new Set(['']);
  for (const frame of [...all].sort((a, b) => a.path.length - b.path.length)) {
    if (!frame.path.length) continue;
    const parent = keyOf(frame.path.slice(0, -1));
    if (included.has(parent) && raw.get(parent)?.includes(`"nc-frame:${nonce}:${frame.path.at(-1)}"`)) included.add(keyOf(frame.path));
  }
  const frames = all.filter((f) => included.has(keyOf(f.path)));
  const blobs = new Map();
  const parts = new Map();
  const digests = {};
  const htmls = new Map();
  for (const frame of frames) {
    let html = String(frame.html ?? '');
    // Its own parts' placeholders: its path, then a number.
    const own = new RegExp(`^nc-part:${nonce}:${frame.path.map((i) => `${Number(i)}-`).join('')}\\d+$`);
    for (const part of Array.isArray(frame.parts) ? frame.parts : []) {
      if (!isObject(part) || typeof part.part !== 'string' || !own.test(part.part)) continue;
      const base64 = part.encoding === 'base64';
      const payload = base64 ? String(part.data ?? '') : String(part.text ?? '').toWellFormed();
      const bytes = base64 ? base64ToBytes(payload) : utf8.encode(payload);
      const digest = await hash(bytes);
      const blob = { digest, bytes: bytes.length, encoding: base64 ? 'base64' : 'text', payload, have: true };
      // Its placeholder whole, as ../b/<placeholder>.<ext> writes it: part 1's is the start of part 10's.
      const at = `../b/${part.part}.`;
      if (!fits(blob) || (!parts.has(digest) && parts.size >= maxParts)) {
        html = html.split(at).join(`../b/missing-${part.part.split(':').pop()}.`);
        continue;
      }
      html = html.split(at).join(`../b/${digest.slice(7)}.`);
      digests[part.part] = { digest, bytes: bytes.length };
      blobs.set(digest, blob);
      parts.set(digest, { mimeType: String(part.mimeType ?? 'application/octet-stream'), ...(base64 ? { encoding: 'base64' } : {}), _blob: { digest, bytes: bytes.length } });
    }
    for (const reused of Array.isArray(frame.reused) ? frame.reused : []) {
      if (isObject(reused) && DIGEST.test(String(reused.digest)) && Number.isSafeInteger(reused.bytes) && !parts.has(reused.digest)) {
        if (parts.size >= maxParts) {
          html = html.split(`../b/${reused.digest.slice(7)}.`).join(`../b/missing-${reused.digest.slice(7, 15)}.`);
          continue;
        }
        parts.set(reused.digest, { mimeType: 'text/css', _blob: { digest: reused.digest, bytes: reused.bytes } });
      }
    }
    htmls.set(keyOf(frame.path), withoutExcluded(html, frameUrl));
  }
  const placeholder = new RegExp(`"nc-frame:${nonce}:(\\d+)"`, 'g');
  const docs = new Map();
  const docBlobs = new Map();
  const finals = new Map();
  const cut = new Set();
  for (const frame of [...frames].sort((a, b) => b.path.length - a.path.length)) {
    const key = keyOf(frame.path);
    const html = maskText(
      htmls.get(key).replace(placeholder, (m, i) => {
        const child = docs.get(keyOf([...frame.path, Number(i)]));
        return child ? `"../s/${child._blob.digest.slice(7)}"` : '"about:blank" data-nc-missing=""';
      }),
    ).toWellFormed();
    let blob = await docBlob(html, hash);
    if (!fits(blob)) {
      // Too large for one upload: cut where one upload ends, as the walk cuts a document at a budget.
      const shorter = cutToFit(html, room);
      blob = shorter === null ? null : await docBlob(shorter, hash);
      if (!blob || !fits(blob)) {
        if (frame.path.length === 0) return null;
        continue;
      }
      cut.add(key);
    }
    finals.set(key, blob.payload);
    docBlobs.set(key, blob);
    docs.set(key, { mimeType: 'text/html', _blob: { digest: blob.digest, bytes: blob.bytes } });
  }
  const top = docs.get('');
  if (!top) return null;
  // What the documents still name, from the top down: a document cut short
  // no longer names the frames and parts past where it was cut.
  const named = new Set(['']);
  for (const frame of [...frames].sort((a, b) => a.path.length - b.path.length)) {
    const key = keyOf(frame.path);
    if (key && docs.has(key) && named.has(keyOf(frame.path.slice(0, -1))) && finals.get(keyOf(frame.path.slice(0, -1))).includes(`"../s/${docs.get(key)._blob.digest.slice(7)}"`)) named.add(key);
  }
  const texts = [...named].map((key) => finals.get(key));
  const used = (digest) => !cut.size || texts.some((text) => text.includes(`../b/${digest.slice(7)}.`));
  const kept = [...parts.values()].filter((part) => used(part._blob.digest));
  for (const [placeholder, stored] of Object.entries(digests)) if (!used(stored.digest)) delete digests[placeholder];
  const stored = new Map();
  for (const part of kept) if (blobs.has(part._blob.digest)) stored.set(part._blob.digest, blobs.get(part._blob.digest));
  for (const key of named) stored.set(docBlobs.get(key).digest, docBlobs.get(key));
  const stitched = frames
    .filter((f) => f.path.length && named.has(keyOf(f.path)))
    .sort((a, b) => a.path.length - b.path.length || keyOf(a.path).localeCompare(keyOf(b.path)))
    .map((f) => ({ path: f.path, ...(typeof f.url === 'string' && f.url ? { url: f.url } : {}), doc: docs.get(keyOf(f.path)) }));
  return { doc: top, frames: stitched, parts: kept, blobs: [...stored.values()], digests, cut: [...cut].filter((key) => named.has(key)).length > 0 };
}

/** A document as the blob it is stored as, hashed. */
async function docBlob(html, hash) {
  const bytes = utf8.encode(html);
  return { digest: await hash(bytes), bytes: bytes.length, encoding: 'text', payload: html, have: false };
}

/** What a document cut short says of itself, on its <html>. */
const CUT_MARK = ' data-nc-truncated="bytes"';

/**
 * A document cut to what one upload carries, `room` bytes of its text as a
 * JSON string (jsonStringBytes()): before the last tag that starts within
 * them, so that no tag is cut in two and the parser closes what is open,
 * its <html> saying data-nc-truncated="bytes" unless it says it was cut
 * short already. Null when no such cut leaves more than its start.
 */
function cutToFit(html, room) {
  if (!Number.isFinite(room)) return null;
  const end = jsonStringPrefix(html, room - (jsonStringBytes(CUT_MARK) - 2));
  const at = html.lastIndexOf('<', end);
  const open = /<html(?=[\s>])/i.exec(html);
  const start = open ? html.indexOf('>', open.index) + 1 : 0;
  if (at <= start || end >= html.length) return null;
  const kept = html.slice(0, at);
  if (!open || html.slice(open.index, start).includes(' data-nc-truncated=')) return kept;
  return `${kept.slice(0, open.index + 5)}${CUT_MARK}${kept.slice(open.index + 5)}`;
}

// --- masking what was typed --------------------------------------------------------

/** Attributes whose values are a page's words or its links' URLs, which may hold a value typed; the others are what the markup reads (type, for, id, class, name, ...), and the snapshot's own. */
const WORD_ATTRS = new Set(['value', 'title', 'alt', 'placeholder', 'label', 'content', 'summary', 'abbr', 'aria-label', 'aria-description', 'aria-valuetext', 'aria-placeholder', 'aria-roledescription']);
const URL_ATTRS = new Set(['data-nc-href', 'data-nc-action', 'data-nc-formaction', 'data-nc-frame-url', 'data-nc-url', 'data-nc-srcset', 'data-nc-from']);
const holdsWords = (name) => WORD_ATTRS.has(name) || URL_ATTRS.has(name) || (name.startsWith('data-') && !name.startsWith('data-nc-'));
/** A letter or a digit: a value is masked only where it is not part of a longer word. */
const ALNUM = /[\p{L}\p{N}]/u;
/** Markup in a snapshot's document: a comment, a doctype, a tag. Its text, and the values of its attributes, are what is between and inside. */
const MARKUP = /<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][^>]*>/g;

/** Text as page/snapshot.js writes it in a document, its text and its attributes alike: & < > and " as references. */
const escHtml = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const unescHtml = (text) => (text.includes('&') ? text.replace(/&(?:amp|lt|gt|quot);/g, (m) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' })[m]) : text);

/**
 * `text` with each of `forms` ([form, reason], the longest first) replaced
 * with [masked:<reason>] where it stands between characters that are not
 * letters or digits, and the whole of it, trimmed, when what it says is
 * `exact`'s.
 */
function maskWords(text, forms, exact) {
  const trimmed = text.trim();
  const whole = exact.get(unescHtml(trimmed));
  if (whole !== undefined) return text.replace(trimmed, `[masked:${whole}]`);
  let out = text;
  for (const [form, reason] of forms) {
    if (!out.includes(form)) continue;
    let next = '';
    let from = 0;
    for (let i = out.indexOf(form); i !== -1; i = out.indexOf(form, i + 1)) {
      const end = i + form.length;
      if (i < from || (i > 0 && ALNUM.test(out[i - 1])) || (end < out.length && ALNUM.test(out[end]))) continue;
      next += `${out.slice(from, i)}[masked:${reason}]`;
      from = end;
    }
    out = from ? next + out.slice(from) : out;
  }
  return out;
}

/**
 * A snapshot's document with the values typed into credential fields
 * masked in what the page says: its text, outside its styles, and the
 * values of attributes that hold words or a link's URL, never the markup
 * (tag and attribute names, the values the markup reads, such as type,
 * for and class, resource paths, comments and the snapshot's own meta), so
 * that the document stays what it was. A value is replaced only where it
 * is not part of a longer word, and one shorter than 6 characters only as
 * the whole of a text or a value (design 6.4). It is looked for as the
 * document writes it, its & < > and " as character references, and in a
 * link's URL encoded too. `live` is PageRecorder.liveText()'s, or null for
 * none.
 */
export function maskMarkup(html, live) {
  if (!live || typeof html !== 'string' || !html) return html;
  // Each value as the document writes it, its & < > " as references, and in a link's URL encoded too.
  const longest = (list) => [...new Map(list.map(([form, reason]) => [form, reason]))].sort((a, b) => b[0].length - a[0].length);
  const forms = longest(live.within.flatMap(([value, reason]) => [[value, reason], [escHtml(value), reason]]));
  const urlForms = longest(
    live.within.flatMap(([value, reason]) => {
      // As a URL holds it: encodeURIComponent() throws on a lone surrogate.
      const encoded = encodeURIComponent(value.toWellFormed());
      return [[value, reason], [escHtml(value), reason], [encoded, reason], [encoded.replace(/%20/g, '+'), reason]];
    }),
  );
  const short = [...live.exact.keys()].filter((value) => value.length < 6).map(escHtml);
  if (!urlForms.some(([form]) => html.includes(form)) && !short.some((value) => html.includes(value))) return html;
  let out = '';
  let from = 0;
  let inStyle = false;
  const text = (s) => (inStyle ? s : maskWords(s, forms, live.exact));
  for (const m of html.matchAll(MARKUP)) {
    out += text(html.slice(from, m.index));
    from = m.index + m[0].length;
    const tag = m[0];
    const name = /^<\/?([A-Za-z][^\s/>]*)/.exec(tag)?.[1]?.toLowerCase() ?? '';
    if (name === 'style') inStyle = tag[1] !== '/';
    if (tag[1] === '!' || tag[1] === '/' || (name === 'meta' && /\sname="nc-snapshot"/.test(tag))) {
      out += tag;
      continue;
    }
    out += tag.replace(/(\s)([^\s=>"'/]+)="([^"]*)"/g, (whole, space, attr, value) => {
      const name = attr.toLowerCase();
      if (!holdsWords(name)) return whole;
      return `${space}${attr}="${maskWords(value, URL_ATTRS.has(name) ? urlForms : forms, live.exact)}"`;
    });
  }
  return out + text(html.slice(from));
}

// --- screenshots -------------------------------------------------------------------

/**
 * What Page.captureScreenshot is asked for, from Page.getLayoutMetrics:
 * the visual viewport, scaled to at most `width` image pixels across at
 * one pixel per CSS pixel, as WebP at `quality`. Null when the metrics say
 * nothing usable.
 */
export function screenshotParams(metrics, { width = SCREENSHOT_LIMITS.width, quality = SCREENSHOT_LIMITS.quality, dpr = 1 } = {}) {
  const v = metrics?.cssVisualViewport;
  if (!isObject(v)) return null;
  const w = Number(v.clientWidth);
  const h = Number(v.clientHeight);
  if (!(w > 0 && h > 0)) return null;
  const ratio = Number(dpr) > 0 ? Number(dpr) : 1;
  const scale = Math.min(1, width / w) / ratio;
  return {
    params: { format: 'webp', quality, clip: { x: Number(v.pageX) || 0, y: Number(v.pageY) || 0, width: w, height: h, scale } },
    w: Math.round(w * Math.min(1, width / w)),
    h: Math.round(h * Math.min(1, width / w)),
  };
}

/** The bytes base64 `text` decodes to, without decoding it. */
export const base64Length = (text) => Math.max(0, Math.floor((text.length * 3) / 4) - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0));

// --- the recorder ------------------------------------------------------------------

/** A random nonce of 16 letters and digits, for a snapshot's placeholders. */
export function newNonce() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => alphabet[byte % alphabet.length]).join('');
}

/**
 * When a capture's snapshots and screenshots are taken, and the events they
 * are recorded as. Built like PageRecorder, whose envelope (ids, tabs,
 * pages, masking of URLs) it records them through.
 *
 * A snapshot is wanted (want()) by a tab's top-frame agent once its page
 * has settled after a load, a route change or an action that changed what
 * it shows, by Snapshot now (`manual`) and by Stop (`stop`); with
 * screenshots and no snapshots, such a want takes a screenshot alone. It is taken at
 * most once a tab every SNAPSHOT_LIMITS.gapMs, twice as long after each
 * snapshot of the document that was cut short; one wanted sooner waits for
 * its time, and one wanted meanwhile takes its place, the one it replaced
 * recorded as `skipped: 'rate'`. Snapshot now and Stop do not wait. A
 * document cut short twice is snapshotted only at its load and by Snapshot
 * now. Past SNAPSHOT_LIMITS.perCapture, one of a tab is said to be skipped
 * (`cap`) at most once a minute.
 *
 * A screenshot is taken after each top-frame snapshot, or with snapshots
 * off after each top-frame outline (shot()), of a tab that is shown: the
 * active tab of a window that is not minimised, whose page is visible. At
 * most one a tab every SCREENSHOT_LIMITS.gapMs, and
 * SCREENSHOT_LIMITS.perCapture a capture; one not taken is recorded with
 * why (`hidden`, `rate`, `timeout`, `cap`).
 *
 * `deps` (the Chrome side, see background.js):
 *   survey(tabId)                          every frame's report, or []
 *   serialize(tabId, frame, request)       a frame's results ({ results }), or null
 *   done(tabId, frame, nonce, digests)     tell a frame's agent the digests of its parts
 *   shown(tabId)                           whether the tab is active in a window that is not minimised
 *   screenshot(tabId)                      { data, w, h } (base64 WebP) or { skipped }
 *   hash(bytes)                            a digest
 *   fits(blob)                             whether a blob fits one upload
 *   blobRoom()                             what one upload carries of a text blob, as jsonStringBytes() counts it
 *   room()                                 the bytes the local queue has left
 *   maskText(text)                         a document's text with the values of credential fields masked
 *   frameUrl(url)                          whether a frame at `url` may be named: not excluded, nor the server's
 *   filed()                                settles once the requests under way are filed, or soon after
 */
export class SnapshotRecorder {
  constructor({ page, assets, snapshots = false, screenshots = false, cacheKey = '', mask = true, ignore = [], deps, limits = SNAPSHOT_LIMITS, shots = SCREENSHOT_LIMITS, now = () => Date.now(), nonce = newNonce }) {
    Object.assign(this, { page, assets, cacheKey, mask, ignore, deps, limits, shots, now, nonce });
    this.snapshots = Boolean(snapshots);
    this.screenshots = Boolean(screenshots);
    /** Snapshots and screenshots recorded, for their caps, which a resumed capture counts on from. */
    this.counts = { snapshots: 0, screenshots: 0 };
    /** Per tab: { last, shotAt, wanted, timer, chain, document, cut, skippedAt }. */
    this.tabs = new Map();
    this.work = new Set();
    this.closed = false;
    /** The tabs whose Stop snapshot was recorded (see final()). */
    this.stopped = new Set();
  }

  tab(tabId) {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = { last: -Infinity, shotAt: -Infinity, wanted: null, timer: null, chain: Promise.resolve(), document: null, cut: 0, skippedAt: -Infinity, shotSkippedAt: -Infinity };
      this.tabs.set(tabId, tab);
    }
    // A new document of the tab is snapshotted at the first pace again.
    const document = this.page.tabs.get(tabId)?.document ?? 0;
    if (tab.document !== document) {
      tab.document = document;
      tab.cut = 0;
    }
    return tab;
  }

  /** Whether `tabId` is a tab whose page the capture records page activity of. */
  records(tabId) {
    return !this.closed && this.page.recorded.has(tabId) && this.page.recordable(this.page.tabs.get(tabId)?.url);
  }

  /**
   * Whether tab `tabId` still shows the document it showed when `document`
   * (its number then) was read, and the capture records it: a tab that
   * loaded another page while its snapshot or screenshot was under way has
   * none of the new page recorded, nor the old page's filed under it.
   */
  stillAt(tabId, document) {
    const tab = this.page.tabs.get(tabId);
    return this.page.recorded.has(tabId) && this.page.recordable(tab?.url) && (tab?.document ?? 0) === document;
  }

  /** The time a tab's next snapshot may come at: twice as long after each of the document's cut short. */
  gap(tab) {
    return this.limits.gapMs * 2 ** Math.min(tab.cut, 4);
  }

  /**
   * A snapshot wanted of tab `tabId`: { reason, of, at, visible }, `of` the
   * event it follows. Resolves once it is taken or put off; see the class.
   */
  want(tabId, { reason, of, at, visible = true } = {}) {
    if (!SNAPSHOT_REASONS.includes(reason) || !this.records(tabId)) return Promise.resolve(null);
    // With screenshots and no snapshots, what a snapshot would follow takes a screenshot alone.
    if (!this.snapshots) return this.screenshots ? this.shot(tabId, { reason, of, visible, at }) : Promise.resolve(null);
    const tab = this.tab(tabId);
    if (tab.cut >= this.limits.truncations && !AFTER_TRUNCATIONS.has(reason)) return Promise.resolve(null);
    const want = { reason, of, at: typeof at === 'number' ? at : this.now(), visible };
    if (this.counts.snapshots >= this.limits.perCapture) return Promise.resolve(this.capped(tabId, tab, want));
    const now = this.now();
    if (reason === 'manual' || reason === 'stop' || now - tab.last >= this.gap(tab)) {
      if (tab.wanted) this.skipped(tabId, tab.wanted, 'rate');
      tab.wanted = null;
      clearTimeout(tab.timer);
      tab.timer = null;
      return this.queue(tabId, tab, want);
    }
    if (tab.wanted) this.skipped(tabId, tab.wanted, 'rate');
    tab.wanted = want;
    if (!tab.timer) {
      tab.timer = setTimeout(() => {
        tab.timer = null;
        const next = tab.wanted;
        tab.wanted = null;
        if (next && this.records(tabId)) this.queue(tabId, tab, next);
      }, Math.max(0, tab.last + this.gap(tab) - now));
    }
    return Promise.resolve(null);
  }

  /** Run `want` after what the tab has under way: one snapshot of a tab at a time. */
  queue(tabId, tab, want) {
    tab.last = this.now();
    const run = tab.chain.then(() => this.take(tabId, tab, want));
    tab.chain = run.catch(() => {});
    this.work.add(run);
    run.finally(() => this.work.delete(run)).catch(() => {});
    return run.catch((err) => {
      console.warn('[har] snapshot', String(err));
      return null;
    });
  }

  /** A snapshot not taken: recorded with why, as an event of no detail. Past the cap, not even that, nor once recording stopped. */
  skipped(tabId, want, why) {
    if (this.closed || (this.counts.snapshots >= this.limits.perCapture && why !== 'cap')) return null;
    return this.notTaken(tabId, want, why);
  }

  notTaken(tabId, want, why) {
    return this.page.emit({ kind: 'snapshot', t: want.at, tab: tabId, top: true, url: this.page.url(this.page.tabs.get(tabId)?.url), page: this.page.page(tabId), reason: want.reason, of: want.of, skipped: why });
  }

  capped(tabId, tab, want) {
    if (want.at - tab.skippedAt < this.limits.skippedMs) return null;
    tab.skippedAt = want.at;
    return this.skipped(tabId, want, 'cap');
  }

  /** Take a snapshot of tab `tabId` now, and its screenshot. Resolves to the snapshot event, or null. */
  async take(tabId, tab, want) {
    if (!this.records(tabId)) return null;
    const document = this.page.tabs.get(tabId)?.document ?? 0;
    if ((await this.deps.room()) <= 0) return this.skipped(tabId, want, 'queue-full');
    const survey = await this.deps.survey(tabId);
    const chosen = selectFrames(survey, { max: this.limits.frames, minW: this.limits.frameW, minH: this.limits.frameH });
    const top = chosen[0];
    const topReport = (survey ?? []).find((f) => f?.top === true);
    // The page the survey found must be one the capture records, of the document the tab showed.
    if (!top || topReport?.prerendering || !this.page.recordable(topReport?.url) || !this.stillAt(tabId, document)) return null;
    const nonce = this.nonce();
    // What one upload carries of a document: the walk stops there, as at its own budget.
    const room = Number(this.deps.blobRoom?.());
    const pageRef = this.page.page(tabId);
    // Where a redirect served the page's stylesheets from, which the page cannot know.
    const moved = pageRef ? this.assets.movedSheets(pageRef, { max: this.limits.movedSheets, hops: this.limits.redirects }) : {};
    const request = {
      nonce,
      cacheKey: this.cacheKey,
      mask: this.mask,
      ignore: this.ignore,
      canvasPixels: Math.floor(this.limits.canvasPixels / chosen.length),
      ...(Number.isSafeInteger(room) && room > 0 ? { chars: room } : {}),
      ...(Object.keys(moved).length ? { moved } : {}),
    };
    // Each frame serializes itself; the top frame's is waited for, the others' at most waitMs once it is in.
    const replies = chosen.map((frame) => this.deps.serialize(tabId, frame, { ...request, adopt: frame.adopt }).catch(() => null));
    const topReply = await replies[0];
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeout(resolve, this.limits.waitMs, null);
    });
    const others = await Promise.all(replies.slice(1).map((reply) => Promise.race([reply, late])));
    clearTimeout(timer);
    if (this.closed) return null;
    const results = [];
    for (const [i, reply] of [topReply, ...others].entries()) {
      for (const result of Array.isArray(reply?.results) ? reply.results : []) {
        if (!isObject(result) || typeof result.html !== 'string' || !Array.isArray(result.path)) continue;
        // A frame says its own path; it must be where it was chosen, or under the frame that took it in.
        const at = chosen[i].path;
        const own = keyOf(result.path) === keyOf(at);
        const adopted = result.path.length === at.length + 1 && keyOf(result.path.slice(0, -1)) === keyOf(at) && chosen[i].adopt.includes(result.path.at(-1));
        if (own || adopted) results.push(result);
      }
    }
    const topResult = results.find((r) => r.path.length === 0);
    if (!this.stillAt(tabId, document) || (topResult && !this.page.recordable(topResult.url))) return null;
    if (!topResult) return this.skipped(tabId, want, 'timeout');
    const stitched = await stitch(results, { nonce, hash: this.deps.hash, fits: this.deps.fits, maskText: this.deps.maskText, frameUrl: this.deps.frameUrl, room: Number.isSafeInteger(room) && room > 0 ? room : Infinity });
    if (!stitched) {
      // Too large even cut: its document's next snapshot waits twice as long, as for one cut short.
      tab.cut += 1;
      return this.skipped(tabId, want, 'too-large');
    }
    const urls = [...new Set(results.flatMap((r) => (Array.isArray(r.urls) ? r.urls.filter((u) => typeof u === 'string') : [])))];
    // What the page loaded and is still being filed is in the assets map before it is read.
    await this.deps.filed?.();
    const { resources, missing } = resourceMap(urls, this.assets, { pageUrls: pageRef ? this.assets.pageUrls(pageRef) : [], max: this.limits.resources, hops: this.limits.redirects });
    const truncated = ['elements', 'bytes', 'time'].includes(topResult.truncated)
      ? topResult.truncated
      : stitched.cut
        ? 'bytes'
        : results.find((r) => ['elements', 'bytes', 'time'].includes(r.truncated))?.truncated;
    const viewport = viewportOf(topResult.viewport);
    const fields = {
      kind: 'snapshot',
      t: want.at,
      tab: tabId,
      frame: this.page.tabs.get(tabId)?.mainFrame ?? undefined,
      top: true,
      url: this.page.url(this.page.tabs.get(tabId)?.url ?? topResult.url),
      page: pageRef ?? undefined,
      reason: want.reason,
      of: want.of,
      title: typeof topResult.title === 'string' ? this.page.title(topResult.title) : undefined,
      nodes: results.reduce((n, r) => n + (Number.isSafeInteger(r.nodes) ? r.nodes : 0), 0),
      bytes: stitched.doc._blob.bytes + stitched.frames.reduce((n, f) => n + f.doc._blob.bytes, 0),
      ms: typeof topResult.ms === 'number' && Number.isFinite(topResult.ms) ? Math.round(topResult.ms * 10) / 10 : undefined,
      missing: missing || undefined,
      truncated,
      detail: {
        format: 'snapshot/1',
        viewport,
        doc: stitched.doc,
        ...(stitched.frames.length ? { frames: stitched.frames.map((f) => ({ path: f.path, ...(f.url ? { url: this.page.url(f.url) } : {}), doc: f.doc })) } : {}),
        ...(stitched.parts.length ? { parts: stitched.parts } : {}),
        resources,
      },
    };
    fitSnapshot(fields, this.page.boot, this.page.counter);
    // Stop gave up on it meanwhile (see final()), and said so.
    if (this.closed || !this.stillAt(tabId, document)) return null;
    if (bytesOf({ id: `${this.page.boot}.${this.page.counter + 1}`, ...fields }) > SNAPSHOT_MAX_BYTES) return this.skipped(tabId, want, 'too-large');
    if (this.counts.snapshots >= this.limits.perCapture) return this.capped(tabId, tab, want);
    // The agents' sheet caches name the parts by their digests once they are
    // stored: a later snapshot then refers to them and sends none. One whose
    // write failed left nothing to name, and the agents send its sheets again.
    const event = this.page.emit(fields, stitched.blobs, () => {
      for (const frame of chosen) this.deps.done(tabId, frame, nonce, stitched.digests);
    });
    if (!event) return null;
    if (want.reason === 'stop') this.stopped.add(tabId);
    this.counts.snapshots += 1;
    if (truncated) tab.cut += 1;
    if (this.screenshots) await this.shot(tabId, { reason: want.reason, of: want.of, visible: topReport?.visible !== false && want.visible !== false, at: want.at });
    return event;
  }

  /**
   * A screenshot of tab `tabId`, after its top frame's snapshot or, with
   * snapshots off, its outline: { reason, of, visible, at }. Resolves to the
   * screenshot event, or null.
   */
  async shot(tabId, { reason, of, visible = true, at } = {}) {
    if (!this.screenshots || !this.records(tabId)) return null;
    const document = this.page.tabs.get(tabId)?.document ?? 0;
    const tab = this.tab(tabId);
    const t = typeof at === 'number' ? at : this.now();
    const base = { kind: 'screenshot', t, tab: tabId, top: true, url: this.page.url(this.page.tabs.get(tabId)?.url), page: this.page.page(tabId), reason, of };
    if (this.counts.screenshots >= this.shots.perCapture) {
      if (t - tab.shotSkippedAt < this.limits.skippedMs) return null;
      tab.shotSkippedAt = t;
      return this.page.emit({ ...base, skipped: 'cap' });
    }
    const now = this.now();
    if (now - tab.shotAt < this.shots.gapMs && reason !== 'manual' && reason !== 'stop') return this.page.emit({ ...base, skipped: 'rate' });
    if (!visible || !(await this.deps.shown(tabId))) return this.page.emit({ ...base, skipped: 'hidden' });
    if ((await this.deps.room()) <= 0) return this.page.emit({ ...base, skipped: 'queue-full' });
    tab.shotAt = now;
    const got = await this.deps.screenshot(tabId);
    // What a tab that loaded another page meanwhile showed is not kept, nor
    // one Stop gave up on (see final()).
    if (this.closed || !this.stillAt(tabId, document)) return null;
    if (!got || got.skipped || typeof got.data !== 'string' || !got.data) return this.page.emit({ ...base, skipped: got?.skipped === 'hidden' ? 'hidden' : 'timeout' });
    const bytes = base64ToBytes(got.data);
    const digest = await this.deps.hash(bytes);
    const blob = { digest, bytes: bytes.length, encoding: 'base64', payload: got.data, have: false };
    if (!this.deps.fits(blob)) return this.page.emit({ ...base, skipped: 'too-large' });
    const event = this.page.emit(
      { ...base, w: Number.isSafeInteger(got.w) ? got.w : undefined, h: Number.isSafeInteger(got.h) ? got.h : undefined, detail: { image: { mimeType: 'image/webp', encoding: 'base64', _blob: { digest, bytes: bytes.length } } } },
      [blob],
    );
    if (event) this.counts.screenshots += 1;
    return event;
  }

  /**
   * Stop's snapshots: one of each tab of `tabIds` as it is now (with
   * screenshots and no snapshots, a screenshot), waited for at most `ms`;
   * then recording stops (close()). One not done by then is recorded as not
   * taken, `skipped: 'timeout'`, a snapshot or, after its snapshot, its
   * screenshot, and nothing of it is recorded later: the page recorder
   * stops taking events soon after, and a snapshot lost then would say
   * nothing at all.
   */
  async final(tabIds, ms) {
    const at = this.now();
    const pending = new Set(tabIds);
    const runs = tabIds.map((tabId) =>
      this.want(tabId, { reason: 'stop', at })
        .catch(() => null)
        .finally(() => pending.delete(tabId)),
    );
    let timer;
    await Promise.race([Promise.all(runs), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
    this.close();
    const want = { reason: 'stop', at };
    for (const tabId of pending) {
      if (this.snapshots && !this.stopped.has(tabId)) {
        if (this.counts.snapshots < this.limits.perCapture) this.notTaken(tabId, want, 'timeout');
      } else if (this.screenshots && this.counts.screenshots < this.shots.perCapture) {
        this.page.emit({ kind: 'screenshot', t: at, tab: tabId, top: true, url: this.page.url(this.page.tabs.get(tabId)?.url), page: this.page.page(tabId), reason: 'stop', skipped: 'timeout' });
      }
    }
  }

  /** Resolves once every snapshot and screenshot under way is done. */
  async settled() {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  /** Recording stops: what is waiting for its time is dropped, nothing is wanted after, and what is under way records nothing. */
  close() {
    this.closed = true;
    for (const tab of this.tabs.values()) {
      clearTimeout(tab.timer);
      tab.timer = null;
      tab.wanted = null;
    }
  }
}

/** A viewport as an agent reports it, read member by member. */
function viewportOf(raw) {
  const out = {};
  if (!isObject(raw)) return out;
  for (const key of ['w', 'h', 'x', 'y']) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && Math.abs(n) <= 1e7) out[key] = Math.round(n);
  }
  const dpr = Number(raw.dpr);
  if (Number.isFinite(dpr) && dpr > 0 && dpr <= 16) out.dpr = Math.round(dpr * 100) / 100;
  return out;
}

/**
 * A snapshot event cut down, in place, to SNAPSHOT_MAX_BYTES with the id it
 * will get: the last resources go first, each counted as missing, as the
 * snapshot no longer names its body. A snapshot's documents and parts are
 * never cut: they are what it is.
 */
export function fitSnapshot(event, boot = 'xxxxxx', counter = 0, max = SNAPSHOT_MAX_BYTES) {
  const size = () => bytesOf({ id: `${boot}.${counter + 1}`, ...event });
  let over = size() - max;
  if (over <= 0) return event;
  const list = event.detail?.resources ?? [];
  let cut = 0;
  while (list.length && over > 0) {
    over -= bytesOf(list.pop()) + 1;
    cut += 1;
  }
  event.missing = (event.missing ?? 0) + cut;
  // The count can have grown by a digit: measured once more.
  while (list.length && size() > max) {
    list.pop();
    event.missing += 1;
  }
  return event;
}
