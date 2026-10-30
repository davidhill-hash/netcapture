// The CaptureStore interface and the record types it moves. A capture is a meta
// record plus a numbered sequence of chunks, each with the pages and, under the
// events feature, the events sent with it. Under the blobs feature, a project
// also has blobs, each stored once by the digest of its bytes. This is the
// extension point for a new storage backend; three rules a backend must
// honour:
//
//   - writeChunk and writeEvents are idempotent on (project, id, seq). A
//     retried chunk replaces itself and is never appended a second time.
//   - Reads see writes immediately. A capture is read while still recording, so
//     a cached chunk list yields a truncated HAR.
//   - A blob is never visible at its address until all of it is stored there:
//     missingBlobs must not find one half written.

import type { Readable } from 'node:stream';

export interface CaptureMeta {
  id: string;
  project: string;
  label: string;
  startedAt: string;
  endedAt?: string | null;
  userAgent?: string;
  scope?: string;
  bodies?: string;
  redacted?: boolean;
  /**
   * The recording settings the client pinned at Start (the `policy` feature),
   * stored as sent. Opaque to the server.
   */
  policy?: Record<string, unknown>;
  entries?: number;
  chunks?: number;
  /** The number of events the client recorded, from its finish (the `events` feature). */
  events?: number;
  status: 'recording' | 'finished';
}

export interface HarEntry {
  startedDateTime: string;
  time?: number;
  request?: { method?: string; url?: string; postData?: { text?: string } };
  response?: {
    status?: number;
    content?: { mimeType?: string; size?: number; text?: string };
    bodySize?: number;
  };
  _resourceType?: string;
  _tabId?: number;
  _error?: string;
  [key: string]: unknown;
}

/**
 * The form an object is written in. `compress` stores it gzipped, which the
 * application does while it offers the blobs feature (see app/api/ingest).
 */
export interface AtRest {
  compress?: boolean;
}

/** One stored chunk as view=chunks lists it. */
export interface ChunkInfo {
  seq: number;
  /** The size of the stored chunk object, its entries, in bytes. */
  bytes: number;
  /** The size of the seq's stored pages object, in bytes; 0 when it has none. */
  pages: number;
  /** The size of the seq's stored events object, in bytes; 0 when it has none. */
  events: number;
}

/**
 * One chunk as stored, for view=chunk to splice into its response without
 * parsing: the text of its entries, of its pages and of its events, each of
 * the last two null when it has none.
 */
export interface StoredChunk {
  entries: string;
  pages: string | null;
  events: string | null;
}

/** A seq that has events, and the opaque handle to read them by. */
export interface EventsKey {
  seq: number;
  key: string;
}

export interface ProjectSummary {
  project: string;
  captures: number;
  bytes: number;
  newest: string | null;
}

/**
 * One object stored for a project, as the blobs feature's report and sweep
 * list them (lib/sweep.ts): a file or an object under captures/<project>/ or
 * blobs/<project>/.
 */
export interface StoredObject {
  /** Its key, slash-separated from the storage's root: `captures/<project>/...` or `blobs/<project>/...`. */
  key: string;
  /** Its stored size, in bytes. */
  size: number;
  /** When it was last written, in milliseconds since the epoch, by the storage's clock. */
  written: number;
  /**
   * What changes whenever the object is written again, the same bytes
   * included: two listings that give a key the same version saw the same
   * write of it.
   */
  version: string;
  /**
   * Whether it is the temporary file of a write in progress, which the
   * backend renames into place once it is written, where a backend has
   * such files: one younger than a write that never finished would be.
   */
  pending?: boolean;
}

/** A blob, as one page of a listing gives it (the blobs feature). */
export interface ListedBlob {
  project: string;
  digest: string;
  /** Its stored size, in bytes. */
  size: number;
  /** When it was last written, in milliseconds since the epoch, by the storage's clock. */
  written: number;
}

/** One bounded page of a store's blobs: `cursor` asks for the next, and is null after the last. */
export interface BlobPage {
  blobs: ListedBlob[];
  cursor: string | null;
}

/** One bounded page of the keys of a project's refs objects: `cursor` asks for the next, and is null after the last. */
export interface RefsPage {
  keys: string[];
  cursor: string | null;
}

