// The commands that write what a page looked like: snapshot, a snapshot
// event as a folder that opens from disk (cli/lib/snapshot-folder.mjs), and
// screenshot, a screenshot event as its WebP file. They need a server with
// the events and blobs features, and say so on one without them. Every blob
// read is checked against its digest before it is written.

import { createHash } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { fail, fetchIdle, jsonOf, withProject } from '../lib/client.mjs';
import { clock, idsOf, printable } from '../lib/events.mjs';
import { fmtBytes } from '../lib/format.mjs';
import { policyLine } from '../lib/policy.mjs';
import { buildSnapshotFolder } from '../lib/snapshot-folder.mjs';
import { parseRef } from '../timeline.mjs';
import { cacheOf, rulesOf } from './reports.mjs';
import { createReader } from '../inventory/reader.mjs';

/** Stop unless the server keeps page activity and blobs, and serves blobs: what a snapshot and a screenshot are read from. */
async function requireBlobs(client) {
  await client.requireEvents();
  const caps = await client.capabilities();
  if (Array.isArray(caps?.features) && caps.features.includes('blobs') && Array.isArray(caps.views) && caps.views.includes('blob')) return;
  fail('this server does not store snapshots or screenshots (no "blobs" feature)');
}

/** `kind` as an article and a word, for a message. */
const named = (kind) => (kind === 'snapshot' ? 'a snapshot' : 'a screenshot');

/**
 * The event of `kind` (snapshot or screenshot) that `ref` names in capture
 * `id`: one of that kind, or the nearest one taken, in the same tab, at or
 * after an event or a request. Resolves to { row, rows, ids, project }.
 */
async function pick(client, id, ref, kind) {
  const at = parseRef(ref);
  if (!at || at.i !== undefined) fail(`${kind} takes ${named(kind)}, an event or a request of the capture, as e33 or r618`);
  const project = await client.projectOf(id);
  const path = withProject(id, project, '&view=events');
  const rows = (await jsonOf(await client.api(path), path)).events;
  const list = Array.isArray(rows) ? rows : [];
  const ids = idsOf(list);
  const byN = new Map(list.filter((row) => Number.isSafeInteger(row?.n)).map((row) => [row.n, row]));
  let moment;
  let tab;
  if (at.kind === 'e') {
    const row = byN.get(at.n);
    if (!row) fail(`no e${at.n} in ${id}`);
    if (row.kind === kind) {
      if (typeof row.skipped === 'string') fail(`e${at.n} is ${named(kind)} that was not taken (${printable(row.skipped, 40)})`);
      return { row, rows: list, ids, project };
    }
    moment = row.t;
    tab = row.tab;
  } else {
    const index = await jsonOf(await client.api(withProject(id, project, '&view=index')), 'view=index');
    const row = (index.entries ?? []).find((entry) => entry?.n === at.n);
    if (!row) fail(`no r${at.n} in ${id}`);
    moment = Date.parse(row.at);
    tab = row.tab;
  }
  const taken = list
    .filter((row) => row?.kind === kind && typeof row.skipped !== 'string' && row.top !== false && typeof row.t === 'number' && row.t >= moment && (tab == null || row.tab === tab))
    .sort((a, b) => a.t - b.t || a.n - b.n);
  if (!taken.length) {
    if (!list.some((row) => row?.kind === kind)) {
      const index = await jsonOf(await client.api(withProject(id, project, '&view=index')), 'view=index');
      fail(`${kind}s not recorded (policy: ${policyLine(index.capture)})`);
    }
    fail(`no ${kind} at or after ${ref}${tab != null ? ` in tab ${tab}` : ''} in ${id}`);
  }
  return { row: taken[0], rows: list, ids, project };
}

/** A blob of the capture's project, its bytes checked against its digest; null when the server lacks it. */
export function blobReader(client, id, project) {
  return async (digest) => {
    const path = withProject(id, project, `&view=blob&digest=${encodeURIComponent(digest)}`);
    const res = await fetchIdle(`${client.base}${path}`, { headers: client.auth }, { what: path });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) fail(`${res.status} reading the blob ${digest}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) fail(`the server's blob ${digest} is not what its digest says`);
    return bytes;
  };
}

