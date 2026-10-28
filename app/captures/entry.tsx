'use client';

// One request of a capture: its entry, as `netcapture entry` prints it, or a
// live channel's entries joined into one by cli/lib/normalise.mjs, its
// handshake and its segments of frames, as the CLI joins them. Shown from the
// Requests tab and from the Timeline. What it reads and draws is bounded
// (entry-view.ts): a channel's first entries, and bodies and frames cut, with
// a note of what was left out. Every string in it came from a recorded page
// or server, and is rendered as React text, its JSON with what would reorder
// or break a line written out as \u escapes.

import { useEffect, useRef, useState } from 'react';

import { joinChannel } from '../../cli/lib/normalise.mjs';
import type { TimelineRequest } from '../../cli/timeline.mjs';
import { ApiError, apiJson, apiStart } from './api';
import { BLOB_READ_BYTES, BODY_LIMIT, ENTRIES_READ, FRAME_LIMIT, FRAMES_SHOWN, blobBodies, entryReads, entryText, putBackStart, trimEntry } from './entry-view';
import { ErrorLine, NOTE, QUIET_BUTTON } from './ui';

/** How many of a channel's entries are read at once. */
const READS = 4;

interface EntryResponse {
  capture: string;
  n: number;
  entry: unknown;
}

/**
 * Whether the server lists view=blob, by its handshake, which needs no
 * secret: asked once a page, and only once an entry refers to a blob. A
 * server without it would answer view=blob with the HAR download.
 */
let blobView: Promise<boolean> | null = null;
function hasBlobView(): Promise<boolean> {
  blobView ??= fetch('/api/ingest')
    .then((res) => (res.ok ? res.json() : null))
    .then((caps: unknown) => {
      const views = caps && typeof caps === 'object' ? (caps as { views?: unknown }).views : undefined;
      return Array.isArray(views) && views.includes('blob');
    })
    .catch(() => {
      blobView = null;
      return false;
    });
  return blobView;
}

/**
 * The entry of row `n`, as stored (blobs=refs), with the start of each body
 * a blob holds read with view=blob and put back: no more of a blob than the
 * panel shows (BLOB_READ_BYTES), never the body of megabytes that
 * view=entry would put back whole only for the panel to cut it.
 */
async function readEntry(secret: string, base: string, n: number): Promise<unknown> {
  const { entry } = await apiJson<EntryResponse>(secret, `${base}&view=entry&n=${n}&blobs=refs`);
  const bodies = blobBodies(entry);
  if (!bodies.length || !(await hasBlobView())) return entry;
  for (const body of bodies) {
    const start = await apiStart(secret, `${base}&view=blob&digest=${body.digest}`, BLOB_READ_BYTES);
    putBackStart(body, start?.bytes ?? null, start?.whole ?? true);
  }
  return entry;
}

/** The entries of rows `ns`, in their order, at most READS read at once. */
async function readEntries(secret: string, base: string, ns: readonly number[]): Promise<unknown[]> {
  const out: unknown[] = new Array(ns.length);
  let next = 0;
  const worker = async () => {
    while (next < ns.length) {
      const i = next++;
      out[i] = await readEntry(secret, base, ns[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS, ns.length) }, worker));
  return out;
}

export function EntryPanel({
  secret,
  base,
  id,
  request,
  onClose,
  onRefused,
}: {
  secret: string;
  /** The capture's API path, with its project: `/api/captures/<id>?project=<project>`. */
  base: string;
  id: string;
  request: TimelineRequest;
  onClose: () => void;
  onRefused: () => void;
}) {
  const [entry, setEntry] = useState<unknown>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const rows = request.rows;
  const joined = rows.length > 1;
  const { read, left } = entryReads(rows);
  // Read again when the rows it reads change, as a Refresh can add a segment,
  // not whenever a Refresh rebuilds the request they belong to.
  const reading = read.join(',');

  useEffect(() => {
    let live = true;
    setEntry(null);
    setError(null);
    setBusy(true);
    // The panel can open below a long list, so it is scrolled into view.
    requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    readEntries(secret, base, read)
      .then((entries) => {
        if (!live) return;
        // A channel's entries joined as the CLI joins them; one that is not
        // a channel of segments, as an imported HAR can hold, entry by entry.
        setEntry(joined ? (joinChannel(entries) ?? entries) : entries[0]);
      })
      .catch((err: unknown) => {
        if (!live) return;
        if (err instanceof ApiError && err.status === 401) return onRefused();
        setError(err instanceof Error ? err.message : 'Could not read that entry.');
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
    // `read` is what `reading` spells.
  }, [secret, base, reading, joined, onRefused]);

  const trimmed = trimEntry(entry);
  const whole = <code>netcapture entry {id} {request.r}</code>;
  return (
    <div ref={panel} style={{ margin: '10px 0 14px' }} data-panel="entry">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 14 }}>
          {!joined
            ? `entry ${request.r}`
            : left
              ? `channel r${request.r}: the first ${read.length} of ${rows.length} entries joined`
              : `channel r${request.r}: ${rows.length} entries joined`}
        </strong>
        <button type="button" onClick={onClose} style={QUIET_BUTTON}>
          close
        </button>
      </div>
      {busy ? <p style={NOTE}>Loading…</p> : null}
      {error ? <ErrorLine text={error} /> : null}
      {!busy && !error && entry != null ? (
        <>
          {joined ? (
            <p style={NOTE}>
              A live channel is recorded as its handshake, then segments of its frames. They are joined here as {whole}{' '}
              joins them{left ? `, the first ${ENTRIES_READ} only: ${left.toLocaleString('en-US')} more are not read in this view` : ''}.
            </p>
          ) : null}
          {trimmed.truncated || trimmed.framesLeft || left ? (
            <p style={NOTE}>
              {trimmed.framesLeft
                ? `Only the first ${FRAMES_SHOWN} frames of a channel are shown here, ${trimmed.framesLeft.toLocaleString('en-US')} left out. `
                : ''}
              Bodies longer than {BODY_LIMIT.toLocaleString('en-US')} characters, and frames longer than{' '}
              {FRAME_LIMIT.toLocaleString('en-US')}, are truncated in this view. The full entry is available in the HAR file or
              with {whole}.
            </p>
          ) : null}
          <pre style={{ maxHeight: 480, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {entryText(trimmed.value)}
          </pre>
        </>
      ) : null}
    </div>
  );
}
