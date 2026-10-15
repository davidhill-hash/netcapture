// Client for the netcapture ingest API.
//
// Chunks are gzipped before upload. HAR JSON is highly repetitive (header
// names, origins, cookies), so compression keeps a chunk well under typical
// request-body limits even when it carries response bodies.
//
// Every POST is idempotent: a chunk is addressed by (project, captureId, seq),
// so a retry after a timeout that in fact succeeded overwrites itself rather
// than duplicating entries.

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
 * still waiting does not count as activity. While recording, and until Stop
 * has finished, the offscreen document's port keeps the worker alive, so an
 * upload can take longer than that. After Stop it can only while something
 * else keeps the worker awake, such as the open popup, which asks for the
 * state every second; otherwise it fails with the worker, nothing deleted.
 */
export const TIMEOUTS = {
  /** GET requests: the handshake and the project list, which a server answers at once. */
  get: 10_000,
  /** A POST (start, chunk or finish), besides the time its body takes to send. */
  post: 30_000,
  /** The upload speed a body's time is reckoned at: 256 kbit/s, a slow link. */
  bytesPerSecond: 32_000,
};

/**
 * fetch(), given up after `ms`. The limit covers reading the response body
 * too, which rejects once it is up.
 */
async function fetchWithin(ms, url, init = {}) {
  const signal = AbortSignal.timeout(ms);
  try {
    return await fetch(url, { ...init, signal });
  } catch (err) {
    if (signal.aborted) throw new Error(`no answer from the server within ${Math.max(1, Math.round(ms / 1000))} s`);
    throw err;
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
  }

  /**
   * Ask the server what chunk size it accepts, before the first chunk goes out.
   *
   * The request-body ceiling is a property of the host, not of the protocol, so
   * a self-hosted server can raise it. Unauthenticated and best-effort: a
   * server that does not answer keeps the conservative default, which is also
   * the behaviour for servers predating this endpoint.
   */
  async handshake() {
    if (!this.base) return null;
    try {
      const res = await fetchWithin(TIMEOUTS.get, `${this.base}/api/ingest`, { method: 'GET' });
      if (!res.ok) return null;
      const caps = await res.json();
      if (Number(caps.maxChunkBytes) > 0) this.maxChunkBytes = Number(caps.maxChunkBytes);
      this.serverProtocol = Number(caps.protocol) || null;
      // Accept only a same-server path: the value ends up in a link the popup
      // opens.
      this.ui = typeof caps.ui === 'string' && /^\/[^/\\]/.test(caps.ui) ? caps.ui : null;
      return caps;
    } catch {
      return null;
    }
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

  async post(payload) {
    if (!this.enabled) throw new Error('uploads are off');
    const body = await gzip(JSON.stringify(payload));
    // A chunk can be megabytes even compressed, so its time grows with its size.
    const ms = TIMEOUTS.post + Math.ceil((body.byteLength / TIMEOUTS.bytesPerSecond) * 1000);
    const res = await fetchWithin(ms, this.ingestUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-netcapture-encoding': 'gzip',
        'x-netcapture-secret': this.secret,
        'x-netcapture-protocol': String(PROTOCOL_VERSION),
      },
      body,
    });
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
      throw new Error(`ingest ${res.status}: ${detail.slice(0, 200)}`);
    }
    return res.json().catch(() => ({}));
  }

  start(capture) {
    return this.post({ op: 'start', project: this.project, ...capture });
  }

  chunk(captureId, seq, entries, pages) {
    return this.post(this.chunkPayload(captureId, seq, entries, pages));
  }

  chunkPayload(captureId, seq, entries, pages) {
    return { op: 'chunk', captureId, project: this.project, seq, entries, pages };
  }

  /**
   * What a chunk carries besides its entries, in bytes as the server counts
   * them: the UTF-8 length of the JSON, before compression. A chunk of one
   * entry is exactly this plus the entry.
   */
  chunkOverhead(captureId, seq, pages) {
    return new TextEncoder().encode(JSON.stringify(this.chunkPayload(captureId, seq, [], pages))).length;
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
