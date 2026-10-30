// The blobs feature's report and sweep (docs/protocol.md, Feature `blobs`,
// Reports and sweeps), over any CaptureStore: which blobs of a project the
// refs files of its captures list, and the removal of those that none lists.
// A sweep runs only when it is asked for (DELETE /api/captures?view=blobs);
// deleting a capture never starts one.
//
// A sweep removes nothing while the project is being written. It lists every
// object stored for the project, its captures' and its blobs, reads every
// refs file the listing names, and chooses the blobs none of them lists that
// were uploaded more than the grace it is given before it began, with a grace
// of 0 before it began. Immediately before it removes them, it lists the
// project again, and if anything was stored since it began, by the storage's
// clock, or added or written again between the two listings, it removes
// nothing: the route answers 409. A chunk stores its refs
// file before itself (app/api/ingest), so a chunk stored while the sweep ran,
// one that refers to a blob it chose included, is in the second listing and
// not the first; so is a start, and a blob uploaded or uploaded again. On the
// filesystem, a temporary file the second listing finds, of a write that a
// rename puts in place after the check, counts as a write too. That is
// the write check the design adopts in place of a quiet window
// (docs/design/page-activity-and-full-site.md, section 17): it covers the
// same races with one rule, and costs one listing more.
//
// The second listing lists the blobs first and the captures last, so that
// a refs file written while the blobs are listed is in it. A sweep removes
// at most SWEEP_LIMIT blobs, the oldest it chose, and says when it chose
// more, for the client to sweep again: the next makes the check again, so
// that the time in which a write goes unseen, from the check to the last
// removal, stays that of one batch of removals.
//
// What no check sees is a write that comes after the second listing, such as
// a chunk from a client that a `have` answered before the sweep removed what
// it asked about: that chunk then refers to a blob the project lacks, which
// its reads mark `_blobMissing`, never as other bytes. The grace counts from
// a blob's upload, by the storage's time, not from when the last capture that
// referred to it was deleted: it keeps this from the blobs uploaded within
// it alone, and a blob uploaded longer ago can be removed as soon as no
// capture refers to it.
//
// Pure orchestration: the listing, the reads and the removal are the store's.

import { blobOfKey, isRefsKey, readInOrder } from './storage/shared';
import type { CaptureStore, StoredObject } from './storage/types';

/** How long a blob is kept after it was uploaded, in seconds, when a report or a sweep is not given a grace. */
export const DEFAULT_GRACE = 86_400;

/**
 * What a sweep that found its project written answers in `retryAfter`, in
 * seconds: a project written while a sweep runs is usually being recorded.
 */
export const WRITTEN_RETRY_AFTER = 600;

/** How many refs objects a page of a report or a sweep reads at once. */
const REFS_READS = 8;

/**
 * The most blobs one sweep removes. A sweep that chose more removes the
 * oldest of them and says there are more (`more: true`), and the client
 * sweeps again: every sweep makes its check before it removes anything, so
 * that the time between the check and the last removal, in which a write
 * goes unseen, does not grow with what the project has to remove.
 */
export const SWEEP_LIMIT = 1000;

/**
 * A `grace` parameter, in seconds: DEFAULT_GRACE when there is none, an
 * integer of 0 or more, or null for anything else, which the route refuses
 * with 400.
 */
export function graceOf(raw: string | null): number | null {
  if (raw === null) return DEFAULT_GRACE;
  if (!/^\d{1,15}$/.test(raw)) return null;
  const grace = Number(raw);
  return Number.isSafeInteger(grace) ? grace : null;
}

/** What one listing of a project and a read of the refs files it names found. */
interface Census {
  objects: StoredObject[];
  /** The project's blobs, by digest. */
  blobs: Map<string, StoredObject>;
  /** Every digest a refs file lists. */
  referenced: Set<string>;
  /** Refs files listed that were gone when they were read: their capture was being deleted. */
  gone: string[];
}

async function census(store: CaptureStore, project: string): Promise<Census> {
  const objects = await store.projectObjects(project);
  const refs = objects.filter((object) => isRefsKey(object.key, project)).map((object) => object.key);
  const referenced = new Set<string>();
  const gone: string[] = [];
  let i = 0;
  for await (const digests of readInOrder(refs, (key) => store.readRefs(key), REFS_READS)) {
    const key = refs[i++]!;
    if (digests === null) gone.push(key);
    else for (const digest of digests) referenced.add(digest);
  }
  const blobs = new Map<string, StoredObject>();
  for (const object of objects) {
    const blob = blobOfKey(object.key);
    if (blob?.project === project) blobs.set(blob.digest, object);
  }
  return { objects, blobs, referenced, gone };
}

