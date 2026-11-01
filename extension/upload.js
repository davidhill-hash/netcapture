// Client for the netcapture ingest API.
//
// Chunks are gzipped before upload. HAR JSON is highly repetitive (header
// names, origins, cookies), so compression keeps a chunk well under typical
// request-body limits even when it carries response bodies.
//
// Every POST is idempotent: a chunk is addressed by (project, captureId, seq),
// so a retry after a timeout that in fact succeeded overwrites itself rather
// than duplicating entries.

import { byteSize } from './batch.js';
import { blobOp } from './blobs.js';

async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

/**
 * How long each request may take, in milliseconds, before it is given up and
 * fails as a network error does: nothing is deleted, and the next flush sends
 * it again. fetch() has no time limit of its own, so a server that accepted
 * the connection and never answered held the flush, and everything queued
 * behind it, for good. Exported for the tests.
 *
 * Chrome stops an idle extension service worker after 30 seconds, and a fetch
 * still waiting does not count as activity. While recording, and while the
 * drain uploads what a stopped capture left, the offscreen document's port
 * keeps the worker alive, so an upload can take longer than that (see
 * syncKeepalive() in background.js). Otherwise it can only while something
 * else keeps the worker awake, such as the open popup, which asks for the
 * state every second, or it fails with the worker, nothing deleted.
 */
export const TIMEOUTS = {
  /** GET requests: the handshake and the project list, which a server answers at once. */
  get: 10_000,
  /** A POST (start, chunk or finish), besides the time its body takes to send. */
  post: 30_000,
  /** The upload speed a body's time is reckoned at: 256 kbit/s, a slow link. See Uploader.post(). */
  bytesPerSecond: 32_000,
  /** The slowest it is reckoned at after chunks were given up on: 32 kbit/s. */
  minBytesPerSecond: 4_000,
};

/**
 * How many times slower than TIMEOUTS.bytesPerSecond each server's link is
 * reckoned to be, from the chunks given up on. See Uploader.post().
 *
 * Kept for the worker's life rather than by an Uploader, because it is the
 * link's speed and not a capture's: a stopped capture's leftovers are sent
 * by a new Uploader each time.
 */
const slowLinks = new Map();

/**
 * `value` when it is an http(s) origin written as one, `scheme://host[:port]`
 * with nothing after it, as a handshake's viewOrigin is; null otherwise.
 */
