// The recorder's upload endpoint.
//
//   GET  /api/ingest   capabilities handshake, unauthenticated
//   POST /api/ingest   ops 'start', 'chunk' and 'finish', and with the blobs
//                      feature 'have' and 'blob', all idempotent
//
// The recorder discards its local copy of a batch only after a 200, so a failed
// request costs a retry rather than a gap in the timeline.

import {
  type Capabilities,
  DEFAULT_MAX_CHUNK_BYTES,
  ENCODING_HEADER,
  MAX_HAVE_DIGESTS,
  PROTOCOL_VERSION,
  RESPONSE_HEADERS,
  VERCEL_MAX_CHUNK_BYTES,
} from '../../../lib/protocol';
import { blobUpload, chunkReferences, haveDigests } from '../../../lib/blobs';
import { acceptEventCount, acceptPolicy, advertisedFeatures, blobsAdvertised, eventsAdvertised } from '../../../lib/features';
import { authorized, DEFAULT_PROJECT, safeName, store, StorageBusy } from '../../../lib/store';
import { operationBegins } from '../../../lib/sweep';
import { configuredViewOrigin } from '../../../lib/view';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * The largest chunk this deployment accepts, in uncompressed bytes. The
 * recorder reads it from GET below. The default depends on the host: Vercel
 * rejects a body over 4.5 MB before this function runs.
 */
const MAX_CHUNK_BYTES =
  Number(process.env.NETCAPTURE_MAX_CHUNK_BYTES) ||
  (process.env.VERCEL ? VERCEL_MAX_CHUNK_BYTES : DEFAULT_MAX_CHUNK_BYTES);

/**
 * Capabilities handshake, made before the first upload. Unauthenticated by
 * design: it discloses nothing about what has been recorded, and it lets a
 * client tell a wrong secret apart from a server that is not netcapture.
 */
export async function GET(): Promise<Response> {
  const viewOrigin = configuredViewOrigin();
  const body: Capabilities = {
    protocol: PROTOCOL_VERSION,
    server: 'netcapture',
    storage: store.name,
    maxChunkBytes: MAX_CHUNK_BYTES,
    encodings: ['gzip', 'identity'],
    views: [
      'index',
      'entry',
      'search',
      'projects',
      'chunks',
      'chunk',
      ...(eventsAdvertised() ? ['events', 'event'] : []),
      ...(blobsAdvertised() ? ['blob', 'blobs'] : []),
    ],
    features: advertisedFeatures(),
    ui: '/captures',
    // Where the snapshot viewer is served from when it is not this origin,
    // which the extension records nothing on either (lib/view.ts).
    ...(viewOrigin ? { viewOrigin } : {}),
  };
  return Response.json(body, { headers: RESPONSE_HEADERS });
}

class TooBig extends Error {}

/**
 * Reads a request body, gzipped or not, and parses it as JSON.
 *
 * `limit` is enforced on the decompressed byte count, because the advertised
 * maxChunkBytes is the uncompressed size a client measures its batch against.
 * Counting after decompression also bounds a decompression bomb.
 */
async function readPayload(req: Request, limit: number): Promise<unknown> {
  const gzipped = req.headers.get(ENCODING_HEADER) === 'gzip';
  if (!req.body) throw new Error('empty body');
  const source = gzipped ? req.body.pipeThrough(new DecompressionStream('gzip')) : req.body;

  let text = '';
  let bytes = 0;
  const decoder = new TextDecoder();
  const reader = source.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel().catch(() => {});
      throw new TooBig(`chunk is larger than this server's ${limit} byte limit`);
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return JSON.parse(text);
}

