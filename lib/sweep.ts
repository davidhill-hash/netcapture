// The blobs feature's report and sweep (docs/protocol.md, view=blobs and the
// sweep), over any CaptureStore. A project can hold more than
// one request can read, and every server operation is bounded, so neither
// reads a project whole: view=blobs is a walk of bounded pages (blobsPage()),
// and a sweep is a series of bounded requests that a client drives. It is the
// client that joins the pages, and says which blobs no capture refers to: a
// server would have to hold every digest of the project between requests,
// and it has nowhere to hold them.
//
// What a server can still hold a client to is having made that walk. A sweep's
// walk runs from its first page, as each cursor names the sweep, and its last
// page says `walked`, a proof that only a server with the secret can make,
// which each removal sends back (walkProof()). That costs no storage call,
// and a removal with no walk behind it, as from a script with an old list, a
// walk that stopped early or a client's mistake, removes nothing. It is not a
// mark rewritten at the end of the walk: a write that removed the mark while
// the last page was read would be undone by that rewrite.
//
// That leaves a sweep's one question the server can answer, and has to: was
// anything written to the project since the walk began? A chunk stored behind
// the walk's cursor, which refers to a blob the client is about to name, is
// seen by no walk, and a second walk to look for one would take as long as the
// first and leave as long again unseen. So a sweep begins by storing a mark,
// one small object at a fixed key (beginSweep()), and every operation that can
// add a reference, or lead a client to add one, removes it: a chunk with
// references, a blob and a have (app/api/ingest, store.clearSweep()):
//
//   - when the operation begins, so that a write in progress when a sweep
//     checks has removed the mark already;
//   - and once a chunk's refs, or a blob, are stored, before the chunk is, so
//     that a sweep that began while the operation was under way, whose walk
//     may have gone past those refs, loses its mark too.
//
// Nothing else can add a reference, so a start, a finish and a chunk with no
// references make no call for a sweep, and do not stop one. Before it removes
// anything, each removal reads the mark (removeSwept()). The mark still there,
// and this sweep's, says that no such operation has reached either point
// since the sweep began, so the walk, which came after the mark, saw every
// refs file there is: refs are written once, and before their chunk. The
// check is one read, however large the project is, and a removal takes at
// most SWEEP_BATCH blobs, so that the time in which a write
// goes unseen, from the check to the last removal, stays that of one batch. A
// second sweep's mark replaces the first's, and that sweep stops, as for a
// write. Nothing but a sweep looks at a mark, and a client that stops part-way
// leaves one that the next write removes: it needs no expiry.
//
// An operation already under way when the mark is stored has made its first
// removal, of no mark, and what it stores can land behind the walk. Its second
// removal then stops the sweep, as long as that comes before the sweep's last
// check, so a sweep must not remove anything while such an operation can
// still be running. Where this process runs every operation of the project, it
// counts them (operationBegins()), and a removal with one under way is refused
// as for a write. Where functions run on instances that cannot see each other,
// the store says how long the longest of them can still run (SweepMark), and
// a removal waits for that, as for a storage that is busy, which costs a sweep
// that much time and no storage call.
//
// What no check sees is an operation that begins after the last check. A chunk
// a client sends then, which refers to a blob a `have` found before the sweep
// began, refers to a blob the project lacks once the removal lands; its reads
// mark it `_blobMissing`, never as other bytes.
//
// Pure orchestration: the listing, the reads and the removal are the store's.

import { createHmac, randomBytes } from 'node:crypto';

import { isDigest } from './blobs';
import { readInOrder, StorageBusy } from './storage/shared';
import type { CaptureStore } from './storage/types';

/**
 * What a sweep that found its project written answers in `retryAfter`, in
 * seconds: a project written while a sweep runs is usually being recorded.
 */
export const WRITTEN_RETRY_AFTER = 600;

/** How many refs objects a page of a report or a sweep reads at once. */
const REFS_READS = 8;

