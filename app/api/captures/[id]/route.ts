// Reads of a single capture.
//
//   GET /api/captures/<id>                    the whole HAR, streamed
//   GET /api/captures/<id>?view=index         one line per request, streamed
//   GET /api/captures/<id>?view=entry&n=42    a single entry, bodies included
//   GET /api/captures/<id>?view=search&q=…    entries whose url, post or body match, streamed
//   GET /api/captures/<id>?view=chunks        the stored chunks, with their sizes
//   GET /api/captures/<id>?view=chunk&seq=4   one chunk's entries, pages and events, as stored
//   GET /api/captures/<id>?view=events        one row per event, without its detail, streamed
//   GET /api/captures/<id>?view=event&n=12    a single event, whole
//
// All take &project= (defaulting to "default") and the shared secret. The JSON
// views let a reader work through a capture without downloading the HAR: an
// 11 MB capture's index is a few hundred KB.

import { eventsAdvertised } from '../../../../lib/features';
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

/** The `type` of an entry's _initiator or _target, when it is an object that has one. */
function typeOf(value: unknown): unknown {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as { type?: unknown }).type : undefined;
}

/**
 * One row of `view=index`: everything about a request except its bodies.
 * With the events feature, also what joins it to the events, each when the
 * entry has it: events name a page, a frame and a request by these.
 */
function summarise(entry: HarEntry, i: number, joins: boolean) {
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
    ...(joins
      ? {
          page: entry.pageref,
          frame: entry._frameId,
          req: entry._requestId,
          initiator: typeOf(entry._initiator),
          op: entry._operation,
          target: typeOf(entry._target),
        }
      : {}),
  };
}

/**
 * A row of view=events: the event's members except its detail, after n and
 * seq, which replace any members of those names. An event that is not an
 * object has no members to give, and its row is n and seq alone.
 * Object.fromEntries rather than assignment, so that a member named
 * __proto__ stays a member.
 */
function eventRow(event: unknown, n: number, seq: number): Record<string, unknown> {
  const members = event && typeof event === 'object' && !Array.isArray(event) ? Object.entries(event) : [];
  return Object.fromEntries([
    ['n', n],
    ['seq', seq],
    ...members.filter(([key]) => key !== 'detail' && key !== 'n' && key !== 'seq'),
  ]);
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

/**
 * The `after` of view=events, and the `n` of view=event: an integer of 0 or
 * more, written as one, or null for anything else.
 */
function countParam(raw: string | null): number | null {
  return raw && /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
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
  // A server that does not advertise the feature behaves as one without it:
  // no events in its views, and no views of its own.
  const events = eventsAdvertised();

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
            for (const entry of chunk) rows += (i ? ',' : '') + JSON.stringify(summarise(entry, i++, events));
            if (rows) yield rows;
          }
          yield `],"count":${i}}`;
        })(),
      );
    }

    // The chunk views read the stored form: view=chunks lists the chunks with
    // the sizes of their entries, pages and events, from one listing, and
    // view=chunk splices one chunk's entries, pages and events into its
    // response as stored, without parsing them. A reader fetches only the
    // chunks it has not seen, or whose sizes have changed since it read them.
    if (view === 'chunks') {
      const chunks = (await store.listChunks(project, id)).map((chunk) => ({
        ...chunk,
        // Events a server without the feature does not have.
        events: events ? chunk.events : 0,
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
        ...(events ? [',"events":', stored.events === null ? '[]' : arrayText(stored.events, 'events')] : []),
        '}',
      ];
      return streamed((async function* () {
        yield* parts;
      })());
    }

    // The events feature's views. view=events streams a row per event, in
    // seq order and then in the order sent, numbered from 0 across the
    // capture, each the event without its detail; with `after`, only the
    // rows after that n, and the count of every event all the same.
    // view=event returns one event whole, by its n. An events object that
    // cannot be read breaks view=events off and makes view=event a 502, as a
    // chunk does the views of entries.
    if (view === 'events' && events) {
      const rawAfter = query.get('after');
      const after = rawAfter === null ? -1 : countParam(rawAfter);
      if (after === null) {
        return Response.json({ error: 'after must be an integer of 0 or more' }, { status: 400, headers: RESPONSE_HEADERS });
      }
      const keys = await store.eventKeys(project, id);
      const read = async ({ seq, key }: { seq: number; key: string }) => ({ seq, list: await store.readEvents(key) });
      return streamed(
        (async function* () {
          yield `{"capture":${JSON.stringify(id)},"events":[`;
          let n = 0;
          let written = 0;
          for await (const { seq, list } of readInOrder(keys, read)) {
            let rows = '';
            for (const event of list) {
              if (n > after) rows += (written++ ? ',' : '') + JSON.stringify(eventRow(event, n, seq));
              n += 1;
            }
            if (rows) yield rows;
          }
          yield `],"count":${n}}`;
        })(),
      );
    }

    if (view === 'event' && events) {
      const wanted = countParam(query.get('n'));
      if (wanted === null) {
        return Response.json({ error: 'n must be an integer of 0 or more' }, { status: 400, headers: RESPONSE_HEADERS });
      }
      let i = 0;
      for (const { key } of await store.eventKeys(project, id)) {
        const list = await store.readEvents(key);
        if (wanted < i + list.length) {
          return Response.json({ capture: id, n: wanted, event: list[wanted - i] }, { headers: RESPONSE_HEADERS });
        }
        i += list.length;
      }
      return Response.json({ error: 'out of range', count: i }, { status: 404, headers: RESPONSE_HEADERS });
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
                rows += (hits++ ? ',' : '') + JSON.stringify(summarise(entry, i, events));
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
    // (see streamed()); one deleted since it was listed is left out. With
    // the events feature, the events follow the entries as log._events, each
    // seq's spliced as stored, in seq order; a capture without events has no
    // _events, and downloads as it did before the feature.
    const pages = await store.readPages(project, id);
    const paths = await store.chunkKeys(project, id);
    const eventKeys = events ? (await store.eventKeys(project, id)).map(({ key }) => key) : [];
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
        yield ']';
        let any = false;
        for await (const raw of readInOrder(eventKeys, (k) => store.readEventsText(k))) {
          if (raw === null) continue;
          const inner = arrayText(raw, 'events').slice(1, -1).trim();
          if (!inner) continue;
          yield any ? `,${inner}` : `,"_events":[${inner}`;
          any = true;
        }
        yield any ? ']}}' : '}}';
      })(),
      { 'Content-Disposition': `attachment; filename="${id}.har"` },
    );
  } catch (err) {
    console.error('[captures] read', project, id, err);
    return Response.json({ error: 'read failed' }, { status: 502, headers: RESPONSE_HEADERS });
  }
}
