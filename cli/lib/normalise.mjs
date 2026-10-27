// The shared reader normaliser: how a reader of a capture reads its HAR
// entries, so that the readers that use it read them the same way.
// `netcapture entry` reads a live channel through it, and the browser tests
// and scripts read a downloaded HAR with it (docs/cli.md, Reading entries);
// the other commands and the web UI show entries as stored. Recording keeps
// the facts Chrome reported; this turns them into what a reader means:
//
//   - A live channel, a WebSocket or an EventSource's stream, is recorded as
//     it happens: a handshake entry (`_segment: 0`) and segments of its frames
//     (`_segment: 1, 2, ...`; docs/extension.md, Live channels). Its entries
//     are joined into one, in the place of its first, as release 1.0
//     recorded a socket: its handshake's request and response, every frame
//     in order, and a duration to the end of its last segment. A frame an
//     upload left out of a segment, after a 413, is a placeholder in its
//     place, so that the i-th frame joined is the channel's i-th, as
//     `_masked` places and value links count them.
//   - A 304 that revalidated a cached response carries the body Chrome kept,
//     and no Content-Type. With a body, it is read as the 200 it stands for,
//     marked `_revalidated: true`.
//   - A response with a body and no Content-Type header gets one from
//     Chrome's mimeType, with charset=utf-8 for a text body, which Chrome
//     decoded.
//
// Pure, with no I/O: entries in, new entries out; nothing given is modified.
// Entries are data a page and a client wrote, so anything that is not as
// capture.js writes it is read as it is, and nothing here throws on it.

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const FRAME_KEYS = ['_webSocketMessages', '_eventSourceMessages'];
/**
 * The most frames left out of one segment that are put back as
 * placeholders. capture.js ends a segment at 500 frames (SEGMENTS there), so
 * a cut leaves out at most as many; a count over twice that is not one it
 * wrote, and is added up but not filled in, so that a made-up count cannot
 * have a reader make millions of placeholders.
 */
const DROPPED_FILLED_MAX = 1000;

/** Whether `entry` is an entry of a live channel, as capture.js writes one: its handshake or a segment. */
export const isSegment = (entry) => isObject(entry) && Number.isSafeInteger(entry._segment) && entry._segment >= 0 && typeof entry._requestId === 'string' && entry._requestId !== '';

/** The channel a segment belongs to: its tab, its request id and its type. */
const channelOf = (entry) => JSON.stringify([entry._tabId ?? null, entry._requestId, entry._resourceType ?? null]);

/** When an entry starts and ends, in milliseconds since the epoch, or null for what is not a number. */
function spanOf(entry) {
  const start = Date.parse(entry.startedDateTime);
  const time = Number(entry.time);
  if (!Number.isFinite(start) || !Number.isFinite(time)) return null;
  return { start, end: start + Math.max(0, time) };
}

/** `place`, a `_masked` item's `at`, with a frame's index moved on by `offset`. */
const rebased = (place, offset) => (offset && typeof place === 'string' ? place.replace(/^frame:(\d+)/, (_, n) => `frame:${Number(n) + offset}`) : place);

/**
 * The entries of one live channel, `entries`, joined into one: its first
 * segment by `_segment` (its handshake, `_segment: 0`, when it is there)
 * with every frame or message of them all, in order, `time` running to the
 * end of the last, `timings.receive` by as much, and the `_error` of the
 * last that has one. A frame cut from a segment to fit an upload, which
 * its `_webSocketMessagesDropped` or `_eventSourceMessagesDropped` counts,
 * is `{ _dropped: true }` in its place, after the frames the segment kept,
 * so that frame i of the channel is frame i of the list. `_masked` lists
 * each place once, a frame's counted from the channel's first frame, frames
 * left out included. `_segments` says how many entries were joined,
 * and `_segmentsMissing` how many numbers from 0 to the last are not there,
 * when any is not. A segment there twice is joined once.
 */
