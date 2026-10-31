// The reports' reader: the digests of a project's captures, read from the
// server through the chunk views when it offers them, else through its HAR
// download read a piece at a time, or from a local HAR file, with the cache
// (cache.mjs) keeping what was read (docs/export.md, Reading).
//
// A capture whose listing row (status, entries, chunks, bytes) is what it
// was when it was cached, read with the same algorithm, rules and body
// limit, costs nothing more than the listing. Otherwise its chunk list is
// read, and the seqs that are new or changed are read and digested, with
// those after them: digests are built in seq order, since data flows need
// earlier responses and screens earlier routes. The responses of the seqs
// in the 30 minutes before the first changed seq are read again for the
// flows, since the cache keeps where values came from and never the values.
//
// Chunk views return entries as stored. A body stored as a blob reference
// (`_blob`, with no `text`; docs/protocol.md) is read from its blob with
// view=blob, which a server with the blobs feature lists, and put back as
// the reference's `text`, as the server's download puts it back, when it is
// a body the digests read and no larger than --max-body: an API call's
// request body, and its response whatever its type says but an image,
// audio, video or a font, as JSON is sniffed whatever the type
// (digest.mjs), and a document's HTML; never a static file's, but for the
// last 1 KB of a script or a stylesheet, where it names its source map,
// which is read from the rest of its blob as it comes and nothing else of
// it kept (BODY_TAIL). So a report loses no body on a server with blobs, at
// one more request per such body.
// A body polled again, which blobs exist to store once, is read once while
// the reader holds it, and every entry that has it is given the same text:
// the bodies read lately are kept, up to BODY_CACHE_BYTES. A blob's bytes
// are checked against its digest before they are taken: a server that
// gives other bytes is an error, and one that gives more than the
// reference says is a body not seen. A blob the server lacks is a body not
// seen, marked `_blobMissing` as the server's download marks it, and on a
// server that lists no view=blob every reference is one, as its download
// gives it.
//
// At most 4 requests are in flight at once, and one the server answers
// 429 or 503 is sent again after its Retry-After, or a backoff, as is one
// that does not connect or for which the server sent nothing for 60
// seconds (fetchIdle() in client.mjs); a HAR download that stops halfway
// is an error. Chunks are
// read 4 seqs ahead of the one being digested, and no more than 64 MB of
// them past the first by the sizes the chunk list gives, and held only
// until it is, so that a capture of any size is never held whole. A
// chunk's bodies are read from their blobs before the chunks after it,
// each entry's as it comes, at most 4 entries ahead of the one digested,
// which is let go of once it is, so that the reader holds a few bodies at
// a time besides those it keeps, never a chunk's.
//
// items() reads one capture the same way and gives its pages, entries and
// events as they are, for the WACZ export (cli/commands/wacz.mjs), which
// reads every body stored as a blob reference.

import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createReadStream } from 'node:fs';

import { CliError, IDLE_MS, StalledError, fail, fetchIdle, jsonOf, refused, withProject } from '../lib/client.mjs';
import { plain, printable } from '../lib/events.mjs';
import { isName } from './cache.mjs';
import { ALGORITHM, BODY_TAIL, FLOW_WINDOW_MS, classify, createDigester, createSources } from './digest.mjs';
import { harItems } from './har-split.mjs';

/** How many requests are in flight at once, and how often one is sent again. */
export const CONCURRENCY = 4;
/** How many seqs after the one being digested are read ahead. */
const READ_AHEAD = CONCURRENCY;
/** The most the chunks read ahead take, by the sizes the chunk list gives, besides the one being read. */
export const READ_AHEAD_BYTES = 64_000_000;
const ATTEMPTS = 5;
/** The largest body read from a blob by default: 5 MB. */
export const MAX_BODY = 5_000_000;
/** The most bytes of the bodies read from blobs lately that the reader keeps, by the sizes of their blobs, so that one read again is read once. */
export const BODY_CACHE_BYTES = 32_000_000;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The types of an API call's response that hold no JSON. */
const MEDIA_TYPES = /^\s*(?:image|audio|video|font)\/|woff|ttf|otf/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A runner of async work, at most `limit` at a time, in order, work given `first` before the rest. */
function limiter(limit) {
  let active = 0;
  const urgent = [];
  const queue = [];
  const next = () => {
    if (active >= limit || !(urgent.length || queue.length)) return;
    active += 1;
    const { fn, resolve, reject } = urgent.length ? urgent.shift() : queue.shift();
    fn()
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn, { first = false } = {}) =>
    new Promise((resolve, reject) => {
      (first ? urgent : queue).push({ fn, resolve, reject });
      next();
    });
}

