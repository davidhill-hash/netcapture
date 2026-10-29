// `netcapture export --format bundle --out <dir>`: a project's rebuild
// bundle, everything the reports know of it in one folder (design 12.5,
// docs/export.md, Bundle):
//
//   screens/<screen>/screen.json      the screen whole, as `screen --format json` prints it
//   screens/<screen>/endpoints.json   what it called and opened, and what it loaded
//   screens/<screen>/outline.txt      its latest outline, as `netcapture outline` prints it
//   screens/<screen>/snapshot/        its latest snapshot, as `netcapture snapshot` writes it
//   screens/<screen>/screenshot.webp  its latest screenshot
//   openapi-<scheme>_<host>.json      each origin's API, as `export --format openapi` writes it
//   channels.json                     the live channels, as `channels --format json` prints them
//   coverage.json                     coverage, and the resources never stored (--resources)
//   scripts/<host>/<path>             each script the captures stored, by its URL's path
//   styles/<host>/<path>              each stylesheet, the same way
//   assets/<hex>.<ext>                each stylesheet, font, image and media file stored as a blob
//   urls.json                         each file of scripts/, styles/ and assets/, and its URLs
//
// The reports are read as every report reads them, with the cache; then
// what the folders hold is read from the server: events with view=events
// and view=event, blobs with view=blob and bodies kept in their entries
// from the chunk that holds them with view=chunk, each chunk once, or with
// view=entry from a server without chunk views, every blob checked against
// its digest. A screen's
// latest outline, snapshot and screenshot are those of its newest capture
// that recorded one. With `--secrets strip`, the default, the snapshots and
// outlines of a capture not masked as it was recorded, which hold what was
// typed as it was typed, are left out, as a WACZ leaves them out;
// screenshots, which are never masked, are written either way. From a local
// --file, which holds no blob, the bundle has the reports, the scripts and
// stylesheets the HAR holds and the outlines its events hold inline, as a
// download and the extension's Save .har carry them, and no snapshot or
// screenshot.

import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { fail, jsonOf, withProject } from '../lib/client.mjs';
import { idsOf, plain } from '../lib/events.mjs';
import { fmtBytes } from '../lib/format.mjs';
import { outlineLines } from '../lib/outline.mjs';
import { buildSnapshotFolder, extensionOf } from '../lib/snapshot-folder.mjs';
import { buildResourceCoverage } from '../inventory/coverage.mjs';
import { maskedUrl } from '../inventory/mask.mjs';
import { harItems } from '../inventory/har-split.mjs';
import { FORMAT, buildInventory, canonicalJson } from '../inventory/merge.mjs';
import { openApiDocument } from '../inventory/openapi.mjs';
import { screensOf } from './reports.mjs';
import { blobReader, eventOf } from './snapshot.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const counted = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const hash8 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8);