export function joinChannel(entries) {
  const bySegment = new Map();
  for (const entry of entries) if (isSegment(entry) && !bySegment.has(entry._segment)) bySegment.set(entry._segment, entry);
  const pieces = [...bySegment.values()].sort((a, b) => a._segment - b._segment);
  if (!pieces.length) return null;
  const [base] = pieces;
  const { _segment: _first, ...joined } = base;

  const frames = new Map(FRAME_KEYS.map((key) => [key, []]));
  const dropped = new Map();
  const masked = [];
  const seen = new Set();
  let error = base._error;
  let end = spanOf(base)?.end ?? null;
  for (const piece of pieces) {
    // A frame's place in a segment is counted from that segment's first,
    // and in the channel from its first, placeholders included.
    const offset = FRAME_KEYS.reduce((n, key) => n + frames.get(key).length, 0);
    for (const item of Array.isArray(piece._masked) ? piece._masked : []) {
      const place = isObject(item) ? { ...item, at: rebased(item.at, offset) } : item;
      const key = JSON.stringify(place);
      if (seen.has(key)) continue;
      seen.add(key);
      masked.push(place);
    }
    for (const key of FRAME_KEYS) {
      // One at a time: a list spread into push() is limited by how many
      // arguments a call takes, which a long segment from another tool is over.
      const list = frames.get(key);
      if (Array.isArray(piece[key])) for (const frame of piece[key]) list.push(frame);
      // A cut keeps a segment's first frames, and leaves out the rest.
      const count = Number(piece[`${key}Dropped`]);
      if (!Number.isSafeInteger(count) || count <= 0) continue;
      dropped.set(key, (dropped.get(key) ?? 0) + count);
      if (count <= DROPPED_FILLED_MAX) for (let i = 0; i < count; i++) list.push({ _dropped: true });
    }
    if (piece._error !== undefined) error = piece._error;
    const span = spanOf(piece);
    if (span && (end === null || span.end > end)) end = span.end;
  }

  for (const key of FRAME_KEYS) {
    if (dropped.has(key) || pieces.some((piece) => key in piece)) joined[key] = frames.get(key);
    if (dropped.has(key)) joined[`${key}Dropped`] = dropped.get(key);
  }
  if (masked.length) joined._masked = masked;
  else delete joined._masked;
  if (error !== undefined) joined._error = error;

  const start = spanOf(base)?.start;
  if (start !== undefined && end !== null) {
    const time = end - start;
    const extra = time - Math.max(0, Number(base.time));
    joined.time = time;
    if (isObject(base.timings)) {
      const receive = Number(base.timings.receive);
      joined.timings = { ...base.timings, receive: (Number.isFinite(receive) && receive > 0 ? receive : 0) + extra };
    }
  }
  joined._segments = pieces.length;
  const missing = pieces.at(-1)._segment + 1 - pieces.length;
  if (missing > 0) joined._segmentsMissing = missing;
  return joined;
}

/** The value of an entry's response header `name`, in any letter case, or undefined. */
const headerValue = (headers, name) =>
  Array.isArray(headers) ? headers.find((h) => isObject(h) && typeof h.name === 'string' && h.name.toLowerCase() === name)?.value : undefined;

/**
 * `entry` as a reader takes it: a 304 with a stored body read as a 200,
 * marked `_revalidated: true`, and a response with a body and no
 * Content-Type given one from `content.mimeType`, with `charset=utf-8` for
 * a text body. Any other entry, and anything that is not an entry, is given
 * back as it is.
 */
export function normaliseEntry(entry) {
  const response = isObject(entry) ? entry.response : null;
  const content = isObject(response) ? response.content : null;
  if (!isObject(content) || typeof content.text !== 'string' || content.text === '') return entry;
  const revalidated = response.status === 304;
  const mimeType = typeof content.mimeType === 'string' ? content.mimeType.trim() : '';
  const typed = headerValue(response.headers, 'content-type') !== undefined || mimeType === '' || mimeType === 'x-unknown';
  if (!revalidated && typed) return entry;
  const read = { ...response };
  if (!typed) {
    const charset = content.encoding === 'base64' || /;\s*charset=/i.test(mimeType) ? '' : '; charset=utf-8';
    read.headers = [...(Array.isArray(response.headers) ? response.headers : []), { name: 'Content-Type', value: `${mimeType}${charset}` }];
  }
  if (revalidated) {
    read.status = 200;
    read.statusText = 'OK';
  }
  return { ...entry, response: read, ...(revalidated ? { _revalidated: true } : {}) };
}

/**
 * A HAR's entries as a reader takes them: each live channel's entries joined
 * into one, in the place of its first (see joinChannel()), and every entry
 * as normaliseEntry() gives it. Entries that are not a channel's keep their
 * order.
 */
export function normaliseEntries(entries) {
  if (!Array.isArray(entries)) return entries;
  const channels = new Map();
  for (const entry of entries) {
    if (!isSegment(entry)) continue;
    const key = channelOf(entry);
    if (channels.has(key)) channels.get(key).push(entry);
    else channels.set(key, [entry]);
  }
  const out = [];
  const placed = new Set();
  for (const entry of entries) {
    if (!isSegment(entry)) {
      out.push(normaliseEntry(entry));
      continue;
    }
    const key = channelOf(entry);
    if (placed.has(key)) continue;
    placed.add(key);
    out.push(normaliseEntry(joinChannel(channels.get(key))));
  }
  return out;
}

/** `har` with its `log.entries` as normaliseEntries() gives them, and the rest of it as it was. */
export function normaliseHar(har) {
  if (!isObject(har) || !isObject(har.log) || !Array.isArray(har.log.entries)) return har;
  return { ...har, log: { ...har.log, entries: normaliseEntries(har.log.entries) } };
}