export interface CaptureStore {
  /** Reported in the capabilities response, so a client can name the backend. */
  readonly name: string;

  // --- writes (the ingest route) --------------------------------------------
  /** Creates the meta record for a new capture, in status 'recording'. */
  startCapture(meta: Omit<CaptureMeta, 'status'>): Promise<CaptureMeta>;
  /**
   * Stores one batch of entries and its pages. Idempotent on (project,id,seq).
   * With `compress`, the entries are stored gzipped, and the pages, which
   * are small, as they are; every read takes either form.
   */
  writeChunk(
    project: string,
    id: string,
    seq: number,
    entries: unknown[],
    pages: unknown[],
    options?: AtRest,
  ): Promise<void>;
  /**
   * Stores the events sent with one seq (the `events` feature), as sent,
   * replacing any stored at (project, id, seq). An empty list removes them:
   * a seq sent again without events has none. With `compress`, they are
   * stored gzipped.
   */
  writeEvents(project: string, id: string, seq: number, events: unknown[], options?: AtRest): Promise<void>;
  /** Marks a capture finished. Returns null if no such capture is stored. */
  finishCapture(project: string, id: string, patch: Partial<CaptureMeta>): Promise<CaptureMeta | null>;

  // --- blobs (the blobs feature) ----------------------------------------------
  /**
   * Which of `digests` the project has no blob for, in the order given. Each
   * digest is one lib/blobs.ts accepts. Throws StorageBusy when the storage
   * asks to be retried later.
   */
  missingBlobs(project: string, digests: string[]): Promise<string[]>;
  /**
   * Stores a blob at its address in the project, replacing what is there:
   * the same bytes, since the address is their digest. The caller has
   * checked that `bytes` hash to `digest`. With `compress`, the blob is
   * stored gzipped. Throws StorageBusy as missingBlobs does.
   */
  writeBlob(project: string, digest: string, bytes: Uint8Array, options?: AtRest): Promise<void>;
  /**
   * Stores the digests a chunk of one seq references, as an object of their
   * own at the key refsObject() gives, refs/<seq>/<hex>.json in the capture,
   * beside any the seq was sent with before: nothing is replaced, and the
   * same digests sent again are the same object, with the same bytes. They
   * are what a later sweep of the project's blobs keeps, so the route stores
   * them before the chunk, and only a capture's deletion removes them: two
   * uploads of a seq can overlap, and whichever chunk and events are stored,
   * every blob they refer to stays listed. An empty list stores nothing.
   * Throws StorageBusy as writeBlob does.
   */
  writeRefs(project: string, id: string, seq: number, digests: string[]): Promise<void>;
  /**
   * A project's blob, as a stream of the bytes that were uploaded, unpacked
   * from the gzip it is stored in when it is; null when the project has no
   * blob at that digest, as missingBlobs() would report it. The caller reads
   * the stream to its end, or destroys it. Throws StorageBusy as
   * missingBlobs does, and any other failure as it is.
   */
  readBlob(project: string, digest: string): Promise<Readable | null>;

  // --- the blobs feature's report and sweep (lib/sweep.ts) -------------------
  /**
   * Every object stored for the project, from one listing of its blobs and
   * then one of its captures, in that order, so that a refs object written
   * while the blobs are listed is in it, with their sizes and versions:
   * nothing is read.
   * A write in progress is listed too, where the backend can see one (a
   * file under its temporary name, `pending`), so that two listings tell
   * whether anything was written between them. A listing that fails throws: one
   * that left a refs object out would let a sweep free what it lists.
   * Throws StorageBusy as missingBlobs does.
   */
  projectObjects(project: string): Promise<StoredObject[]>;
  /**
   * The digests a refs object lists, by the key projectObjects() gave it
   * (refsObject()), or null when nothing is stored there any more, as when
   * its capture was deleted since it was listed. Throws when it cannot be
   * read, or holds anything but a list of digests, and for a key that is
   * not a refs object's. Throws StorageBusy as missingBlobs does.
   */
  readRefs(key: string): Promise<string[] | null>;
  /**
   * One page of a project's blobs, or with `project` null of every
   * project's, in the store's order, from `cursor`, which a page before this
   * one gave, or from the first with null. At most `limit` blobs, from one
   * listing: what it costs does not grow with what the store holds, and a
   * page can hold fewer, or none, and still have a next. An object stored
   * under blobs/ at no blob's address is left out. A listing that fails
   * throws, and StorageBusy as missingBlobs does.
   */
  blobPage(project: string | null, cursor: string | null, limit: number): Promise<BlobPage>;
  /**
   * One page of the keys of a project's refs objects, for readRefs(), from
   * `cursor` as for blobPage(). At most `limit` keys, of at most `maxBytes`
   * of stored refs together, or one larger object, from one listing, so that
   * reading them is bounded too. A listing that fails throws: a refs object
   * left out of a walk would let a sweep free what it lists. Throws
   * StorageBusy as missingBlobs does.
   */
  refsPage(project: string, cursor: string | null, limit: number, maxBytes: number): Promise<RefsPage>;
  /**
   * Removes these blobs of the project, and resolves to the digests of those
   * it removed. Throws StorageBusy as writeBlob does.
   */
  removeBlobs(project: string, digests: string[]): Promise<string[]>;