/**
 * The most blobs one removal takes. A client that has more to remove sends
 * more: each makes the check again, so that the time between the check and
 * the last removal, in which a write goes unseen, does not grow with what
 * the project has to remove.
 */
export const SWEEP_BATCH = 1000;

/** How many blobs one page of view=blobs lists at most: one listing of a store. */
export const BLOBS_PAGE = 1000;

/**
 * How many refs objects one page of view=blobs reads at most, and how many
 * bytes of them, or one larger: what keeps a page well within 20 seconds
 * however large the project is (docs/protocol.md, view=blobs). 200 is about
 * two seconds of reads, eight at a time, and a store that allows fewer a
 * second, as Vercel Blob's Hobby plan does 20, ends the page where it refuses
 * one (blobsPage()). The bytes keep the answer under Vercel's 4.5 MB.
 */
export const REFS_PAGE = 200;
export const REFS_PAGE_BYTES = 2_000_000;

/** Where a walk of view=blobs is: which walk, and the store's cursor in it. */
interface WalkAt {
  walk: 'blobs' | 'refs';
  at: string | null;
}

/** A cursor for a client to send back as it was sent, which names the project it belongs to, and the sweep whose walk it is. */
function cursorFor(project: string | null, at: WalkAt, sweep: string | null = null): string {
  return Buffer.from(JSON.stringify({ project, ...(sweep ? { sweep } : {}), ...at })).toString('base64url');
}

/**
 * Where a `cursor` parameter says a walk of `project` is, the start when
 * there is none, or null for one that view=blobs of this project, for this
 * sweep or for none, did not give, which the route refuses with 400.
 */
export function cursorOf(raw: string | null, project: string | null, sweep: string | null = null): WalkAt | null {
  if (raw === null) return { walk: 'blobs', at: null };
  let value;
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const known = value?.project === project && (value?.sweep ?? null) === sweep && (value?.walk === 'blobs' || (value?.walk === 'refs' && project !== null));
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
  /** On the last page of a sweep's walk, what its removals send back (walkProof()). */
  walked?: string;
}

/**
 * One page of a walk of a project's blobs and the references its captures
 * keep, the blobs first, so that a refs object written while the blobs are
 * listed is listed itself. Bounded by BLOBS_PAGE and REFS_PAGE, whatever the
 * project holds. Removes nothing.
 */
