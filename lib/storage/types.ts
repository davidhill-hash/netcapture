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