  // --- reads ----------------------------------------------------------------
  /**
   * Newest first by id. `before` is a cursor: only captures whose id sorts
   * strictly before it, which means older, since ids lead with a timestamp.
   */
  listCaptures(
    project: string | null,
    limit: number,
    before?: string | null,
  ): Promise<(CaptureMeta & { bytes: number })[]>;
  /** Projects are derived from the stored objects; there is no registry. */
  listProjects(): Promise<ProjectSummary[]>;
  readMeta(project: string, id: string): Promise<CaptureMeta | null>;
  /**
   * The capture's page records, deduplicated across chunks. Throws when a
   * pages object cannot be read.
   */
  readPages(project: string, id: string): Promise<unknown[]>;

  /**
   * Opaque handles for a capture's chunks, in sequence order. A key means
   * whatever the backend wants (a blob pathname, a file path, an S3 key) and
   * only ever travels back into readChunk or readChunkText.
   */
  chunkKeys(project: string, id: string): Promise<string[]>;
  /**
   * A chunk's entries. [] when nothing is stored at the key any more, as when
   * the capture was deleted while it was being read. Any other failure
   * throws: the streamed views break off their response on it, where an
   * empty chunk would end one that only looks complete, with every later
   * entry renumbered.
   */
  readChunk(key: string): Promise<HarEntry[]>;
  /**
   * The raw text of a chunk, for the streaming download that never parses.
   * Null when nothing is stored at the key; throws as readChunk does.
   */
  readChunkText(key: string): Promise<string | null>;

  /**
   * The seqs of a capture that have events, in seq order, each with an
   * opaque handle for readEvents and readEventsText, from one listing.
   */
  eventKeys(project: string, id: string): Promise<EventsKey[]>;
  /**
   * A seq's events, as stored. [] when nothing is stored at the key any
   * more; any other failure throws, as readChunk does.
   */
  readEvents(key: string): Promise<unknown[]>;
  /** The raw text of a seq's events. Null when nothing is stored at the key; throws as readEvents does. */
  readEventsText(key: string): Promise<string | null>;
  /**
   * The events one seq of a capture was sent with, as stored, from one read
   * of that seq's events object and no listing: what the snapshot viewer
   * resolves its token's event from (lib/view.ts). Null when the seq has
   * none stored, or for a seq that is not an integer of 1 or more; any
   * other failure throws, as readEvents does.
   */
  readSeqEvents(project: string, id: string, seq: number): Promise<unknown[] | null>;

  /**
   * A capture's chunks in seq order, with the stored sizes of their entries,
   * pages and events, from one listing of the capture: nothing is read.
   * Empty for a capture with no chunks.
   */
  listChunks(project: string, id: string): Promise<ChunkInfo[]>;
  /**
   * One chunk by its seq, as stored. Null when no chunk is stored at that
   * seq. Throws on a storage failure, which is not the same as no chunk.
   */
  readStoredChunk(project: string, id: string, seq: number): Promise<StoredChunk | null>;

  /** Removes a capture and everything under it. Returns the objects removed. */
  deleteCapture(project: string, id: string): Promise<number>;
}