/** The size of a chunk, as its row in the chunk list gives it: its entries', pages' and events' bytes. */
const sizeOf = (c) => ['bytes', 'pages', 'events'].reduce((n, key) => n + (Number.isSafeInteger(c?.[key]) && c[key] > 0 ? c[key] : 0), 0);

/**
 * The chunks of `list` (rows of the chunk list) read ahead in order, by
 * fetchChunk(seq): at most READ_AHEAD past the one being read, and, past
 * the first one held, no more than READ_AHEAD_BYTES of them all. take(k)
 * resolves to chunk k; done(k) lets go of it, and reads further ahead.
 */
function readingAhead(list, fetchChunk) {
  const fetching = new Map();
  let next = 0;
  let current = 0;
  let held = 0;
  const topUp = () => {
    while (next < list.length && next <= current + READ_AHEAD && (!fetching.size || held + sizeOf(list[next]) <= READ_AHEAD_BYTES)) {
      const chunk = fetchChunk(list[next].seq);
      chunk.catch(() => {});
      fetching.set(next, chunk);
      held += sizeOf(list[next]);
      next += 1;
    }
  };
  return {
    take(k) {
      current = k;
      topUp();
      return fetching.get(k);
    },
    done(k) {
      if (fetching.delete(k)) held -= sizeOf(list[k]);
      topUp();
    },
  };
}

/** Whether a body's blob holds bytes its text gives in base64: a response's content says so by `encoding`, a request's postData by `_encoding`. */
const isBase64 = (holder) => holder.encoding === 'base64' || holder._encoding === 'base64';

/** Whether `holder` (a response's content or a request's postData) is a blob reference, as docs/protocol.md defines one. */
export function isBlobReference(holder) {
  if (!holder || typeof holder !== 'object' || Array.isArray(holder) || Object.hasOwn(holder, 'text')) return false;
  const blob = holder._blob;
  return !!blob && typeof blob === 'object' && typeof blob.digest === 'string' && DIGEST.test(blob.digest) && Number.isSafeInteger(blob.bytes) && blob.bytes >= 0;
}

/**
 * The bodies of `entry` (its request's postData, its response's content)
 * stored as blob references that the digests read, within `maxBody` (see
 * the header).
 */
export function wantedBodies(entry, maxBody) {
  if (!entry || typeof entry !== 'object' || !entry.request || typeof entry.request !== 'object' || typeof entry.request.url !== 'string') return [];
  const kind = classify(entry);
  if (kind !== 'api' && kind !== 'document') return [];
  const fits = (holder) => isBlobReference(holder) && holder._blob.bytes <= maxBody;
  const content = entry.response?.content;
  const type = String(content?.mimeType ?? '');
  const wanted = fits(entry.request.postData) ? [entry.request.postData] : [];
  if (fits(content) && (kind === 'api' ? !MEDIA_TYPES.test(type) : /html/i.test(type))) wanted.push(content);
  return wanted;
}

/** How much of the end of a script's or a stylesheet's text the reports keep: where it names its source map (digest.mjs). */
const TAIL_BYTES = 1024;

/**
 * The response of `entry` that is a script or a stylesheet stored as a blob
 * reference within `maxBody`, of which the reports read the end (see the
 * header), as a list of none or one.
 */
