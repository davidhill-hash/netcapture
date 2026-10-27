// Reads of a single capture.
//
//   GET /api/captures/<id>                    the whole HAR, streamed
//   GET /api/captures/<id>?view=index         one line per request, streamed
//   GET /api/captures/<id>?view=entry&n=42    a single entry, bodies included
//   GET /api/captures/<id>?view=search&q=…    entries whose url, post or body match, streamed
//   GET /api/captures/<id>?view=chunks        the stored chunks, with their sizes
//   GET /api/captures/<id>?view=chunk&seq=4   one chunk's entries and pages, as stored
//
// All take &project= (defaulting to "default") and the shared secret. The JSON
// views let a reader work through a capture without downloading the HAR: an
// 11 MB capture's index is a few hundred KB.

import { RESPONSE_HEADERS } from '../../../../lib/protocol';
import {
  authorized,
  DEFAULT_PROJECT,
  harHeader,
  readInOrder,
  safeName,
  store,
  type HarEntry,
} from '../../../../lib/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/** One row of `view=index`: everything about a request except its bodies. */
function summarise(entry: HarEntry, i: number) {
  const content = entry.response?.content;
  return {
    n: i,
    at: entry.startedDateTime,
    ms: Math.round(entry.time ?? 0),
    method: entry.request?.method,
    url: entry.request?.url,
    status: entry.response?.status,
    type: entry._resourceType,
    mime: content?.mimeType,
    size: content?.size ?? entry.response?.bodySize,
    hasBody: Boolean(content?.text),
    posted: Boolean(entry.request?.postData?.text),
    tab: entry._tabId,
    error: entry._error,
  };
}

/**
 * A response whose body is produced by `parts` as the client reads it. The
 * next part is asked for only once the last has been taken, so a large
 * capture is never held in memory, whether the client reads fast or slowly,
 * and the first byte goes out before the last chunk has been read. Vercel
 * also refuses a buffered response over 4.5 MB, which an index reaches at
 * about 10,000 rows.
 *
 * Once the status has been sent, a failure can no longer become a 502. The
 * body is ended with an error instead, so that the client sees a broken
 * response, never one that only looks complete.
 */
function streamed(parts: AsyncGenerator<string>, headers: Record<string, string> = {}): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await parts.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(value));
      } catch (err) {
        console.error('[captures] read failed while streaming', err);
        controller.error(err);
      }
    },
    async cancel() {
      await parts.return(undefined);
    },
  });
  return new Response(body, { headers: { ...RESPONSE_HEADERS, 'Content-Type': 'application/json', ...headers } });
}

/**
 * The seq a view=chunk request names: an integer of 1 or more, written as one
 * (no sign, exponent, leading zero or space), or null for anything else.
 */
function seqParam(raw: string | null): number | null {
  return raw && /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
}

/** Stored chunk or pages text, checked to be a JSON array before it is spliced into a response. */
function arrayText(text: string, what: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) throw new Error(`stored ${what} is not a JSON array`);
  return trimmed;
}