export async function POST(req: Request): Promise<Response> {
  if (!authorized(req)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: RESPONSE_HEADERS });
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await readPayload(req, MAX_CHUNK_BYTES)) as Record<string, unknown>;
  } catch (err) {
    // 413 rather than 400, and carrying maxChunkBytes, so the recorder can
    // reduce its batch size instead of retrying the same chunk.
    //
    // readPayload() stops reading partway through the body. Next.js went on
    // reading a gzipped body, but left the rest of a plain one on the
    // connection, and the client's next request on it got no answer until
    // the keep-alive timeout closed it, about 6 seconds later. The connection
    // is closed instead, as the reference server does. Draining the body
    // would mean reading what the limit exists to refuse.
    if (err instanceof TooBig) {
      return Response.json(
        { error: String(err.message), maxChunkBytes: MAX_CHUNK_BYTES },
        { status: 413, headers: { ...RESPONSE_HEADERS, Connection: 'close' } },
      );
    }
    return Response.json({ error: `unreadable body: ${String(err)}` }, { status: 400, headers: RESPONSE_HEADERS });
  }

  const id = safeName(payload.captureId);
  const project = safeName(payload.project, DEFAULT_PROJECT);
  if (!id) return Response.json({ error: 'bad captureId' }, { status: 400, headers: RESPONSE_HEADERS });
  if (!project) return Response.json({ error: 'bad project' }, { status: 400, headers: RESPONSE_HEADERS });

  const refused = (error: string) => Response.json({ error }, { status: 400, headers: RESPONSE_HEADERS });
  // The ops of a feature this server does not advertise are ops it does not
  // know: a client that finds `have` refused stops using blobs.
  const op = payload.op === 'have' || payload.op === 'blob' ? (blobsAdvertised() ? payload.op : null) : payload.op;

  // A removal of a sweep of the project waits for it (lib/sweep.ts).
  const ended = operationBegins(project);
  try {
    switch (op) {
      case 'start': {
        // Stored only while the feature is advertised; otherwise ignored, as
        // any field the server does not recognise is.
        const policy = advertisedFeatures().includes('policy') ? acceptPolicy(payload.policy) : undefined;
        const meta = await store.startCapture({
          id,
          project,
          label: String(payload.label ?? ''),
          startedAt: String(payload.startedAt ?? new Date().toISOString()),
          userAgent: String(payload.userAgent ?? ''),
          scope: String(payload.scope ?? ''),
          bodies: String(payload.bodies ?? ''),
          redacted: Boolean(payload.redacted),
          ...(policy ? { policy } : {}),
        });
        return Response.json({ ok: true, capture: meta }, { headers: RESPONSE_HEADERS });
      }

      case 'chunk': {
        const seq = Number(payload.seq);
        if (!Number.isInteger(seq) || seq < 1) {
          return Response.json({ error: 'bad seq' }, { status: 400, headers: RESPONSE_HEADERS });
        }
        const entries = Array.isArray(payload.entries) ? payload.entries : [];
        const pages = Array.isArray(payload.pages) ? payload.pages : [];
        // The events feature: the seq's events, stored as sent, replace what
        // it had. An absent field, an empty list or anything that is not a
        // list means none, and removes what the seq had, as a chunk sent
        // again replaces its entries. The reply counts what was stored: a
        // client that sent events and finds no count in the reply learns
        // that this server did not keep them. Without the feature, events
        // are a field this server does not recognise.
        const events = eventsAdvertised() ? (Array.isArray(payload.events) ? payload.events : []) : null;
        // The blobs feature: the blobs the chunk's entries and events
        // reference, kept by seq for the sweep that frees the blobs no
        // capture references, and counted in the reply, which tells a client
        // that this server knows them for references. Whichever chunk and
        // events end up stored at the seq, the ones sent before or these,
        // which may yet fail to be stored or be overtaken by an upload of
        // the seq that overlaps this one, their references must be listed,
        // or a sweep would free blobs they refer to. So they are stored
        // before the chunk, as an object for this set of references alone,
        // which nothing replaces or removes but the capture's deletion: one
        // put, and no read (writeRefs).
        //
        // References are what a sweep must not miss, so a chunk with any ends
        // a sweep of the project: when it begins, so that a write in progress
        // when a sweep checks has done so already, and once they are stored,
        // for a sweep that began while it was under way and whose walk may
        // have gone past them (lib/sweep.ts). One call each, and no read.
        const blobs = blobsAdvertised();
        const refs = blobs ? chunkReferences(entries, events ?? []) : [];
        if (refs.length) {
          await store.clearSweep(project);
          await store.writeRefs(project, id, seq, refs);
          await store.clearSweep(project);
        }
        // While this server offers blobs, it stores entries and events
        // gzipped, which keeps 15 to 30 per cent of their size: storage is
        // what runs out first on Vercel Hobby. Every read takes either form,
        // but a server of a release before blobs reads only the plain one,
        // so a deployment that has not turned blobs on keeps storing that,
        // and can still be rolled back.
        const atRest = { compress: blobs };
        // Different objects, so they go out together.
        await Promise.all([
          store.writeChunk(project, id, seq, entries, pages, atRest),
          events ? store.writeEvents(project, id, seq, events, atRest) : null,
        ]);
        return Response.json(
          {
            ok: true,
            seq,
            entries: entries.length,
            ...(events ? { events: events.length } : {}),
            ...(blobs ? { refs: refs.length } : {}),
          },
          { headers: RESPONSE_HEADERS },
        );
      }

      case 'finish': {
        // The events feature: the number of events the client recorded, when
        // it gives one. Anything else leaves the stored count as it was.
        const events = eventsAdvertised() ? acceptEventCount(payload.events) : undefined;
        const meta = await store.finishCapture(project, id, {
          endedAt: String(payload.endedAt ?? new Date().toISOString()),
          entries: Number(payload.entries) || 0,
          chunks: Number(payload.chunks) || 0,
          ...(events === undefined ? {} : { events }),
        });
        // A finish for a capture this server has never seen is a 404: the
        // start never arrived, or this finish names the wrong project.
        if (!meta) return Response.json({ error: 'no such capture' }, { status: 404, headers: RESPONSE_HEADERS });
        return Response.json({ ok: true, capture: meta }, { headers: RESPONSE_HEADERS });
      }

      // The blobs feature. Blobs belong to the project, not to the capture,
      // which need not exist yet: a client uploads a chunk's blobs before
      // the chunk. `have` answers for this project alone, so that whether
      // another project holds some content cannot be asked.
      case 'have': {
        const digests = haveDigests(payload.digests);
        if (!digests) return refused(`digests must be a list of at most ${MAX_HAVE_DIGESTS} sha256 digests`);
        // A client told a blob is there will not upload it, so a sweep ends here.
        await store.clearSweep(project);
        const missing = digests.length ? await store.missingBlobs(project, digests) : [];
        return Response.json({ ok: true, missing }, { headers: RESPONSE_HEADERS });
      }

      // A blob is decoded and checked against its length and digest here,
      // in memory, before anything is stored: bytes that do not hash to
      // their address must never be found there, or every later `have`
      // would report them present. A blob sent as text is stored gzipped,
      // as chunks and events are while this server offers blobs.
      case 'blob': {
        const upload = blobUpload(payload);
        if ('error' in upload) return refused(upload.error);
        // As for a chunk's references: a sweep must not remove what was just
        // stored, which a client has been told it has, and is about to refer to.
        await store.clearSweep(project);
        await store.writeBlob(project, upload.digest, upload.bytes, { compress: upload.text });
        await store.clearSweep(project);
        return Response.json({ ok: true, digest: upload.digest, bytes: upload.bytes.length }, { headers: RESPONSE_HEADERS });
      }

      default:
        return Response.json({ error: 'unknown op' }, { status: 400, headers: RESPONSE_HEADERS });
    }
  } catch (err) {
    // Vercel Blob's rate limit, on any op: the client is told when to come
    // back. Only while this server offers blobs, which multiply what a
    // recording asks of the store; a deployment that does not answers as it
    // did before them, with 502.
    if (err instanceof StorageBusy && blobsAdvertised()) {
      const retryAfter = Math.max(1, Math.ceil(err.retryAfter));
      return Response.json(
        { error: 'storage is busy', retryAfter },
        { status: 503, headers: { ...RESPONSE_HEADERS, 'Retry-After': String(retryAfter) } },
      );
    }
    console.error('[ingest]', err);
    return Response.json({ error: 'ingest failed' }, { status: 502, headers: RESPONSE_HEADERS });
  } finally {
    ended();
  }
}