/** The whole event a row is, as view=event gives it. */
export async function eventOf(client, id, project, row) {
  const path = withProject(id, project, `&view=event&n=${row.n}`);
  return (await jsonOf(await client.api(path), path)).event;
}

/** What `row` followed, as `after e31`, or nothing. */
const after = (row, ids) => {
  const of = typeof row.of === 'string' ? ids.get(row.of) : undefined;
  return of != null ? `, after e${of}` : '';
};

/**
 * The bodies other captures of the project stored for `urls`, through the
 * reports' cache (cli/inventory): their newest first. Read only for a
 * snapshot that names what its own capture did not store.
 */
function fallbackOf({ client, flag }, id, project) {
  return async (urls) => {
    const reader = createReader({ client, cache: cacheOf(client), rules: rulesOf(flag) });
    const rows = (await reader.listing(project)).filter((row) => row.id !== id).sort((a, b) => (a.id < b.id ? 1 : -1));
    const wanted = new Set(urls);
    const found = new Map();
    for (const capture of await reader.readCaptures(project, rows)) {
      for (const digest of capture.digests ?? []) {
        for (const [url, hit] of Object.entries(digest?.assets ?? {})) {
          if (wanted.has(url) && !found.has(url)) found.set(url, { ...hit, capture: capture.id });
        }
      }
    }
    return found;
  };
}

/** Whether `dir` is a directory with something in it. */
async function holdsFiles(dir) {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

export async function snapshot(ctx, id, ref) {
  const { client, flag } = ctx;
  if (!id || !ref) fail('snapshot takes the id of a capture and a snapshot, an event or a request, as e33');
  const urls = flag('urls', 'folder');
  if (!['folder', 'original'].includes(urls)) fail('--urls takes folder or original');
  await requireBlobs(client);
  const { row, project } = await pick(client, id, ref, 'snapshot');
  const event = await eventOf(client, id, project, row);
  const out = resolve(flag('out') ?? `${id}-e${row.n}`);
  if (await holdsFiles(out)) fail(`${out} is not empty; --out names a new directory`);
  const folder = await buildSnapshotFolder(event, { blob: blobReader(client, id, project), fallback: urls === 'folder' ? fallbackOf(ctx, id, project) : null, urls, capture: id });
  for (const file of folder.files) {
    const path = join(out, ...file.path.split('/'));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.bytes);
  }
  const other = [...folder.fromOther].map(([capture, n]) => ` · ${n} from capture ${capture}`).join('');
  const missing = folder.missing.length ? ` · ${folder.missing.length} missing (missing.txt)` : '';
  console.log(
    `wrote ${flag('out') ?? `${id}-e${row.n}`}/ · ${folder.index} (${fmtBytes(folder.bytes)}) · ${folder.frames + 1} frame${folder.frames ? 's' : ''} · ${folder.resources} resources${other}${missing}`,
  );
  console.log(`open ${join(flag('out') ?? `${id}-e${row.n}`, 'index.html')}; scripts were removed when the page was recorded`);
}

export async function screenshot({ client, flag }, id, ref) {
  if (!id || !ref) fail('screenshot takes the id of a capture and a screenshot, an event or a request, as e34');
  await requireBlobs(client);
  const { row, ids, project } = await pick(client, id, ref, 'screenshot');
  const event = await eventOf(client, id, project, row);
  const image = event?.detail?.image;
  const digest = image?._blob?.digest;
  if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) fail(`e${row.n} names no image`);
  const bytes = await blobReader(client, id, project)(digest);
  if (!bytes) fail(`the server lacks the image of e${row.n} (${digest})`);
  const file = flag('out') ?? `${id}-e${row.n}.webp`;
  await writeFile(resolve(file), bytes);
  const size = Number.isSafeInteger(row.w) && Number.isSafeInteger(row.h) ? `${row.w}x${row.h}, ` : '';
  console.log(`wrote ${file} (${size}${fmtBytes(bytes.length)}, ${clock(row.t)}${after(row, ids)})`);
}
