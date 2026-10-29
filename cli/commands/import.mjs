// `netcapture import`: uploads a HAR file produced elsewhere (for example a
// DevTools export, or a HAR a netcapture server wrote) so that it can be
// read with the same commands as a recorded capture.
//
// To a server with the blobs feature, a body of BLOB_MIN_BYTES or more is
// uploaded once as a blob of the project and referred to from its entry, as
// a client stores it there (docs/protocol.md, Feature `blobs`): `have` first,
// for the blobs a chunk refers to that the import has not met yet, then each
// one the project lacks, two at a time, then the chunk. Whatever the server
// does not take as a blob goes inline, as every body goes to a server
// without the feature, so that the capture always holds every body the file
// does.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { gzipSync } from 'node:zlib';

import { PROTOCOL_VERSION, fail, fetchIdle } from '../lib/client.mjs';
import { fmtBytes } from '../lib/format.mjs';

/** The smallest body stored as a blob, in bytes: of its UTF-8 text, or of what its base64 decodes to. */
export const BLOB_MIN_BYTES = 65_536;
/** What a blob op leaves of a server's limit for the rest of the request, as a client keeps it. */
const BLOB_OP_MARGIN = 65_536;
/** How many blobs are uploaded at once. */
const BLOB_UPLOADS = 2;
/** How many times a request the storage was too busy for (503) is sent again, and the longest wait between. */
const BUSY_RETRIES = 3;
const BUSY_WAIT_MAX_S = 60;

/**
 * A body as a blob reference, or null when it stays inline: `holder` is a
 * response's `content` or a request's `postData`, whose `encoding` or
 * `_encoding` says its text is base64. A body becomes a blob when it is at
 * least BLOB_MIN_BYTES, its text is well-formed Unicode, which has a UTF-8
 * encoding, and its base64, when it is, is the one the server will write
 * back, so that a download gives it as the file had it. The reference keeps
 * every member of the body but `text`, and the `_blobMissing` a read wrote,
 * and gains `_blob`: { digest, bytes }. A `_blob` beside the text, as a
 * download gives it, is replaced with the digest of the text.
 */
export function blobOf(holder, base64) {
  if (!holder || typeof holder !== 'object' || typeof holder.text !== 'string') return null;
  let bytes;
  if (base64) {
    bytes = Buffer.from(holder.text, 'base64');
    if (bytes.toString('base64') !== holder.text) return null;
  } else {
    if (!holder.text.isWellFormed()) return null;
    bytes = Buffer.from(holder.text, 'utf8');
  }
  if (bytes.length < BLOB_MIN_BYTES) return null;
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const { text, _blob, _blobMissing, ...kept } = holder;
  return { digest, bytes: bytes.length, reference: { ...kept, _blob: { digest, bytes: bytes.length } }, upload: base64 ? { data: text } : { text } };
}

/**
 * Whether a body's text is base64, as the servers decide it when they put a
 * blob back (docs/protocol.md, Reads): `encoding` or `_encoding` is
 * "base64", on a response's content and on a request's postData alike. A
 * HAR from another tool can mark either either way, and a blob of the text
 * itself would be read back as base64 of it.
 */
const isBase64 = (holder) => holder?.encoding === 'base64' || holder?._encoding === 'base64';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** Whether a body is a reference, as docs/protocol.md defines one: a well-formed `_blob`, and no `text` member. */
const isReference = (holder) =>
  holder !== null && typeof holder === 'object' && !('text' in holder) && holder._blob !== null && typeof holder._blob === 'object' &&
  typeof holder._blob.digest === 'string' && DIGEST.test(holder._blob.digest) && Number.isSafeInteger(holder._blob.bytes) && holder._blob.bytes >= 0;

/** The distinct digests the references of `entries` name, as a server counts them in a chunk's `refs`. */
export const referencedBy = (entries) =>
  new Set(entries.flatMap((e) => [e?.response?.content, e?.request?.postData].filter(isReference).map((holder) => holder._blob.digest)));

/** A body that is a reference already (a `_blob` and no `text`), without the `_blobMissing` a read wrote, which the server writes again. */
const withoutMarker = (holder) => {
  if (!holder || typeof holder !== 'object' || 'text' in holder || !holder._blob || !('_blobMissing' in holder)) return holder;
  const { _blobMissing, ...kept } = holder;
  return kept;
};