/**
 * Whether an unreferenced blob is old enough to remove, for a report or a
 * sweep that began at `start`: uploaded more than `grace` seconds before
 * it, and with a grace of 0, before it, never while it runs.
 */
const pastGrace = (blob: StoredObject, grace: number, start: number) => blob.written < start - grace * 1000;

/** How many blobs one page of view=blobs lists at most: one listing of a store. */
export const BLOBS_PAGE = 1000;

/**
 * How many refs objects one page of view=blobs reads at most, and how many
 * bytes of them, or one larger: what keeps a page well within 20 seconds
 * however large the project is (docs/protocol.md, Reports and sweeps). 200 is
 * ten seconds of reads at the 20 a second Vercel Blob's Hobby plan allows,
 * eight at a time, and the bytes keep the answer under Vercel's 4.5 MB.
 */
export const REFS_PAGE = 200;
export const REFS_PAGE_BYTES = 2_000_000;

/** Where a walk of view=blobs is: which walk, and the store's cursor in it. */
interface WalkAt {
  walk: 'blobs' | 'refs';
  at: string | null;
}

/** A cursor for a client to send back as it was sent, which names the project it belongs to. */
function cursorFor(project: string | null, at: WalkAt): string {
  return Buffer.from(JSON.stringify({ project, ...at })).toString('base64url');
}

/**
 * Where a `cursor` parameter says a walk of `project` is, the start when
 * there is none, or null for one that view=blobs of this project did not
 * give, which the route refuses with 400.
 */
export function cursorOf(raw: string | null, project: string | null): WalkAt | null {
  if (raw === null) return { walk: 'blobs', at: null };
  let value;
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const known = value?.project === project && (value?.walk === 'blobs' || (value?.walk === 'refs' && project !== null));
  return known && (value.at === null || typeof value.at === 'string') ? { walk: value.walk, at: value.at } : null;
}

/**
 * A `limit` parameter: the most blobs, or refs objects, a page may hold. No
 * parameter means as many as a page holds; a number above that means the
 * same; anything but an integer of 1 or more is null, which the route
 * refuses with 400.
 */
export function limitOf(raw: string | null): number | null {
  if (raw === null) return Number.MAX_SAFE_INTEGER;
  return /^[1-9]\d{0,15}$/.test(raw) ? Math.min(Number(raw), Number.MAX_SAFE_INTEGER) : null;
}

/** A blob in a page of view=blobs. */
export interface BlobRow {
  digest: string;
  /** Its stored size. */
  bytes: number;
  /** How long ago it was stored, in whole seconds, by this server's clock and the storage's. */
  age: number;
}

/** One page of view=blobs of a project: `blobs` while the walk is in its blobs, and then `refs`, the digests refs objects list. */
export interface BlobsPage {
  project: string;
  blobs: BlobRow[];
  refs: string[];
  /** Where the next page begins; absent on the last. */
  cursor?: string;
}

/**
 * One page of a walk of a project's blobs and the references its captures
 * keep, the blobs first, so that a refs object written while the blobs are
 * listed is listed itself. Bounded by BLOBS_PAGE and REFS_PAGE, whatever the
 * project holds. Removes nothing.
 */
export async function blobsPage(store: CaptureStore, project: string, walk: WalkAt, limit: number): Promise<BlobsPage> {
  if (walk.walk === 'blobs') {
    const page = await store.blobPage(project, walk.at, Math.min(limit, BLOBS_PAGE));
    const now = Date.now();
    return {
      project,
      blobs: page.blobs.map((blob) => ({ digest: blob.digest, bytes: blob.size, age: Math.max(0, Math.floor((now - blob.written) / 1000)) })),
      refs: [],
      // Past the last page of the blobs: the first of the references.
      cursor: cursorFor(project, page.cursor === null ? { walk: 'refs', at: null } : { walk: 'blobs', at: page.cursor }),
    };
  }
  const page = await store.refsPage(project, walk.at, Math.min(limit, REFS_PAGE), REFS_PAGE_BYTES);
  const refs = new Set<string>();
  // A refs object gone when it is read belonged to a capture deleted since
  // it was listed, whose references no longer count.
  for await (const digests of readInOrder(page.keys, (key) => store.readRefs(key), REFS_READS)) {
    for (const digest of digests ?? []) refs.add(digest);
  }
  return { project, blobs: [], refs: [...refs], ...(page.cursor === null ? {} : { cursor: cursorFor(project, { walk: 'refs', at: page.cursor }) }) };
}