export function wantedTails(entry, maxBody) {
  if (!entry || typeof entry !== 'object' || !entry.request || typeof entry.request !== 'object' || typeof entry.request.url !== 'string') return [];
  if (classify(entry) !== 'static') return [];
  const content = entry.response?.content;
  if (!isBlobReference(content) || content._blob.bytes > maxBody || isBase64(content)) return [];
  const type = String(entry._resourceType ?? '').toLowerCase();
  const mime = String(content.mimeType ?? '');
  return type === 'script' || type === 'stylesheet' || /javascript|ecmascript|\btext\/css\b/i.test(mime) ? [content] : [];
}

/**
 * The documents and stylesheet parts of a DOM snapshot of a top frame
 * (`event`), stored as blob references within `maxBody`, which the screens
 * read what it offered and named from (screens.mjs): its top document,
 * its frames' and its parts of CSS. A screenshot, a canvas part and a
 * linked stylesheet are not read: the snapshot's resource map names what
 * it loaded.
 */
export function snapshotBodies(event, maxBody) {
  if (!event || typeof event !== 'object' || event.kind !== 'snapshot' || event.top === false || typeof event.skipped === 'string') return [];
  const detail = event.detail;
  if (!detail || typeof detail !== 'object' || !isBlobReference(detail.doc) || detail.doc._blob.bytes > maxBody) return [];
  const fits = (holder) => isBlobReference(holder) && holder._blob.bytes <= maxBody && !isBase64(holder);
  const frames = (Array.isArray(detail.frames) ? detail.frames : []).map((f) => f?.doc).filter(fits);
  const sheets = (Array.isArray(detail.parts) ? detail.parts : []).filter((p) => fits(p) && /^text\/css\b/i.test(String(p.mimeType ?? '')));
  return [detail.doc, ...frames, ...sheets];
}

/** Every body of `entry` stored as a blob reference, whatever its type and size: those the WACZ export reads. */
export function blobBodies(entry) {
  return [entry?.request?.postData, entry?.response?.content].filter(isBlobReference);
}



/**
 * The body of `res` as one Buffer, or null once it has sent more than
 * `most` bytes, when the rest is not read: leaving the loop cancels the
 * body. A piece at a time, so that a server that sends more than it should
 * is never held.
 */
async function bounded(res, most) {
  const pieces = [];
  let length = 0;
  for await (const piece of res.body ?? []) {
    length += piece.byteLength;
    if (length > most) return null;
    pieces.push(piece);
  }
  return Buffer.concat(pieces);
}

/**
 * The last TAIL_BYTES of the body of `res`, its whole length hashed as it
 * comes and nothing more of it held: { tail, digest }, or null once it has
 * sent more than `most` bytes, when the rest is not read.
 */
async function tailOf(res, most) {
  const hash = createHash('sha256');
  let tail = Buffer.alloc(0);
  let length = 0;
  for await (const piece of res.body ?? []) {
    length += piece.byteLength;
    if (length > most) return null;
    hash.update(piece);
    const joined = Buffer.concat([tail, piece]);
    tail = Buffer.from(joined.subarray(Math.max(0, joined.length - TAIL_BYTES)));
  }
  return { tail, digest: `sha256:${hash.digest('hex')}`, length };
}

/**
 * A reader of the server `client` reaches (cli/lib/client.mjs), with the
 * cache `cache` (cache.mjs), the --rules `rules`, and --max-body.
 */