export async function importFile({ client, flag }, file) {
  const har = JSON.parse(readFileSync(file, 'utf8'));
  const entries = har?.log?.entries;
  if (!Array.isArray(entries)) fail(`${file} does not look like a HAR (no log.entries)`);

  const project = flag('project') || process.env.NETCAPTURE_PROJECT || 'default';
  const label = flag('label', basename(file).replace(/\.har$/i, ''));
  const stamp = (entries[0]?.startedDateTime || new Date().toISOString())
    .replace(/[-:]/g, '')
    .replace(/\..+/, '')
    .replace('T', '-');
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const id = `${stamp}-imported-${slug || 'har'}`;

  // Handshake before sending anything, as the recorder does, to learn the
  // server's chunk limit and features. Best effort: a server that does not
  // answer keeps the conservative default below, and is sent no feature.
  let target = 1_500_000;
  let maxChunkBytes = 0;
  let features = [];
  try {
    const caps = await (await fetchIdle(`${client.base}/api/ingest`, {}, { what: '/api/ingest' })).json();
    if (Number(caps.maxChunkBytes) > 0) {
      maxChunkBytes = Number(caps.maxChunkBytes);
      target = Math.min(target, maxChunkBytes);
    }
    if (Array.isArray(caps.features)) features = caps.features;
    if (Number(caps.protocol) && Number(caps.protocol) !== PROTOCOL_VERSION) {
      console.error(`warning: server protocol is ${caps.protocol}, this CLI implements ${PROTOCOL_VERSION}`);
    }
  } catch {
    /* not fatal: the POSTs below report what is wrong */
  }

  /**
   * Sends one op, and resolves to { status, body }: the body `{}` when it is
   * not JSON. A 503, the storage asking to be retried later, is sent again
   * after the wait it asks for, up to BUSY_RETRIES times.
   */
  const request = async (payload) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${client.base}/api/ingest`, {
        method: 'POST',
        headers: {
          ...client.auth,
          'content-type': 'application/octet-stream',
          'x-netcapture-encoding': 'gzip',
          'x-netcapture-protocol': String(PROTOCOL_VERSION),
        },
        body: gzipSync(JSON.stringify(payload)),
      });
      if (res.status === 503 && attempt < BUSY_RETRIES) {
        const body = await res.json().catch(() => ({}));
        const asked = Number.isFinite(body?.retryAfter) ? body.retryAfter : Number(res.headers.get('retry-after'));
        const wait = Math.min(BUSY_WAIT_MAX_S, Number.isFinite(asked) && asked > 0 ? asked : 1);
        await new Promise((done) => setTimeout(done, wait * 1000));
        continue;
      }
      // Any 413 counts, JSON body or not: a proxy in front of the server can
      // refuse a body itself and will not answer in the protocol's format.
      if (res.status === 413) {
        await res.body?.cancel();
        return { status: 413, body: null };
      }
      return { status: res.status, body: res.ok ? await res.json().catch(() => ({})) : await res.text() };
    }
  };
  /** Resolves to the server's reply, or to null on a 413 so the caller can send less; stops on any other refusal. */
  const post = async (payload) => {
    const { status, body } = await request(payload);
    if (status === 413) return null;
    if (status < 200 || status > 299) fail(`${status}: ${String(body).slice(0, 300)}`);
    return body;
  };

  // A HAR that a netcapture server wrote carries its capture's metadata, and
  // with it the policy it was recorded under, which the new capture keeps on
  // a server that lists the policy feature.
  const policy = har.log._capture?.policy;
  const keepPolicy = features.includes('policy') && policy !== null && typeof policy === 'object' && !Array.isArray(policy);

  await post({
    op: 'start',
    captureId: id,
    project,
    label,
    startedAt: entries[0]?.startedDateTime || new Date().toISOString(),
    userAgent: har.log.browser?.name
      ? `${har.log.browser.name} ${har.log.browser.version ?? ''}`
      : 'imported',
    scope: 'imported',
    bodies: 'as-recorded',
    ...(keepPolicy ? { policy } : {}),
  });

  // A HAR that a netcapture server wrote also carries the capture's page
  // activity, `log._events`, which goes to a server that lists the events
  // feature, on chunks of their own after the entries' chunks. A server
  // without the feature is sent none, and the file's events are not imported.
  const events = Array.isArray(har.log._events) ? har.log._events : [];
  const sendEvents = events.length > 0 && features.includes('events');
  if (events.length && !sendEvents) {
    console.error(
      `note: this server does not store page activity (no "events" feature), so the file's ${events.length} events are not imported`,
    );
  }

  // --- blobs -----------------------------------------------------------------
  // Each entry goes to the batches as { entry, parts }: its body and its
  // request's body as blob references, those of them that are blobs. A part
  // goes as a reference once the server has its blob, and inline otherwise.
  let blobs = features.includes('blobs') && maxChunkBytes > 0;
  /** The digests the project has: `have` found them, or they were uploaded. */
  const present = new Set();
  /** The digests the server refused as blobs, whose bodies go inline. */
  const refusedBlobs = new Set();
  /** The distinct blobs the capture refers to, by digest, with their size. */
  const referenced = new Map();
  /** The digests `have` found the project had before the import. */
  const hadBefore = new Set();

  const itemOf = (entry) => {
    const parts = {};
    if (blobs) {
      const content = blobOf(entry?.response?.content, isBase64(entry?.response?.content));
      const postData = blobOf(entry?.request?.postData, isBase64(entry?.request?.postData));
      // Its op, with every member, must fit the server's limit, less what a client keeps for the rest of a request.
      const fits = (part) => {
        if (!part) return null;
        const op = { op: 'blob', captureId: id, project, digest: part.digest, bytes: part.bytes, ...part.upload };
        return Buffer.byteLength(JSON.stringify(op)) <= maxChunkBytes - BLOB_OP_MARGIN ? part : null;
      };
      if (fits(content)) parts.content = content;
      if (fits(postData)) parts.postData = postData;
    }
    return { entry, parts };
  };
  /** The entry to send: each part a reference when `asReference(part)`, inline otherwise; a reference the file holds without its read marker. */
  const build = ({ entry, parts }, asReference) => {
    const content = parts.content && asReference(parts.content) ? parts.content.reference : blobs ? withoutMarker(entry?.response?.content) : entry?.response?.content;
    const postData = parts.postData && asReference(parts.postData) ? parts.postData.reference : blobs ? withoutMarker(entry?.request?.postData) : entry?.request?.postData;
    if (content === entry?.response?.content && postData === entry?.request?.postData) return entry;
    return {
      ...entry,
      ...(postData !== entry?.request?.postData ? { request: { ...entry.request, postData } } : {}),
      ...(content !== entry?.response?.content ? { response: { ...entry.response, content } } : {}),
    };
  };
  const inline = (item) => item.entry;

  /** Makes sure the project has the blobs `items` refer to: `have`, then the uploads of those it lacks. */
  const provide = async (items) => {
    const parts = new Map();
    for (const item of items) for (const part of Object.values(item.parts)) if (!present.has(part.digest) && !refusedBlobs.has(part.digest)) parts.set(part.digest, part);
    const asked = [...parts.keys()];
    const missing = new Set();
    for (let i = 0; i < asked.length && blobs; i += 100) {
      const reply = await request({ op: 'have', captureId: id, project, digests: asked.slice(i, i + 100) });
      if (reply.status !== 200 || !Array.isArray(reply.body?.missing)) {
        if (reply.status >= 500) fail(`${reply.status}: ${String(reply.body).slice(0, 300)}`);
        // An op the server does not know, as from one that stopped offering
        // blobs since the handshake: every body goes inline from here on.
        blobs = false;
        console.error(`\nnote: the server does not take blobs (have: ${reply.status}), so every body is uploaded inline`);
        return;
      }
      for (const digest of reply.body.missing) missing.add(digest);
    }
    for (const digest of asked) {
      if (missing.has(digest)) continue;
      present.add(digest);
      hadBefore.add(digest);
    }
    const uploads = [...missing].filter((digest) => parts.has(digest));
    let next = 0;
    const uploader = async () => {
      while (next < uploads.length) {
        const part = parts.get(uploads[next++]);
        const reply = await request({ op: 'blob', captureId: id, project, digest: part.digest, bytes: part.bytes, ...part.upload });
        if (reply.status === 200) present.add(part.digest);
        else if (reply.status === 400 || reply.status === 413) refusedBlobs.add(part.digest);
        else fail(`${reply.status}: ${String(reply.body).slice(0, 300)}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(BLOB_UPLOADS, uploads.length) }, uploader));
  };

  // Same chunking rule as the extension: whole entries, about 1.5 MB of JSON at
  // a time or the smaller maxChunkBytes the server asked for, so no single
  // request approaches the body limit. Events are cut the same way.
  let seq = 0;
  let stored = 0;
  let eventsRefused = false;
  const pages = har.log.pages ?? [];
  const send = async (field, batch) => {
    if (!batch.length || eventsRefused) return;
    let items = batch;
    let refs = 0;
    if (field === 'entries') {
      if (blobs) await provide(batch);
      const asReference = (part) => blobs && present.has(part.digest);
      items = batch.map((item) => build(item, asReference));
      // A server counts every reference, those the file held already among them.
      refs = blobs ? referencedBy(items).size : 0;
    }
    const chunk = (entriesOf) => ({
      op: 'chunk',
      captureId: id,
      project,
      seq: seq + 1,
      entries: field === 'entries' ? entriesOf : [],
      pages: seq === 0 ? pages : [],
      ...(field === 'events' ? { events: batch } : {}),
    });
    let reply = await post(chunk(items));
    if (reply && refs && reply.refs !== refs) {
      // The server did not take the references for references, as one whose
      // operator turned the feature off since the handshake: the seq is sent
      // again with its bodies inline, once, and no more blobs are used.
      blobs = false;
      const counted = typeof reply.refs === 'number' ? `counted ${reply.refs} of ${refs}` : 'had no refs count';
      console.error(`\nwarning: the server did not count the blobs chunk ${seq + 1} refers to (its reply ${counted}), so it is sent again, and every body from here on, inline`);
      items = batch.map((item) => build(item, () => false));
      refs = 0;
      reply = await post(chunk(items));
    }
    if (!reply) {
      // Too large for this server: split the batch and retry. A batch of one
      // cannot be split further, so report it rather than loop.
      if (batch.length === 1) {
        const what = field === 'entries' ? `request ${batch[0]?.entry?.request?.url ?? '?'}` : `event ${batch[0]?.id ?? '?'}`;
        fail(`\n${what} is larger than this server accepts in one chunk`);
      }
      const half = Math.ceil(batch.length / 2);
      await send(field, batch.slice(0, half));
      await send(field, batch.slice(half));
      return;
    }
    if (field === 'entries' && refs) {
      for (const item of batch) for (const part of Object.values(item.parts)) if (present.has(part.digest)) referenced.set(part.digest, part.bytes);
    }
    seq += 1;
    process.stdout.write(`\r  ${seq} chunks uploaded   `);
    if (field !== 'events') return;
    // The reply counts the events stored. A reply without a count equal to
    // the number sent is from a server that did not keep them, as when its
    // operator turned the feature off after the handshake: it is sent no
    // more, as the extension does (docs/protocol.md, events).
    if (reply.events === batch.length) {
      stored += batch.length;
      return;
    }
    eventsRefused = true;
    const counted = typeof reply.events === 'number' ? `counted ${reply.events} of ${batch.length}` : 'had no events count';
    console.error(
      `\nwarning: the server did not store the events it was sent (its reply ${counted}), ` +
        `so ${events.length - stored} of the file's ${events.length} events are not imported`,
    );
  };
  const upload = async (field, items, sizeOf) => {
    let batch = [];
    let bytes = 0;
    for (const item of items) {
      batch.push(item);
      bytes += JSON.stringify(sizeOf(item) ?? null).length;
      if (bytes >= target) {
        await send(field, batch);
        batch = [];
        bytes = 0;
      }
    }
    await send(field, batch);
  };
  // An entry is measured as it will go: with its blobs as references.
  await upload('entries', entries.map(itemOf), (item) => (blobs ? build(item, () => true) : inline(item)));
  if (sendEvents) await upload('events', events, (event) => event);
  // The finish gives the file's number of events even when some were not
  // stored, so that a reader comparing it with what is stored sees the gap.
  await post({
    op: 'finish',
    captureId: id,
    project,
    endedAt: new Date().toISOString(),
    entries: entries.length,
    chunks: seq,
    ...(sendEvents ? { events: events.length } : {}),
  });
  process.stdout.write('\n');
  if (referenced.size) {
    const bytes = [...referenced.values()].reduce((sum, n) => sum + n, 0);
    const already = [...referenced.keys()].filter((digest) => hadBefore.has(digest)).length;
    console.log(`  ${referenced.size === 1 ? '1 body as a blob' : `${referenced.size} bodies as blobs`} (${fmtBytes(bytes)}; ${already} already stored)`);
  }
  console.log(`${id}  [${project}]  ${entries.length} requests${sendEvents ? `  ${stored} events` : ''}`);
}
