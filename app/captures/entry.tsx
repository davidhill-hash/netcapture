'use client';

// One request of a capture, whole: its entry, as `netcapture entry` prints
// it, or a live channel's entries joined into one by cli/lib/normalise.mjs,
// its handshake and every segment of its frames, as the CLI joins them.
// Shown from the Requests tab and from the Timeline. Every string in it came
// from a recorded page or server, and is rendered as React text.

import { useEffect, useRef, useState } from 'react';

import { joinChannel } from '../../cli/lib/normalise.mjs';
import type { TimelineRequest } from '../../cli/timeline.mjs';
import { ApiError, apiJson } from './api';
import { ErrorLine, NOTE, QUIET_BUTTON } from './ui';

/** Characters of a request or response body shown before truncation. */
const BODY_LIMIT = 20_000;
/** How many of a channel's entries are read at once. */
const READS = 4;

interface EntryResponse {
  capture: string;
  n: number;
  entry: unknown;
}

/** The entries of rows `ns`, in their order, at most READS read at once. */
async function readEntries(secret: string, base: string, ns: readonly number[]): Promise<unknown[]> {
  const out: unknown[] = new Array(ns.length);
  let next = 0;
  const worker = async () => {
    while (next < ns.length) {
      const i = next++;
      out[i] = (await apiJson<EntryResponse>(secret, `${base}&view=entry&n=${ns[i]}`)).entry;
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

  useEffect(() => {
    let live = true;
    setEntry(null);
    setError(null);
    setBusy(true);
    // The panel can open below a long list, so it is scrolled into view.
    requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    readEntries(secret, base, rows)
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
  }, [secret, base, rows, joined, onRefused]);

  const trimmed = trimBodies(entry);
  return (
    <div ref={panel} style={{ margin: '10px 0 14px' }} data-panel="entry">
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 14 }}>
          {joined ? `channel r${request.r}: ${rows.length} entries joined` : `entry ${request.r}`}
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
              A live channel is recorded as its handshake, then segments of its frames. They are joined here as{' '}
              <code>netcapture entry {id} {request.r}</code> joins them.
            </p>
          ) : null}
          {trimmed.truncated ? (
            <p style={NOTE}>
              Bodies longer than {BODY_LIMIT.toLocaleString()} characters are truncated in this view. The full entry is
              available in the HAR file or with <code>netcapture entry {id} {request.r}</code>.
            </p>
          ) : null}
          <pre style={{ maxHeight: 480, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {JSON.stringify(trimmed.value, null, 2)}
          </pre>
        </>
      ) : null}
    </div>
  );
}

/**
 * Truncates the request and response bodies for display. Copies the objects
 * along the path it edits, so the entry itself is unchanged and re-rendering
 * does not truncate an already truncated value.
 */
function trimBodies(entry: unknown): { value: unknown; truncated: boolean } {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { value: entry, truncated: false };
  let truncated = false;
  const cut = (text: unknown): unknown => {
    if (typeof text !== 'string' || text.length <= BODY_LIMIT) return text;
    truncated = true;
    return `${text.slice(0, BODY_LIMIT)}… [${text.length - BODY_LIMIT} more characters]`;
  };

  const copy = { ...(entry as Record<string, unknown>) };

  const request = copy.request;
  if (request && typeof request === 'object') {
    const req = { ...(request as Record<string, unknown>) };
    const postData = req.postData;
    if (postData && typeof postData === 'object') {
      const post = { ...(postData as Record<string, unknown>) };
      post.text = cut(post.text);
      req.postData = post;
    }
    copy.request = req;
  }

  const response = copy.response;
  if (response && typeof response === 'object') {
    const res = { ...(response as Record<string, unknown>) };
    const content = res.content;
    if (content && typeof content === 'object') {
      const body = { ...(content as Record<string, unknown>) };
      body.text = cut(body.text);
      res.content = body;
    }
    copy.response = res;
  }

  return { value: copy, truncated };
}