export function originOrNull(value) {
  if (typeof value !== 'string' || value.length > 300 || !/^https?:\/\/[^/?#\s]+$/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.origin === value && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * fetch(), given up after `ms`. The limit covers reading the response body
 * too, which rejects once it is up.
 */
async function fetchWithin(ms, url, init = {}) {
  const signal = AbortSignal.timeout(ms);
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (!signal.aborted) throw err;
    const timeout = new Error(
      `no answer within ${Math.max(1, Math.round(ms / 1000))} s: the server is not answering, or the connection is slow`,
    );
    timeout.timedOut = true;
    throw timeout;
  }
}

/** Bumped only for a change a v1 server cannot handle. See docs/protocol.md. */
export const PROTOCOL_VERSION = 1;

/** Conservative chunk ceiling in bytes, used until handshake() learns better. */
export const FALLBACK_MAX_CHUNK_BYTES = 20_000_000;

export class Uploader {
  constructor(config) {
    this.base = config.serverBase;
    this.secret = config.ingestSecret;
    this.project = config.project || 'default';
    this.enabled = Boolean(config.uploadEnabled && config.serverBase && config.ingestSecret);
    /** Filled in by handshake(); the conservative default applies until then. */
    this.maxChunkBytes = FALLBACK_MAX_CHUNK_BYTES;
    this.serverProtocol = null;
    /** Path of the server's web UI, when it advertises one. */
    this.ui = null;
    /** The origin of the server's snapshot viewer, when its handshake names one other than its own. See handshake(). */
    this.viewOrigin = null;
    /**
     * The optional protocol features the server lists (docs/protocol.md,
     * Features), from the last handshake that answered. None until then.
     */
    this.features = [];
    /** Why the last handshake went unanswered, or null. See handshake(). */
    this.handshakeError = null;
  }

  /**
   * Ask the server what it accepts and offers, before anything is sent.
   *
   * The request-body ceiling is a property of the host, not of the protocol, so
   * a self-hosted server can raise it. Unauthenticated. Resolves to:
   *
   * - the capabilities, for a server that answered with them;
   * - {} for one that answered without them, as one that does not implement
   *   the handshake does, with a 404 or a body that is not a JSON object: it
   *   offers no feature, and the conservative default limit applies;
   * - null when the question went unanswered, with the reason in
   *   handshakeError: a network error, no answer in time, or a 5xx or 429,
   *   which a server answers while it cannot serve. What an earlier
   *   handshake learnt then still holds, and the caller asks again later.
   */
  async handshake() {
    if (!this.base) return null;
    let res;
    let text;
    try {
      res = await fetchWithin(TIMEOUTS.get, `${this.base}/api/ingest`, { method: 'GET' });
      if (res.status >= 500 || res.status === 429) {
        this.handshakeError = `GET /api/ingest ${res.status}`;
        return null;
      }
      text = await res.text();
    } catch (err) {
      this.handshakeError = String(err?.message || err);
      return null;
    }
    this.handshakeError = null;
    let caps = null;
    try {
      caps = res.ok ? JSON.parse(text) : null;
    } catch {
      /* not JSON: not a netcapture server's answer */
    }
    if (caps === null || typeof caps !== 'object' || Array.isArray(caps)) {
      this.serverProtocol = null;
      this.ui = null;
      this.viewOrigin = null;
      this.features = [];
      return {};
    }
    if (Number(caps.maxChunkBytes) > 0) this.maxChunkBytes = Number(caps.maxChunkBytes);
    this.serverProtocol = Number(caps.protocol) || null;
    // Accept only a same-server path: the value ends up in a link the popup
    // opens.
    this.ui = typeof caps.ui === 'string' && /^\/[^/\\]/.test(caps.ui) ? caps.ui : null;
    // The origin the server shows recorded snapshots from, when it is not the
    // server's own, which a capture records nothing on either: an http(s)
    // origin, written as one, or nothing.
    this.viewOrigin = originOrNull(caps.viewOrigin);
    // Absent, as from a server of 1.0, means none; so does anything that is
    // not a list of names.
    this.features = Array.isArray(caps.features) ? caps.features.filter((f) => typeof f === 'string') : [];
    return caps;
  }

  /** null when the server is silent or too old to report a version. */
  get protocolMismatch() {
    return this.serverProtocol != null && this.serverProtocol !== PROTOCOL_VERSION
      ? `server implements netcapture protocol ${this.serverProtocol}, this extension implements ${PROTOCOL_VERSION}`
      : null;
  }

  get ingestUrl() {
    return `${this.base}/api/ingest`;
  }

  /**
   * POST `payload` and resolve to the server's reply. A reply that cannot be
   * read, or is not JSON, reads as {}: a server of 1.0 says nothing in it
   * that a client needs. With `replyNeeded`, as for a chunk that carries
   * events, whose reply counts them, it fails instead, as a request without
   * an answer does: an unread reply says nothing of whether the server kept
   * them, and the chunk is sent again.
   */
  async post(payload, { replyNeeded = false } = {}) {
    if (!this.enabled) throw new Error('uploads are off');
    const body = await gzip(JSON.stringify(payload));
    // A chunk can be megabytes even compressed, so its time grows with its
    // size, reckoned at a slow link's speed. fetch() cannot tell a body still
    // being sent from a server that does not answer, so a link slower than
    // that ran out of time on every attempt to send a large chunk, and the
    // chunk, with everything queued behind it, was never uploaded. Each chunk
    // given up on halves the speed reckoned with for this server, down to
    // TIMEOUTS.minBytesPerSecond, so a later attempt has the time it needs.
    const slower = slowLinks.get(this.base) ?? 1;
    const bytesPerSecond = Math.max(TIMEOUTS.minBytesPerSecond, TIMEOUTS.bytesPerSecond / slower);
    const ms = TIMEOUTS.post + Math.ceil((body.byteLength / bytesPerSecond) * 1000);
    let res;
    try {
      res = await fetchWithin(ms, this.ingestUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-netcapture-encoding': 'gzip',
          'x-netcapture-secret': this.secret,
          'x-netcapture-protocol': String(PROTOCOL_VERSION),
        },
        body,
      });
    } catch (err) {
      if (err.timedOut && (payload.op === 'chunk' || payload.op === 'blob') && bytesPerSecond > TIMEOUTS.minBytesPerSecond) {
        slowLinks.set(this.base, slower * 2);
      }
      throw err;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      // 413 means the batch is too large. Adopt the limit the server reports so
      // the retry is smaller. The 413 may not come from the server at all: a
      // proxy or hosting platform may reject the body first and answer with its
      // own non-JSON page. It still means too large, so the parse failure must
      // not prevent tooBig from being set, or the same batch would be retried
      // unchanged on every flush.
      if (res.status === 413) {
        let said = 0;
        try {
          said = Number(JSON.parse(detail)?.maxChunkBytes) || 0;
        } catch {
          /* not a netcapture response, and not JSON */
        }
        if (said > 0) this.maxChunkBytes = said;
        // A limit is named, and passed on, only when this 413 stated one. A
        // proxy's gives no figure, and the one known from before, such as the
        // handshake's, is then evidently not the limit that applies.
        const err = new Error(
          said > 0
            ? `chunk too large for this server (max ${said} bytes)`
            : 'chunk too large for the server or a proxy in front of it',
        );
        err.tooBig = true;
        if (said > 0) err.maxChunkBytes = said;
        throw err;
      }
      const err = new Error(`ingest ${res.status}: ${detail.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    if (!replyNeeded) return res.json().catch(() => ({}));
    try {
      return await res.json();
    } catch (err) {
      throw new Error(`the server's reply could not be read (${String(err?.message || err)}); the chunk is sent again`);
    }
  }

  /**
   * Send a capture's start. Its `policy`, the settings pinned for the
   * capture, goes only to a server that lists the policy feature, which
   * keeps it; one that does not would ignore it.
   */
  start(capture) {
    const { policy, ...rest } = capture;
    const kept = policy !== undefined && this.features.includes('policy') ? { policy } : {};
    return this.post({ op: 'start', project: this.project, ...rest, ...kept });
  }

  /**
   * Send a chunk. `events`, when given, goes in its `events` field: the
   * caller gives them only to a server that lists the events feature, and
   * reads the reply's count of them (see uploadQueued() in background.js),
   * as it reads its count of the blobs the chunk refers to, `refs` of them
   * (docs/protocol.md, Feature `blobs`); for either, a reply that cannot be
   * read fails the chunk (see post()).
   */
  chunk(captureId, seq, entries, pages, events = undefined, { refs = 0 } = {}) {
    return this.post(this.chunkPayload(captureId, seq, entries, pages, events), { replyNeeded: events !== undefined || refs > 0 });
  }

  chunkPayload(captureId, seq, entries, pages, events = undefined) {
    return { op: 'chunk', captureId, project: this.project, seq, entries, pages, ...(events ? { events } : {}) };
  }

  /**
   * What a chunk carries besides its entries, in bytes as the server counts
   * them: the UTF-8 length of the JSON, before compression. A chunk of one
   * entry is exactly this plus the entry. With `events`, its events field
   * counts too: [] for one that will carry events, measured empty.
   */
  chunkOverhead(captureId, seq, pages = [], events = undefined) {
    return byteSize(this.chunkPayload(captureId, seq, [], pages, events));
  }

  /**
   * Ask which of `digests`, at most HAVE_MAX of them (see blobs.js), the
   * project lacks, with the blobs feature: resolves to the reply, whose
   * `missing` lists them. A reply that cannot be read fails, as for a chunk
   * that needs its reply: it says nothing of what the server has.
   */
  have(captureId, digests) {
    return this.post({ op: 'have', captureId, project: this.project, digests }, { replyNeeded: true });
  }

  /**
   * Upload one blob to the project, with the blobs feature: `blob` is {
   * digest, bytes, encoding, payload }, its text or, for 'base64', its
   * base64 (see blobOp() in blobs.js). A blob the server refuses fails with
   * the status of its refusal, 400 for one that does not match its digest,
   * and as too large (`tooBig`) for a 413.
   */
  blob(captureId, blob) {
    return this.post(blobOp({ captureId, project: this.project, ...blob }));
  }

  finish(captureId, summary) {
    return this.post({ op: 'finish', captureId, project: this.project, ...summary });
  }

  /** The server's web UI, or null if it does not advertise one. */
  get browseUrl() {
    return this.ui ? `${this.base}${this.ui}` : null;
  }

  /**
   * Project names the server already holds captures for.
   *
   * Best-effort: never throws, because the picker falls back to the locally
   * remembered list when the server is unreachable or uploads are off.
   */
  async projects() {
    if (!this.base || !this.secret) return [];
    try {
      const res = await fetchWithin(TIMEOUTS.get, `${this.base}/api/captures?view=projects`, {
        headers: { 'x-netcapture-secret': this.secret },
      });
      if (!res.ok) return [];
      const body = await res.json();
      return (body.projects || []).map((p) => (typeof p === 'string' ? p : p.project)).filter(Boolean);
    } catch {
      return [];
    }
  }
}