export function createReader({ client, cache, rules, maxBody = MAX_BODY, idleMs = IDLE_MS }) {
  const run = limiter(CONCURRENCY);
  const read = { cached: 0, read: 0, chunks: 0, bytes: 0, blobs: 0, blobBytes: 0 };
  let views = null;

  /**
   * GET `path`, sent again after a 429 or 503, a failure to connect, or
   * `idleMs` with nothing from the server (see fetchIdle()); the Response,
   * or what read(res) gives, a stall while it reads the body sent again
   * too, or `notFound` for a 404 when it is given. `signal` stops it, and
   * it is not sent again.
   */
  async function get(path, { signal, read = null, notFound = undefined } = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetchIdle(`${client.base}${path}`, { headers: client.auth, signal }, { idleMs, what: path });
        if ((res.status === 429 || res.status === 503) && attempt < ATTEMPTS) {
          const after = Number(res.headers.get('retry-after'));
          await res.body?.cancel();
          await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 500 * 2 ** attempt);
          continue;
        }
        if (res.status === 404 && notFound !== undefined) {
          await res.body?.cancel();
          return notFound;
        }
        if (!res.ok) await refused(res);
        return read ? await read(res) : res;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof CliError && !(err instanceof StalledError)) throw err;
        if (attempt >= ATTEMPTS) {
          if (err instanceof StalledError) throw err;
          fail(`the server did not answer: ${printable(err.message, 300)}`);
        }
        await sleep(500 * 2 ** attempt);
      }
    }
  }
  const getJson = (path, { signal, ...options } = {}) => run(() => get(path, { signal, read: (res) => jsonOf(res, path) }), options);

  /** The views the server offers, of those the reader uses: { chunks, blob }, from its handshake. */
  async function offered() {
    if (views === null) {
      const caps = await client.capabilities();
      const listed = Array.isArray(caps?.views) ? caps.views : [];
      views = { chunks: listed.includes('chunks') && listed.includes('chunk'), blob: listed.includes('blob') };
    }
    return views;
  }
  /** Whether the server offers the chunk views. */
  const chunkViews = async () => (await offered()).chunks;

  /** Every capture of `project`, from the listing, newest first. */
  async function listing(project) {
    const rows = [];
    for (let before = null; ; ) {
      const query = new URLSearchParams({ project, limit: '200' });
      if (before) query.set('before', before);
      const page = (await getJson(`/api/captures?${query}`)).captures ?? [];
      rows.push(...page);
      if (page.length < 200) return rows;
      before = page.at(-1).id;
    }
  }

  /**
   * The content of the blob `digest` of capture `id` of `project`, as a
   * body's text, as the server's download puts it back: UTF-8, a byte order
   * mark kept, or base64; false for a blob the server lacks, and null for
   * one longer than `length`, the size its reference says, a body not seen.
   * The bytes are checked against the digest before they are taken, and
   * other bytes are an error: a server never stores a blob it did not
   * check. Read before the reads ahead, through view=blob, which a server
   * that caches blobs answers from its cache.
   */
  async function blobText(id, project, digest, length, base64, signal) {
    const path = withProject(id, project, `&view=blob&digest=${digest}`);
    const bytes = await run(() => get(path, { signal, notFound: false, read: (res) => bounded(res, length) }), { first: true });
    if (bytes === false || bytes === null) return bytes;
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) corrupt(id, digest);
    read.blobs += 1;
    read.blobBytes += bytes.length;
    return base64 ? bytes.toString('base64') : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  }

  /** As blobText(), but the end of the text only, TAIL_BYTES of it, the rest read as it comes and let go of (tailOf()). */
  async function blobTail(id, project, digest, length, signal) {
    const path = withProject(id, project, `&view=blob&digest=${digest}`);
    const read_ = await run(() => get(path, { signal, notFound: false, read: (res) => tailOf(res, length) }), { first: true });
    if (read_ === false || read_ === null) return read_;
    if (read_.digest !== digest) corrupt(id, digest);
    read.blobs += 1;
    read.blobBytes += read_.length;
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(read_.tail);
  }

  /**
   * The bytes of the blob `digest` of capture `id` of `project`, checked
   * against its digest, as a Buffer: null when the server lacks it, serves
   * no view=blob, or sends more than `length`, the size its reference says
   * (64 MiB when it says none). Read before the reads ahead. The WACZ
   * export reads a snapshot's and a screenshot's blobs so.
   */
  async function blobBytes(id, project, digest, length = null) {
    if (!(await offered()).blob || !DIGEST.test(String(digest))) return null;
    const path = withProject(id, project, `&view=blob&digest=${digest}`);
    const most = Number.isSafeInteger(length) && length >= 0 ? length : 64 * 1024 * 1024;
    const bytes = await run(() => get(path, { notFound: false, read: (res) => bounded(res, most) }), { first: true });
    if (!bytes) return null;
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) corrupt(id, digest);
    read.blobs += 1;
    read.blobBytes += bytes.length;
    return bytes;
  }
  /** Whether the server serves blobs (view=blob). */
  const servesBlobs = async () => (await offered()).blob;

  /** The error of a server whose blob is not the bytes of its digest. */
  function corrupt(id, digest) {
    fail(`the server's blob ${digest} of ${plain(id, 120)} does not hash to its digest: the server is storing other bytes at that digest`);
  }

  // The bodies read from blobs lately, by project (a blob is a project's,
  // whichever of its captures refers to it), digest, the size their
  // reference says and their encoding, oldest first: each a promise of what
  // blobText() gives, its blob's size counted once it is in, while they come
  // to no more than BODY_CACHE_BYTES. One being read is shared too, so that
  // the entries of a chunk that poll one body ask for it once.
  const bodyCache = new Map();
  let bodyBytes = 0;
  /** What `read()` gives, kept as `key`, `size` bytes of it once it is in. */
  function keep(key, size, read) {
    const kept = bodyCache.get(key);
    if (kept) {
      bodyCache.delete(key);
      bodyCache.set(key, kept);
      return kept.text;
    }
    const slot = { text: read(), bytes: 0 };
    bodyCache.set(key, slot);
    slot.text.then(
      (text) => {
        if (bodyCache.get(key) !== slot) return;
        // A blob the server lacks, or one longer than its reference, is kept as one byte.
        slot.bytes = typeof text === 'string' ? size : 1;
        bodyBytes += slot.bytes;
        for (const [k, s] of bodyCache) {
          if (bodyBytes <= BODY_CACHE_BYTES) break;
          if (!s.bytes) continue;
          bodyCache.delete(k);
          bodyBytes -= s.bytes;
        }
      },
      // Not kept: the next to ask reads it again, and the failure is its caller's.
      () => {
        if (bodyCache.get(key) === slot) bodyCache.delete(key);
      },
    );
    return slot.text;
  }
  const bodyOf = (id, project, holder, signal) => {
    const { digest, bytes: length } = holder._blob;
    const base64 = isBase64(holder);
    return keep(JSON.stringify([project, digest, length, base64]), length, () => blobText(id, project, digest, length, base64, signal));
  };
  const tailOfBlob = (id, project, holder, signal) => {
    const { digest, bytes: length } = holder._blob;
    return keep(JSON.stringify([project, digest, length, 'tail']), TAIL_BYTES, () => blobTail(id, project, digest, length, signal));
  };

  /**
   * `holder`, a body stored as a blob reference of capture `id` of
   * `project`, with its blob's content put back as its `text` (bodyOf()). A
   * blob the server lacks marks it `_blobMissing`, as the download does; one
   * longer than the reference says leaves it as it is, a body not seen.
   */
  async function putBack(id, project, holder, signal) {
    const text = await bodyOf(id, project, holder, signal);
    if (text === false) holder._blobMissing = true;
    else if (text !== null) holder.text = text;
  }

  /** The end of the text of `holder`'s blob put on it as its BODY_TAIL, which no JSON shows (tailOfBlob()). */
  async function putTail(id, project, holder, signal) {
    const tail = await tailOfBlob(id, project, holder, signal);
    if (typeof tail === 'string') holder[BODY_TAIL] = tail;
  }

  /**
   * `entries`, a chunk's, one at a time, in order, each with the bodies
   * `bodies(entry)` gives of it, blob references, put back from their
   * blobs (see putBack()), and the end of those `tails(entry)` gives
   * (putTail()), on a server that offers view=blob, and on another left as
   * they are, bodies not seen: those of the next CONCURRENCY entries read
   * while one is taken, and each entry let go of by the list once it is
   * given, so that a chunk's bodies are never held at once.
   */
  async function* withBodies(id, project, entries, { bodies = (entry) => wantedBodies(entry, maxBody), tails = (entry) => wantedTails(entry, maxBody), signal = undefined } = {}) {
    const blobs = (await offered()).blob;
    const pending = new Map();
    let next = 0;
    for (let i = 0; i < entries.length; i++) {
      while (blobs && next < entries.length && pending.size < CONCURRENCY) {
        const j = next++;
        const wanted = bodies(entries[j]);
        const ends = tails(entries[j]);
        if (!wanted.length && !ends.length) continue;
        const reading = Promise.all([...wanted.map((holder) => putBack(id, project, holder, signal)), ...ends.map((holder) => putTail(id, project, holder, signal))]);
        reading.catch(() => {});
        pending.set(j, reading);
      }
      const entry = entries[i];
      entries[i] = null;
      if (pending.has(i)) {
        await pending.get(i);
        pending.delete(i);
      }
      yield entry;
    }
  }

  /** The key a capture's cached digests are good for. */
  const keyOf = (row) => ({ status: row.status ?? null, entries: row.entries ?? null, chunks: row.chunks ?? null, bytes: row.bytes ?? null, algorithm: ALGORITHM, rules: rules.digestKey, maxBody });
  const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const chunkKey = (c) => ({ seq: c.seq, bytes: c.bytes, pages: c.pages ?? 0, events: c.events ?? 0, algorithm: ALGORITHM, rules: rules.digestKey, maxBody });

  /** The digests of one capture, through the chunk views: { records }. */
  async function byChunks(row, project, previous, refresh) {
    const { chunks } = await getJson(withProject(row.id, project, '&view=chunks'));
    const list = (Array.isArray(chunks) ? chunks : []).filter((c) => Number.isSafeInteger(c?.seq)).sort((a, b) => a.seq - b.seq);
    const before = new Map(refresh ? [] : previous.map((c) => [c.seq, c]));
    // The first seq that is new or changed: it and those after it are read.
    let from = list.length;
    for (let i = 0; i < list.length; i++) {
      const kept = before.get(list[i].seq);
      if (!kept || !sameKey(kept.key, chunkKey(list[i])) || previous[i]?.seq !== list[i].seq) {
        from = i;
        break;
      }
    }
    const records = list.slice(0, from).map((c) => before.get(c.seq));
    let offset = records.reduce((n, r) => n + r.digest.entries, 0);
    let state = records.at(-1)?.state ?? null;
    const sources = createSources();
    const fetchChunk = (seq) => getJson(withProject(row.id, project, `&view=chunk&seq=${seq}`));
    // Flows need the responses of the 30 minutes before the first seq read:
    // those of the seqs that ended in them, from the last that has any (a
    // seq of events only has none).
    const ends = records.map((r) => r.digest.span?.[1]).filter((t) => typeof t === 'number');
    if (from < list.length && ends.length) {
      const since = ends.reduce((a, b) => Math.max(a, b)) - FLOW_WINDOW_MS;
      const again = records.filter((r) => typeof r.digest.span?.[1] === 'number' && r.digest.span[1] >= since);
      for (const r of again) {
        const chunk = await fetchChunk(r.seq);
        read.chunks += 1;
        read.bytes += (r.key.bytes ?? 0) + (r.key.events ?? 0);
        const primer = createDigester({ rules, sources });
        // A static file holds no value a flow follows: its end is not read.
        for await (const entry of withBodies(row.id, project, Array.isArray(chunk.entries) ? chunk.entries : [], { tails: () => [] })) primer.prime(entry);
        primer.finish();
      }
    }
    // The rest, digested in order, read ahead (see readingAhead()).
    const rest = list.slice(from);
    const ahead = readingAhead(rest, fetchChunk);
    for (let k = 0; k < rest.length; k++) {
      const c = rest[k];
      const chunk = await ahead.take(k);
      ahead.done(k);
      read.chunks += 1;
      read.bytes += (c.bytes ?? 0) + (c.pages ?? 0) + (c.events ?? 0);
      const digester = createDigester({ rules, state, offset, sources });
      for (const page of Array.isArray(chunk.pages) ? chunk.pages : []) digester.addPage(page);
      // A snapshot's documents, from their blobs, a few at a time, before the entries that follow its events.
      for await (const event of withBodies(row.id, project, Array.isArray(chunk.events) ? chunk.events : [], { bodies: (e) => snapshotBodies(e, maxBody), tails: () => [] })) digester.addEvent(event);
      for await (const entry of withBodies(row.id, project, Array.isArray(chunk.entries) ? chunk.entries : [])) digester.addEntry(entry);
      const done = digester.finish();
      const record = { seq: c.seq, key: chunkKey(c), digest: JSON.parse(JSON.stringify(done.digest)), state: done.state };
      records.push(record);
      offset += record.digest.entries;
      state = record.state;
      if (row.status !== 'finished') await cache?.writeChunk(project, row.id, record);
    }
    // Seqs the capture no longer has.
    for (const old of previous) if (!list.some((c) => c.seq === old.seq)) await cache?.removeChunk(project, row.id, old.seq);
    return { records };
  }

  /** The digests of one capture, through its HAR download, read as one chunk. */
  async function byHar(row, project) {
    const res = await run(() => get(withProject(row.id, project)));
    const counted = { bytes: 0 };
    const stream = Readable.from(
      (async function* () {
        for await (const piece of res.body) {
          counted.bytes += piece.byteLength;
          yield piece;
        }
      })(),
    );
    let record;
    // A snapshot's documents are blobs, which a download never puts back: read them, on a server that serves them.
    const onEvent = (await offered()).blob ? (event) => Promise.all(snapshotBodies(event, maxBody).map((holder) => putBack(row.id, project, holder))) : null;
    try {
      record = await digestHar(stream, rules, { onEvent });
    } catch (err) {
      if (err instanceof CliError) throw err;
      fail(`the HAR download of ${plain(row.id, 120)}: ${printable(err.message, 300)}`);
    }
    read.chunks += 1;
    read.bytes += counted.bytes;
    return { records: [{ seq: 0, key: { har: true }, digest: record.digest, state: record.state }] };
  }

  /**
   * The digests of the captures of `project` in `rows` (listing rows), each
   * { id, startedAt, endedAt, status, entries, digests, seqs }, `seqs` the
   * seq each digest is of, 0 for one of a whole HAR download. `refresh` is a
   * set of ids, or 'all', to read again whatever the cache holds.
   */
  async function readCaptures(project, rows, { refresh = new Set() } = {}) {
    const out = [];
    for (const row of rows) {
      const again = refresh === 'all' || refresh.has(row.id);
      const cached = again ? null : await cache?.readCapture(project, row.id);
      if (cached && sameKey(cached.key, keyOf(row))) {
        read.cached += 1;
        out.push({ ...meta(row), digests: cached.chunks.map((c) => c.digest), seqs: cached.chunks.map((c) => c.seq) });
        continue;
      }
      read.read += 1;
      let done;
      if (await chunkViews()) {
        const previous = again ? [] : cached?.chunks?.filter((c) => c.key && !c.key.har) ?? (await cache?.readChunks(project, row.id)) ?? [];
        done = await byChunks(row, project, previous, again);
      } else {
        done = await byHar(row, project);
      }
      const { records } = done;
      if (row.status === 'finished' || !(await chunkViews())) await cache?.writeCapture(project, row.id, { key: keyOf(row), chunks: records });
      out.push({ ...meta(row), digests: records.map((r) => r.digest), seqs: records.map((r) => r.seq) });
    }
    return out;
  }

  /**
   * Every page, entry and event of capture `row` of `project`, in seq order,
   * as harItems() gives a HAR's (har-split.mjs): { kind, value, n }, an
   * entry's `n` its place in the capture, as view=index numbers it. Through
   * the chunk views when the server offers them, read READ_AHEAD seqs ahead,
   * each chunk's pages, then its entries, then its events, the bodies
   * `bodies(entry)` gives of an entry, blob references, put back from their
   * blobs (see putBack()); else through the HAR download, read a piece at a
   * time. onStart({ via, chunks }) is told which, before the first item. The
   * export of a capture reads it so.
   */
  async function* items(row, project, { bodies = (entry) => wantedBodies(entry, maxBody), onStart = () => {} } = {}) {
    // What is read ahead is given up once the reader of the items stops, as when writing failed.
    const stop = new AbortController();
    const { signal } = stop;
    try {
      if (!(await chunkViews())) {
        onStart({ via: 'har', chunks: null });
        const res = await run(() => get(withProject(row.id, project), { signal }));
        async function* counted() {
          for await (const piece of res.body) {
            read.bytes += piece.byteLength;
            yield piece;
          }
        }
        try {
          yield* harItems(counted());
        } catch (err) {
          if (err instanceof CliError) throw err;
          fail(`the HAR download of ${plain(row.id, 120)}: ${printable(err.message, 300)}`);
        }
        read.chunks += 1;
        return;
      }
      const { chunks } = await getJson(withProject(row.id, project, '&view=chunks'), { signal });
      const list = (Array.isArray(chunks) ? chunks : []).filter((c) => Number.isSafeInteger(c?.seq)).sort((a, b) => a.seq - b.seq);
      onStart({ via: 'chunks', chunks: list.length });
      const ahead = readingAhead(list, (seq) => getJson(withProject(row.id, project, `&view=chunk&seq=${seq}`), { signal }));
      let offset = 0;
      for (let k = 0; k < list.length; k++) {
        const chunk = await ahead.take(k);
        read.chunks += 1;
        read.bytes += (list[k].bytes ?? 0) + (list[k].pages ?? 0) + (list[k].events ?? 0);
        for (const page of Array.isArray(chunk.pages) ? chunk.pages : []) yield { kind: 'page', value: page };
        const entries = Array.isArray(chunk.entries) ? chunk.entries : [];
        let i = 0;
        for await (const entry of withBodies(row.id, project, entries, { bodies, tails: () => [], signal })) yield { kind: 'entry', value: entry, n: offset + i++ };
        for (const event of Array.isArray(chunk.events) ? chunk.events : []) yield { kind: 'event', value: event };
        offset += entries.length;
        ahead.done(k);
      }
    } finally {
      stop.abort();
    }
  }

  return { listing, readCaptures, items, blobBytes, servesBlobs, read };
}

