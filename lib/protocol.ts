// Constants and types shared by every netcapture server implementation: the
// protocol version, the header names, the chunk size limits and the shape of
// the capabilities response. This file is the TypeScript half of docs/protocol.md.

/**
 * Bumped only for a change a v1 client cannot survive. Adding a field, a view
 * or an op is not a bump, since clients ignore what they do not know. Renaming
 * an op, redefining `seq` or changing chunk addressing is.
 */
export const PROTOCOL_VERSION = 1;

/** Sent by the recorder on every ingest POST; echoed by the server. */
export const PROTOCOL_HEADER = 'x-netcapture-protocol';
export const SECRET_HEADER = 'x-netcapture-secret';
export const ENCODING_HEADER = 'x-netcapture-encoding';

/**
 * Sent on every response, including errors and the HAR stream, so a client can
 * tell a netcapture server from a proxy's 404 page without parsing a body.
 * nosniff, which docs/protocol.md asks a server for, keeps a browser from
 * reading a body as another type than it says, such as captured HTML in a
 * JSON view as a page.
 */
export const RESPONSE_HEADERS = {
  'Cache-Control': 'no-store',
  [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
  'X-Content-Type-Options': 'nosniff',
};

/**
 * Largest chunk a server accepts by default, in uncompressed bytes. Advertised
 * at GET /api/ingest rather than hardcoded in the recorder, so each deployment
 * can publish its own limit.
 */
export const DEFAULT_MAX_CHUNK_BYTES = 20_000_000;

/**
 * The limit to advertise on Vercel. Vercel rejects a request body over 4.5 MB
 * before the function runs, so the advertised limit must hold even for a body
 * gzip cannot shrink.
 */
export const VERCEL_MAX_CHUNK_BYTES = 4_000_000;

/**
 * The largest `policy` a start may carry, in bytes of its compact JSON in
 * UTF-8. A larger one is dropped, not refused (docs/protocol.md, Feature
 * `policy`).
 */
export const MAX_POLICY_BYTES = 4096;

/**
 * The most digests one `have` asks about (docs/protocol.md, Feature
 * `blobs`). A longer list is refused with 400, so that one request does a
 * bounded amount of work: on Vercel Blob, a lookup per digest.
 */
export const MAX_HAVE_DIGESTS = 100;

export interface Capabilities {
  protocol: number;
  server: string;
  storage: string;
  maxChunkBytes: number;
  /** Content encodings the ingest route accepts on a POST body. */
  encodings: string[];
  /**
   * Every view this server supports, across routes: `index`, `entry`,
   * `search`, `chunks`, `chunk`, with the events feature `events` and
   * `event`, and with the blobs feature `blob` belong to GET
   * /api/captures/<id>; `projects`, and with the blobs feature `blobs`, the
   * report and the sweep of a project's blobs, to /api/captures. Clients
   * check it before using a view: a server of 1.0 answers a view it does
   * not know with the HAR download, or with the listing.
   */
  views: string[];
  /**
   * The optional features this server implements and advertises, each a
   * bundle of behaviour defined in docs/protocol.md. Clients use a feature
   * only when it is listed here. Absent means none.
   */
  features: string[];
  /**
   * Path, relative to the base, of an HTML page for browsing captures. Optional:
   * a server without one leaves it out.
   */
  ui?: string;
  /**
   * The origin of a second hostname this server shows recorded content from,
   * the application's snapshot viewer when NETCAPTURE_VIEW_ORIGIN sets one.
   * Optional. A client records nothing there, as it records nothing on the
   * server's own origin.
   */
  viewOrigin?: string;
}