/** A name as a file or a directory of the bundle: letters, digits, `.`, `_`, `-`, `{` and `}`, never `.` or `..`, at most `max` characters. */
function slug(text, max = 100) {
  let out = String(text)
    .replace(/[^A-Za-z0-9._{}-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, max);
  if (!out || /^\.+$/.test(out)) out = '_';
  return out;
}

/** The folder of a screen: its method, host, path and routing, made a name. */
const screenSlug = (s) => slug(`${s.method} ${s.origin.replace(/^[a-z]+:\/\//i, '')}${s.path}${s.routing ? `?${s.routing}` : ''}`, 120);

/**
 * Where a script or a stylesheet at `url` is written: under its host
 * (a port's colon as `_`), each segment of its path made a name, `index`
 * for a path that ends with `/`, and a query or a name made a name of
 * another URL's told apart by a hash of the URL.
 */
function codePath(url) {
  const parsed = new URL(url);
  const segments = parsed.pathname.split('/').slice(1).map((s) => {
    try {
      return slug(decodeURIComponent(s), 80);
    } catch {
      return slug(s, 80);
    }
  });
  if (!segments.length || segments.at(-1) === '_' || parsed.pathname.endsWith('/')) segments[segments.length ? segments.length - 1 : 0] = 'index';
  let name = segments.join('/');
  if (parsed.search) name += `.q${hash8(parsed.search)}`;
  return `${slug(parsed.host, 80)}/${name}`;
}

/**
 * Where each of `items`, the scripts and stylesheets in the order of their
 * URLs, is written: a Map of each to its path, by its URL (codePath()).
 * A path that is also a directory of another's, as /js is of /js/app.js
 * and a of a/index, or that another URL's path already is once made a
 * name and set in one case, as a file system that ignores case sees it,
 * is written beside it as `<path>.~` and 8 hex digits of a hash of its
 * URL, which no URL's path makes (slug() writes ~ as _): no file is ever
 * a directory too, whatever order they come in.
 */
function codePaths(items) {
  const base = (item) => `${item.type === 'stylesheet' ? 'styles' : 'scripts'}/${codePath(item.url)}`;
  const dirs = new Set();
  for (const item of items) {
    const parts = base(item).toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const taken = new Set();
  const out = new Map();
  for (const item of items) {
    let path = base(item);
    if (dirs.has(path.toLowerCase()) || taken.has(path.toLowerCase())) path = `${path}.~${hash8(item.url)}`;
    taken.add(path.toLowerCase());
    out.set(item, path);
  }
  return out;
}

/** An event's row, as view=events gives it: the event without its `detail`, `n` its position from 0. */
function rowOf(event, n) {
  if (!isObject(event)) return { n };
  const { detail: _detail, n: _n, seq: _seq, ...rest } = event;
  return { n, ...rest };
}

/** Whether `dir` is a directory with something in it. */
async function holdsFiles(dir) {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

/** `netcapture export [<id>] --format bundle --out <dir>`: see the header. */
export async function exportBundle(ctx, id) {
  const { client, flag } = ctx;
  const out = flag('out');
  if (!out || out === '-') fail('export --format bundle takes --out <dir>, a new directory');
  const root = resolve(out);
  if (await holdsFiles(root)) fail(`${plain(out, 1000)} is not empty; --out names a new directory`);
  const secrets = flag('secrets', 'strip');
  if (!['strip', 'keep'].includes(secrets)) fail('--secrets takes strip or keep');
  const examples = flag('examples', 'none');
  if (!['none', 'masked'].includes(examples)) fail('--examples takes none or masked');
  const file = flag('file');
  const scoped = id ? { ...ctx, flag: (name, fallback = null) => (name === 'capture' ? id : flag(name, fallback)) } : ctx;
  const { inventory, screens, coverage, captures, rules } = await screensOf(scoped);
  if (!screens.length && !inventory.endpoints.length) fail(`${plain(inventory.project, 80)} has no screens and no endpoints to bundle`);
  const project = inventory.project;
  const resources = buildResourceCoverage({ screens, captures, inventory });
  const put = async (path, bytes) => {
    const at = join(root, ...path.split('/'));
    try {
      await mkdir(dirname(at), { recursive: true });
      await writeFile(at, bytes);
    } catch (err) {
      fail(`could not write ${plain(join(out, path), 1000)}: ${plain(err?.code ?? err?.message ?? err, 200)}`);
    }
  };
  const json = (value) => Buffer.from(`${canonicalJson(value)}\n`, 'utf8');
  await mkdir(root, { recursive: true });

  // --- the reports -------------------------------------------------------------------
  const api = buildInventory({ project, captures, rules, types: 'api', origin: flag('origin') || null, version: VERSION });
  const origins = [...new Set(api.inventory.endpoints.map((e) => e.origin))].sort();
  for (const origin of origins) {
    const document = openApiDocument(api.inventory, origin, { examples: examples === 'masked' });
    // By its scheme and host: http:// and https:// of one host are two origins, and two files.
    await put(`openapi-${slug(origin, 120)}.json`, Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8'));
  }
  await put('channels.json', json({ format: FORMAT, project, channels: inventory.channels }));
  await put('coverage.json', json({ format: FORMAT, project, coverage, resources }));

  // --- what the server holds of each capture -------------------------------------------
  const online = file == null;
  const caps = online ? await client.capabilities() : null;
  const views = Array.isArray(caps?.views) ? caps.views : [];
  const features = Array.isArray(caps?.features) ? caps.features : [];
  const hasEvents = online && features.includes('events') && views.includes('events') && views.includes('event');
  const hasBlobs = online && features.includes('blobs') && views.includes('blob');
  const hasChunks = online && views.includes('chunk');
  const byId = new Map(captures.map((c) => [c.id, c]));
  // Whether a capture's events and snapshots go in: with --secrets strip, only one masked as it was recorded.
  const shown = (capture) => secrets === 'keep' || byId.get(capture)?.policy?.maskCredentials === true;
  const rowsOf = new Map();
  const eventRows = async (capture) => {
    if (!rowsOf.has(capture)) {
      const path = withProject(capture, project, '&view=events');
      const rows = (await jsonOf(await client.api(path), path)).events;
      const list = Array.isArray(rows) ? rows : [];
      rowsOf.set(capture, { list, ids: idsOf(list), byN: new Map(list.filter((r) => Number.isSafeInteger(r?.n)).map((r) => [r.n, r])) });
    }
    return rowsOf.get(capture);
  };
  // What another capture of the project stored for a URL a snapshot names, newest first.
  const stored = new Map();
  for (const capture of [...captures].sort((a, b) => (a.id < b.id ? 1 : -1))) {
    for (const digest of capture.digests ?? []) {
      for (const [url, hit] of Object.entries(digest?.assets ?? {})) if (!stored.has(url) && DIGEST.test(String(hit?.digest))) stored.set(url, { ...hit, capture: capture.id });
    }
  }
  const fallback = async (urls) => new Map(urls.filter((url) => stored.has(url)).map((url) => [url, stored.get(url)]));
  const latestOf = (s, kind) =>
    (s.latest ?? [])
      .filter((l) => l.kind === kind && /^e\d+$/.test(l.ref))
      .sort((a, b) => (a.capture < b.capture ? 1 : a.capture > b.capture ? -1 : 0));

  // --- which scripts, styles and assets, and where each goes ---------------------------------
  // Each URL once, from its newest capture: a blob, or a body kept in its
  // entry, with where that entry is: its n, its chunk's seq and its place
  // in that chunk, so that a chunk is read once for all it holds.
  const code = new Map();
  const assets = new Map();
  for (const capture of [...captures].sort((a, b) => (a.id < b.id ? 1 : -1))) {
    let offset = 0;
    for (const [k, digest] of (capture.digests ?? []).entries()) {
      const seq = capture.seqs?.[k];
      for (const [url, hit] of Object.entries(digest?.assets ?? {})) {
        if (!DIGEST.test(String(hit?.digest))) continue;
        if (hit.type === 'script' || hit.type === 'stylesheet' || /css|javascript/i.test(String(hit.mimeType))) {
          if (!code.has(url)) code.set(url, { url, type: hit.type ?? (/css/i.test(String(hit.mimeType)) ? 'stylesheet' : 'script'), blob: hit.digest, bytes: hit.bytes, capture: capture.id });
        }
        if (hit.type !== 'script' && !/javascript/i.test(String(hit.mimeType))) {
          const at = `assets/${hit.digest.slice(7)}.${extensionOf(hit.mimeType)}`;
          const was = assets.get(at);
          if (was) was.urls.add(url);
          else assets.set(at, { digest: hit.digest, bytes: hit.bytes, mimeType: hit.mimeType, urls: new Set([url]), capture: capture.id });
        }
      }
      for (const [url, state] of Object.entries(digest?.fetched ?? {})) {
        if (state?.s === 'stored' && (state.t === 'script' || state.t === 'stylesheet') && Number.isSafeInteger(state.n) && !code.has(url)) {
          code.set(url, { url, type: state.t, n: state.n, seq: Number.isSafeInteger(seq) && seq > 0 ? seq : null, at: state.n - offset, capture: capture.id });
        }
      }
      offset += Number.isSafeInteger(digest?.entries) ? digest.entries : 0;
    }
  }
  const urls = {};
  const files = { scripts: 0, styles: 0, assets: 0, bytes: 0 };
  const items = [...code.values()].sort((a, b) => (a.url < b.url ? -1 : 1));
  const pathOf = codePaths(items);
  // What each path holds once written: a body written again, as a local HAR's later fetch of a URL, replaces it.
  const lengths = new Map();
  const writeCode = async (item, bytes) => {
    const path = pathOf.get(item);
    await put(path, Buffer.from(bytes));
    if (!lengths.has(path)) files[item.type === 'stylesheet' ? 'styles' : 'scripts'] += 1;
    lengths.set(path, bytes.length);
    urls[path] = { url: item.url, capture: item.capture };
  };
  const bodyOf = (entry) => {
    const content = entry?.response?.content;
    if (!isObject(content) || typeof content.text !== 'string') return null;
    return content.encoding === 'base64' ? Buffer.from(content.text, 'base64') : Buffer.from(content.text, 'utf8');
  };

  // --- from --file: its scripts and stylesheets, and its events --------------------------
  // One pass over the HAR. Each body of those URLs is written as it is read,
  // a later one of a URL over an earlier, so that only the entry being read
  // is held: a download's blobs are put back as text. An asset is found by
  // its URL as recorded, a body kept in its entry by its URL masked, as the
  // digests key them. Its events (`log._events`) are kept as view=events
  // and view=event give them: every event's row, the event without its
  // detail, by its position from 0, and whole only the outlines the
  // screens' folders print, with those they say they are the same as
  // (`detail.same`), read in a second pass when there are any.
  let local = null;
  if (!online) {
    const wanted = new Set();
    for (const s of screens) {
      const latest = latestOf(s, 'outline').find((l) => shown(l.capture));
      if (latest) wanted.add(Number(latest.ref.slice(1)));
    }
    local = { list: [], ids: new Map(), byN: new Map(), held: new Map() };
    const pass = async (keep, first) => {
      let n = 0;
      for await (const it of harItems(createReadStream(file))) {
        if (it.kind === 'event') {
          const at = n++;
          if (first) local.list.push(rowOf(it.value, at));
          if (keep.has(at)) local.held.set(at, it.value);
          continue;
        }
        if (!first || it.kind !== 'entry' || typeof it.value?.request?.url !== 'string') continue;
        const url = it.value.request.url.split('#')[0];
        const item = code.get(url) ?? code.get(maskedUrl(url));
        const bytes = item ? bodyOf(it.value) : null;
        if (bytes) await writeCode(item, bytes);
      }
    };
    await pass(wanted, true);
    local.ids = idsOf(local.list);
    local.byN = new Map(local.list.map((r) => [r.n, r]));
    const same = new Set();
    for (const event of local.held.values()) {
      const to = typeof event?.detail?.same === 'string' ? local.ids.get(event.detail.same) : undefined;
      if (to !== undefined && !local.held.has(to)) same.add(to);
    }
    if (same.size) await pass(same, false);
  }

  // --- a folder a screen --------------------------------------------------------------
  const done = { screens: 0, snapshots: 0, screenshots: 0, outlines: 0, left: 0 };
  const taken = new Set();
  for (const s of screens) {
    let name = screenSlug(s);
    while (taken.has(name.toLowerCase())) name = `${screenSlug(s).slice(0, 110)}-${hash8(`${name}${taken.size}`)}`;
    taken.add(name.toLowerCase());
    const dir = `screens/${name}`;
    await put(`${dir}/screen.json`, json({ format: FORMAT, project, screen: s }));
    await put(`${dir}/endpoints.json`, json({ format: FORMAT, project, screen: { method: s.method, origin: s.origin, path: s.path, routing: s.routing }, endpoints: s.endpoints, channels: s.channels, resources: s.resources }));
    done.screens += 1;
    if (!hasEvents && !local) continue;
    // The newest capture's outline, snapshot and screenshot that may go in: from --file, its outline.
    for (const kind of local ? ['outline'] : ['outline', 'snapshot', 'screenshot']) {
      const all = latestOf(s, kind);
      const latest = all.find((l) => kind === 'screenshot' || shown(l.capture));
      // A newer one of a capture not masked as it was recorded, left out.
      if (all.length && all[0] !== latest) done.left += 1;
      if (!latest) continue;
      const n = Number(latest.ref.slice(1));
      const { ids, byN } = local ?? (await eventRows(latest.capture));
      const row = byN.get(n);
      if (!row) continue;
      const read = async (r) => (local ? (local.held.get(r.n) ?? null) : await eventOf(client, latest.capture, project, r));
      const event = await read(row);
      if (kind === 'outline') {
        const same = typeof event?.detail?.same === 'string' ? (ids.get(event.detail.same) ?? null) : null;
        const shownEvent = same !== null ? await read(byN.get(same) ?? { n: same }) : event;
        const of = typeof row.of === 'string' ? (byN.get(ids.get(row.of)) ?? null) : null;
        await put(`${dir}/outline.txt`, Buffer.from(`${outlineLines(row, { event: shownEvent, same, ofRow: of, ids }).join('\n')}\n`, 'utf8'));
        done.outlines += 1;
      } else if (kind === 'snapshot' && hasBlobs) {
        try {
          const folder = await buildSnapshotFolder(event, { blob: blobReader(client, latest.capture, project), fallback, urls: 'folder', capture: latest.capture });
          for (const f of folder.files) await put(`${dir}/snapshot/${f.path}`, Buffer.from(f.bytes));
          done.snapshots += 1;
        } catch (err) {
          if (!/lacks the snapshot's document|names no document|not a snapshot/.test(String(err?.message))) throw err;
        }
      } else if (kind === 'screenshot' && hasBlobs) {
        const digest = event?.detail?.image?._blob?.digest;
        if (typeof digest !== 'string' || !DIGEST.test(digest)) continue;
        const bytes = await blobReader(client, latest.capture, project)(digest);
        if (!bytes) continue;
        await put(`${dir}/screenshot.webp`, Buffer.from(bytes));
        done.screenshots += 1;
      }
    }
  }

  // --- from the server: scripts, styles and assets ----------------------------------------
  if (online) {
    // A body kept in its entry is read from its chunk (view=chunk), each
    // chunk once for every body it holds; view=entry, which reads a
    // capture's chunks from its first up to the entry's, only from a server
    // without chunk views, or for an entry not where its digest said.
    const bySeq = new Map();
    const one = async (item) => (item.blob ? (hasBlobs ? await blobReader(client, item.capture, project)(item.blob) : null) : bodyOf(await client.entry(item.capture, project, item.n)));
    for (const item of items) {
      if (!item.blob && hasChunks && item.seq !== null) {
        const key = JSON.stringify([item.capture, item.seq]);
        if (!bySeq.has(key)) bySeq.set(key, []);
        bySeq.get(key).push(item);
        continue;
      }
      const bytes = await one(item);
      if (bytes) await writeCode(item, bytes);
    }
    for (const list of bySeq.values()) {
      const { capture, seq } = list[0];
      const path = withProject(capture, project, `&view=chunk&seq=${seq}`);
      const entries = (await jsonOf(await client.api(path), path)).entries;
      for (const item of list) {
        const entry = Array.isArray(entries) ? entries[item.at] : undefined;
        const url = typeof entry?.request?.url === 'string' ? maskedUrl(entry.request.url.split('#')[0]) : null;
        const content = entry?.response?.content;
        let bytes = null;
        if (url !== item.url) bytes = await one(item);
        else if (typeof content?.text === 'string') bytes = bodyOf(entry);
        // A body the chunk view gives as a blob reference, as a server with blobs does.
        else if (hasBlobs && isObject(content?._blob) && DIGEST.test(String(content._blob.digest))) bytes = await blobReader(client, capture, project)(content._blob.digest);
        if (bytes) await writeCode(item, bytes);
      }
    }
    if (hasBlobs) {
      for (const [path, asset] of [...assets].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const bytes = await blobReader(client, asset.capture, project)(asset.digest);
        if (!bytes) continue;
        await put(path, Buffer.from(bytes));
        urls[path] = { urls: [...asset.urls].sort(), mimeType: asset.mimeType, capture: asset.capture };
        files.assets += 1;
        lengths.set(path, bytes.length);
      }
    }
  }
  files.bytes = [...lengths.values()].reduce((n, b) => n + b, 0);
  await put('urls.json', json(urls));

  const assetBytes = Object.entries(urls).filter(([p]) => p.startsWith('assets/')).reduce((n, [p]) => n + (assets.get(p)?.bytes ?? 0), 0);
  const top = [counted(done.screens, 'screen'), counted(origins.length, 'OpenAPI document'), counted(inventory.channels.length, 'channel'), `${counted(files.assets, 'asset')} (${fmtBytes(assetBytes)})`, 'coverage.json'];
  console.log(`wrote ${plain(out, 1000)}/ · ${top.join(' · ')}`);
  const shots = [counted(done.snapshots, 'snapshot'), counted(done.screenshots, 'screenshot'), counted(done.outlines, 'outline')];
  console.log(`  screens    ${counted(done.screens, 'folder')}: ${shots.join(', ')}`);
  console.log(`  files      ${counted(files.scripts, 'script')}, ${counted(files.styles, 'stylesheet')}, ${counted(files.assets, 'asset')} (${fmtBytes(files.bytes)}) → urls.json`);
  const notes = [];
  if (!online) notes.push('from a local HAR: no snapshot, screenshot or blob, which a server serves');
  else if (!hasEvents) notes.push('the server keeps no page activity (no "events" feature): no outline, snapshot or screenshot');
  else if (!hasBlobs) notes.push('the server serves no blobs (no "blobs" feature): no snapshot, screenshot or asset');
  if (done.left) notes.push(`${counted(done.left, 'outline or snapshot', 'outlines or snapshots')} of captures recorded with Mask credentials off left out (--secrets keep includes them)`);
  for (const note of notes) console.log(`  note       ${note}`);
}