/** A project's share of one page of view=blobs without a project: a client adds up a project's rows, which can span pages. */
export interface BlobTotalsRow {
  project: string;
  blobs: number;
  bytes: number;
}

/** One page of view=blobs without a project: what one listing of every project's blobs found of each, in the listing's order. */
export async function blobTotalsPage(store: CaptureStore, walk: WalkAt, limit: number): Promise<{ projects: BlobTotalsRow[]; cursor?: string }> {
  const page = await store.blobPage(null, walk.at, Math.min(limit, BLOBS_PAGE));
  const rows = new Map<string, BlobTotalsRow>();
  for (const blob of page.blobs) {
    let row = rows.get(blob.project);
    if (!row) rows.set(blob.project, (row = { project: blob.project, blobs: 0, bytes: 0 }));
    row.blobs += 1;
    row.bytes += blob.size;
  }
  return { projects: [...rows.values()], ...(page.cursor === null ? {} : { cursor: cursorFor(null, { walk: 'blobs', at: page.cursor }) }) };
}

/**
 * A sweep's outcome: what it removed and kept, and whether it chose more
 * than SWEEP_LIMIT and left the rest for the next, or that the project was
 * written while it ran, and it removed nothing.
 */
export type SweepOutcome =
  | { written: false; removed: number; bytes: number; kept: number; keptBytes: number; more: boolean }
  | { written: true };

/**
 * Whether anything was stored for the project since the sweep began at
 * `start`, by `after`, a listing made since the census, or is being stored
 * as it is made: an object written at or after `start`, by the storage's
 * clock, which the census can have listed already; an object added, or
 * written again, which changes its version, between the census and
 * `after`; or a write in progress (`pending`), which lands after the check.
 * An object removed is not a write that adds a reference, as a capture
 * deleted meanwhile, and is not counted; a refs file that was gone when it
 * was read, and is listed again, was written again.
 */
function writtenSince(before: Census, after: StoredObject[], start: number): boolean {
  const versions = new Map(before.objects.map((object) => [object.key, object.version]));
  const gone = new Set(before.gone);
  return after.some(
    (object) => object.pending || object.written >= start || versions.get(object.key) !== object.version || gone.has(object.key),
  );
}

/**
 * Removes the project's blobs that no refs file of its captures lists and
 * that were uploaded more than `grace` seconds before the sweep began, the
 * oldest SWEEP_LIMIT of them, unless anything is written to the project
 * while it runs (see the header).
 */
export async function sweepBlobs(store: CaptureStore, project: string, grace: number): Promise<SweepOutcome> {
  const start = Date.now();
  const before = await census(store, project);
  const removable = [...before.blobs].filter(([digest, blob]) => !before.referenced.has(digest) && pastGrace(blob, grace, start));
  if (!removable.length) {
    const keptBytes = [...before.blobs.values()].reduce((sum, blob) => sum + blob.size, 0);
    return { written: false, removed: 0, bytes: 0, kept: before.blobs.size, keptBytes, more: false };
  }
  removable.sort(([a, x], [b, y]) => x.written - y.written || (a < b ? -1 : a > b ? 1 : 0));
  const chosen = removable.slice(0, SWEEP_LIMIT);
  // The check, immediately before the removal: nothing removed so far.
  const after = await store.projectObjects(project);
  if (writtenSince(before, after, start)) return { written: true };
  const removed = new Set(await store.removeBlobs(project, chosen.map(([digest]) => digest)));
  let bytes = 0;
  for (const [digest, blob] of chosen) if (removed.has(digest)) bytes += blob.size;
  let blobs = 0;
  let total = 0;
  for (const object of after) {
    if (blobOfKey(object.key)?.project !== project) continue;
    blobs += 1;
    total += object.size;
  }
  return { written: false, removed: removed.size, bytes, kept: blobs - removed.size, keptBytes: total - bytes, more: removable.length > chosen.length };
}
