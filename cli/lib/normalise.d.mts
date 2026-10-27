// Types of normalise.mjs, written by hand: the CLI has no build step, and
// the web UI's typecheck reads these (cli/tests/declarations.test.mjs checks
// that they name what the module exports).

/** A HAR entry as a reader has it: any of HAR 1.2's members, and netcapture's `_` ones. */
export interface HarEntry {
  startedDateTime?: string;
  time?: number;
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  timings?: Record<string, number>;
  _requestId?: string;
  _tabId?: number;
  _resourceType?: string;
  /** The place of an entry among those of a live channel: 0 for its handshake. */
  _segment?: number;
  /** How many entries of a live channel joinChannel() joined into this one. */
  _segments?: number;
  /** How many of a channel's segments, from 0 to its last, were not there to join. */
  _segmentsMissing?: number;
  /** A 304 with a stored body, read as a 200. */
  _revalidated?: true;
  _webSocketMessages?: unknown[];
  _eventSourceMessages?: unknown[];
  _masked?: unknown[];
  _error?: unknown;
  [member: string]: unknown;
}

/** A HAR, as a reader has it. */
export interface Har {
  log: { entries?: unknown[]; [member: string]: unknown };
  [member: string]: unknown;
}

/** Whether an entry is one of a live channel's, as capture.js writes them: its handshake or a segment. */
export declare function isSegment(entry: unknown): entry is HarEntry & { _segment: number; _requestId: string };
/**
 * The entries of one live channel joined into one, or null when none is a
 * segment. A frame an upload left out is `{ _dropped: true }` in its place.
 */
export declare function joinChannel(entries: readonly unknown[]): HarEntry | null;
/** An entry as a reader takes it: a revalidated 304 with its body read as a 200, and a Content-Type from its mimeType. */
export declare function normaliseEntry<T>(entry: T): T | HarEntry;
/** A HAR's entries as a reader takes them: each live channel joined, every entry normalised. */
export declare function normaliseEntries(entries: readonly unknown[]): unknown[];
/** A HAR with its entries as normaliseEntries() gives them. */
export declare function normaliseHar<T>(har: T): T;