function haystack(entry: HarEntry, where: string): string {
  const url = entry.request?.url ?? '';
  if (where === 'url') return url;
  const post = entry.request?.postData?.text ?? '';
  const body = entry.response?.content?.text ?? '';
  if (where === 'body') return `${post}\n${body}`;
  return `${url}\n${post}\n${body}`;
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  if (!authorized(req)) {
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: RESPONSE_HEADERS });
  }

  const query = new URL(req.url).searchParams;
  const id = safeName((await params).id);
  const project = safeName(query.get('project'), DEFAULT_PROJECT);
  if (!id || !project) return Response.json({ error: 'bad id' }, { status: 400, headers: RESPONSE_HEADERS });

  const view = query.get('view');

  // readMeta is inside the try with the rest of the storage work, so a backend
  // outage becomes a retryable 502 rather than an unhandled rejection.
  try {
    const meta = await store.readMeta(project, id);
    if (!meta) return Response.json({ error: 'no such capture' }, { status: 404, headers: RESPONSE_HEADERS });

    // The index and search are streamed (see streamed()). Their totals are
    // known only once every chunk has been read, so they follow the rows: an
    // object's members have no order in JSON, and clients must not depend on
    // one.
    if (view === 'index') {
      const keys = await store.chunkKeys(project, id);
      return streamed(
        (async function* () {
          yield `{"capture":${JSON.stringify(meta)},"entries":[`;
          let i = 0;
          for await (const chunk of readInOrder(keys, (k) => store.readChunk(k))) {
            let rows = '';
            for (const entry of chunk) rows += (i ? ',' : '') + JSON.stringify(summarise(entry, i++));
            if (rows) yield rows;
          }
          yield `],"count":${i}}`;
        })(),
      );
    }

    // The chunk views read the stored form: view=chunks lists the chunks with
    // the sizes of their entries and pages, from one listing, and view=chunk
    // splices one chunk's entries and pages into its response as stored,
    // without parsing them. A reader fetches only the chunks it has not seen,
    // or whose sizes have changed since it read them.
    if (view === 'chunks') {
      const chunks = (await store.listChunks(project, id)).map(({ seq, bytes, pages }) => ({
        seq,
        bytes,
        pages,
        // The size of the seq's events file, which a server without the
        // events feature never has.
        events: 0,
      }));
      return Response.json({ capture: id, chunks }, { headers: RESPONSE_HEADERS });
    }

    if (view === 'chunk') {
      const seq = seqParam(query.get('seq'));
      if (seq === null) {
        return Response.json({ error: 'seq must be an integer of 1 or more' }, { status: 400, headers: RESPONSE_HEADERS });
      }
      const stored = await store.readStoredChunk(project, id, seq);
      if (!stored) return Response.json({ error: 'no such chunk' }, { status: 404, headers: RESPONSE_HEADERS });
      const parts = [
        `{"capture":${JSON.stringify(id)},"seq":${seq},"entries":`,
        arrayText(stored.entries, 'chunk'),
        ',"pages":',
        stored.pages === null ? '[]' : arrayText(stored.pages, 'pages'),
        '}',
      ];
      return streamed((async function* () {
        yield* parts;
      })());
    }

    if (view === 'entry') {
      // `n` is checked for presence separately: Number(null) is 0, so a missing
      // n would otherwise mean entry 0. A chunk that cannot be read is a 502
      // (the catch below), never skipped, which would answer with another
      // entry than the n asked for.
      const raw = query.get('n');
      const wanted = Number(raw);
      if (!raw || !Number.isInteger(wanted) || wanted < 0) {
        return Response.json({ error: 'n required' }, { status: 400, headers: RESPONSE_HEADERS });
      }
      let i = 0;
      for (const key of await store.chunkKeys(project, id)) {
        const entries = await store.readChunk(key);
        if (wanted < i + entries.length) {
          return Response.json({ capture: id, n: wanted, entry: entries[wanted - i] }, { headers: RESPONSE_HEADERS });
        }
        i += entries.length;
      }
      return Response.json({ error: 'out of range', count: i }, { status: 404, headers: RESPONSE_HEADERS });
    }

    if (view === 'search') {
      const q = query.get('q') ?? '';
      if (!q) return Response.json({ error: 'q required' }, { status: 400, headers: RESPONSE_HEADERS });
      const where = query.get('in') ?? 'all';
      const limit = Math.min(500, Number(query.get('limit')) || 50);
      const needle = q.toLowerCase();
      const keys = await store.chunkKeys(project, id);
      return streamed(
        (async function* () {
          yield `{"capture":${JSON.stringify(id)},"q":${JSON.stringify(q)},"in":${JSON.stringify(where)},"entries":[`;
          let i = 0;
          let hits = 0;
          for await (const chunk of readInOrder(keys, (k) => store.readChunk(k))) {
            let rows = '';
            for (const entry of chunk) {
              if (hits < limit && haystack(entry, where).toLowerCase().includes(needle)) {
                rows += (hits++ ? ',' : '') + JSON.stringify(summarise(entry, i));
              }
              i += 1;
            }
            if (rows) yield rows;
          }
          yield `],"scanned":${i},"hits":${hits}}`;
        })(),
      );
    }

    // Default view: the HAR itself. Stored chunk text is spliced in without
    // being parsed, so memory stays bounded for a capture of any size. A
    // chunk that cannot be read, or is not an array, breaks the download off
    // (see streamed()); one deleted since it was listed is left out.
    const pages = await store.readPages(project, id);
    const paths = await store.chunkKeys(project, id);
    const head = JSON.stringify(harHeader(meta, pages));

    return streamed(
      (async function* () {
        yield `{"log":${head.slice(0, -1)},"entries":[`;
        let first = true;
        for await (const raw of readInOrder(paths, (k) => store.readChunkText(k))) {
          if (raw === null) continue;
          const inner = arrayText(raw, 'chunk').slice(1, -1).trim();
          if (!inner) continue;
          yield first ? inner : `,${inner}`;
          first = false;
        }
        yield ']}}';
      })(),
      { 'Content-Disposition': `attachment; filename="${id}.har"` },
    );
  } catch (err) {
    console.error('[captures] read', project, id, err);
    return Response.json({ error: 'read failed' }, { status: 502, headers: RESPONSE_HEADERS });
  }
}