const meta = (row) => ({ id: row.id, startedAt: row.startedAt ?? null, endedAt: row.endedAt ?? null, status: row.status ?? null, entries: row.entries ?? null, policy: row.policy ?? null });

/**
 * A HAR, from a stream of its bytes, as one chunk's digest: { digest,
 * state, capture }, `capture` its log._capture. `onEvent(event)`, when
 * given, is awaited before each event is digested, as the reader puts a
 * snapshot's documents back.
 */
export async function digestHar(stream, rules, { onEvent = null } = {}) {
  const digester = createDigester({ rules });
  let capture = null;
  for await (const item of harItems(stream)) {
    if (item.kind === 'entry') digester.addEntry(item.value);
    else if (item.kind === 'page') digester.addPage(item.value);
    else if (item.kind === 'event') {
      if (onEvent) await onEvent(item.value);
      digester.addEvent(item.value);
    }
    else if (item.kind === 'member' && item.name === '_capture' && item.value && typeof item.value === 'object') capture = item.value;
  }
  const done = digester.finish();
  return { digest: JSON.parse(JSON.stringify(done.digest)), state: done.state, capture };
}

/**
 * A local HAR file read as a capture: { id, project, startedAt, endedAt,
 * status, entries, digests }. A HAR is anyone's: the id and project its
 * _capture names are taken when they are names as the protocol allows
 * them, else the id is the file's name and the project null.
 */
export async function readHarFile(file, rules) {
  let record;
  try {
    record = await digestHar(createReadStream(file), rules);
  } catch (err) {
    fail(`${file}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
  }
  const c = record.capture ?? {};
  const name = String(file).split(/[\\/]/).pop().replace(/\.har$/i, '');
  // Its times are kept only when they are times.
  const time = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);
  const policy = c.policy && typeof c.policy === 'object' && !Array.isArray(c.policy) ? c.policy : null;
  return { id: isName(c.id) ? c.id : name, project: isName(c.project) ? c.project : null, startedAt: time(c.startedAt), endedAt: time(c.endedAt), status: 'file', entries: record.digest.entries, policy, digests: [record.digest] };
}