export async function blobsPage(store: CaptureStore, project: string, walk: WalkAt, limit: number, sweep: string | null = null): Promise<BlobsPage> {
  if (walk.walk === 'blobs') {
    const page = await store.blobPage(project, walk.at, Math.min(limit, BLOBS_PAGE));
    const now = Date.now();
    return {
      project,
      blobs: page.blobs.map((blob) => ({ digest: blob.digest, bytes: blob.size, age: Math.max(0, Math.floor((now - blob.written) / 1000)) })),
      refs: [],
      // Past the last page of the blobs: the first of the references.
      cursor: cursorFor(project, page.cursor === null ? { walk: 'refs', at: null } : { walk: 'blobs', at: page.cursor }, sweep),
    };
  }
  const page = await store.refsPage(project, walk.at, Math.min(limit, REFS_PAGE), REFS_PAGE_BYTES);
  const refs = new Set<string>();
  let read = 0;
  try {
    // A refs object gone when it is read belonged to a capture deleted since
    // it was listed, whose references no longer count.
    for await (const digests of readInOrder(page.keys, (key) => store.readRefs(key), REFS_READS)) {
      for (const digest of digests ?? []) refs.add(digest);
      read += 1;
    }
  } catch (err) {
    // A rate limit says nothing of what is stored, and only that a page should
    // stop: what it read is answered, and the walk goes on after it, or a
    // first read of a project, which the CDN has none of, would ask for one
    // page again and again and spend the limit on what it had read already.
    // Any other failure, and a limit met before anything was read, fail it.
    if (!(err instanceof StorageBusy) || !read) throw err;
    return { project, blobs: [], refs: [...refs], cursor: cursorFor(project, { walk: 'refs', at: page.after(page.keys[read - 1]!) }, sweep) };
  }
  const end = sweep === null ? {} : { walked: walkProof(project, sweep) };
  return { project, blobs: [], refs: [...refs], ...(page.cursor === null ? end : { cursor: cursorFor(project, { walk: 'refs', at: page.cursor }, sweep) }) };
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

/** A `sweep` parameter, an id beginSweep() made, or null for anything else, which the route refuses with 400. */
export const sweepIdOf = (raw: string): string | null => (/^[0-9a-f]{32}$/.test(raw) ? raw : null);

/** A removal's body: the blobs to remove, whether it is the sweep's last, and what the sweep's walk gave. Null for anything else, which the route refuses with 400. */
export function sweepBody(value: unknown): { digests: string[]; last: boolean; walked: unknown } | null {
  const body = value as { digests?: unknown; last?: unknown; walked?: unknown } | null;
  const digests = Array.isArray(body?.digests) ? body.digests : null;
  if (!digests || digests.length > SWEEP_BATCH || !digests.every(isDigest)) return null;
  return { digests, last: body?.last === true, walked: body?.walked };
}

/** What the last page of a sweep's walk says, and a removal of the sweep sends back: that the whole walk was made, as only a server can say. */
export const walkProof = (project: string, sweep: string): string =>
  createHmac('sha256', process.env.NETCAPTURE_SECRET ?? '').update(`netcapture-sweep-walked\n${project}\n${sweep}`).digest('hex');

/** Begins a sweep of a project: stores its mark, in place of any other's, and returns its id. */
export async function beginSweep(store: CaptureStore, project: string): Promise<string> {
  const sweep = randomBytes(16).toString('hex');
  await store.writeSweepMark(project, sweep);
  return sweep;
}

/** Whether a sweep's mark is still there: nothing has been written to the project since it began. */
export const sweepIntact = async (store: CaptureStore, project: string, sweep: string): Promise<boolean> =>
  (await store.readSweepMark(project))?.sweep === sweep;

/**
 * The ingest operations under way in this process, by project. On globalThis,
 * as the two routes that share it can each have a copy of this module.
 */
const opsKey = Symbol.for('netcapture.opsUnderWay');
const shared = globalThis as unknown as Record<symbol, Map<string, number> | undefined>;
const opsUnderWay = (shared[opsKey] ??= new Map<string, number>());

/** Counts an ingest operation of `project` as under way, until the function this returns is called. */
export function operationBegins(project: string): () => void {
  opsUnderWay.set(project, (opsUnderWay.get(project) ?? 0) + 1);
  return () => {
    const left = (opsUnderWay.get(project) ?? 1) - 1;
    if (left) opsUnderWay.set(project, left);
    else opsUnderWay.delete(project);
  };
}

/**
 * One removal of a sweep: the blobs of `digests` that the project has, if the
 * sweep's mark is still there, or null, with nothing removed, if not, or if
 * an operation of the project is under way in this process. Throws
 * StorageBusy while one on another instance may be, which a client waits out
 * as for a storage that is busy. The check comes immediately before the
 * removal. The last removal then takes the mark away, so that a failure
 * before that leaves a request a client can send again, and with the mark
 * gone asks the store once more to remove what it can, for the directories
 * of a project with no blob left.
 */
export async function removeSwept(store: CaptureStore, project: string, sweep: string, digests: string[], last: boolean): Promise<string[] | null> {
  const mark = await store.readSweepMark(project);
  if (mark?.sweep !== sweep) return null;
  if (mark.unsettled > 0) throw new StorageBusy(mark.unsettled);
  if (opsUnderWay.has(project)) return null;
  const removed = await store.removeBlobs(project, digests);
  if (last) {
    await store.clearSweep(project);
    await store.removeBlobs(project, []);
  }
  return removed;
}
