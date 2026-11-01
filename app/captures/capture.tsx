'use client';

// One capture: a header card with what it was recorded with (the policy
// line, as `netcapture index` prints it), then its Timeline and its
// Requests, and for a capture that recorded snapshots its Snapshots, each
// to view in a sandbox or download as a folder (snapshots.tsx). The Timeline
// is the CLI's (cli/timeline.mjs), and needs a server with the events views;
// without them, the Requests are all there
// is, as before. A capture opens on its Timeline when it recorded page
// activity, on its Requests otherwise (timeline-view.ts, openingTab()).
//
// Both tabs read one timeline, built from the capture's event rows and index
// rows, so a live channel's handshake and segments are one request in each.
// Refresh reads the index again and the events after the last it has. The
// index and the events are read apart: a capture whose events cannot be
// read shows its Requests, and its Timeline says why it has none. Every
// string from the capture is rendered as React text.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { EventRow } from '../../cli/lib/events.mjs';
import { printable } from '../../cli/lib/events.mjs';
import { policyLine } from '../../cli/lib/policy.mjs';
import { buildTimeline, type Timeline, type TimelineRequest } from '../../cli/timeline.mjs';
import { ApiError, aborted, apiJson } from './api';
import { EntryPanel } from './entry';
import { hasSnapshots, servesBlobs } from './snapshot-view';
import { SnapshotsTab } from './snapshots';
import { TimelineTab } from './timeline';
import { lastEvent, mergeEvents, openingTab, requestMatches, requestRows, type CaptureTab } from './timeline-view';
import {
  DANGER,
  ErrorLine,
  fmtBytes,
  fmtWhen,
  INPUT,
  MONO,
  MUTED,
  NOTE,
  QUIET_BUTTON,
  SCROLLER,
  Status,
  TABLE,
  TD,
  TH,
  type CaptureMeta,
} from './ui';

/** One line of `view=index`: everything about a request but its bodies, and the joins of the events feature. */
interface IndexRow {
  n: number;
  [member: string]: unknown;
}
interface IndexResponse {
  capture: CaptureMeta;
  count: number;
  entries: IndexRow[];
}
interface EventsResponse {
  capture: string;
  count: number;
  events: EventRow[];
}

/**
 * What a read of the capture gave: its index, and its event rows on a server
 * with the events views (`events` null without them, or when they could not
 * be read, which `eventsError` says). The index is read on its own, so that
 * a capture whose events cannot be read still shows its Requests.
 */
interface Read {
  index: IndexResponse;
  events: EventRow[] | null;
  eventCount: number;
  eventsError: string | null;
}

/** An events read that failed, as the capture view says it; a refused secret and an abort pass through, to end the view. */
function eventsFailure(err: unknown): { error: string } {
  if (aborted(err) || (err instanceof ApiError && err.status === 401)) throw err;
  return { error: err instanceof Error ? err.message : 'failed' };
}

/** The views this server lists, by its handshake, which needs no secret. A server that cannot say lists none. */
async function serverViews(signal?: AbortSignal): Promise<unknown[]> {
  const res = await fetch('/api/ingest', { signal });
  if (!res.ok) return [];
  const caps: unknown = await res.json().catch(() => null);
  const views = caps && typeof caps === 'object' ? (caps as { views?: unknown }).views : undefined;
  return Array.isArray(views) ? views : [];
}

export function Capture({
  secret,
  project,
  id,
  tab,
  onTab,
  onRefused,
}: {
  secret: string;
  project: string;
  id: string;
  /** The tab chosen, or null for the one the capture opens on. */
  tab: CaptureTab | null;
  onTab: (tab: CaptureTab) => void;
  onRefused: () => void;
}) {
  const [read, setRead] = useState<Read | null>(null);
  const [events, setEvents] = useState<boolean | null>(null);
  const [blobs, setBlobs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // The tab the capture opens on, decided once, by its first read: a
  // Refresh that brings page activity does not move a person off the tab
  // they are reading.
  const [opening, setOpening] = useState<CaptureTab>('requests');
  const base = `/api/captures/${encodeURIComponent(id)}?project=${encodeURIComponent(project)}`;
  // Only the latest read may write state: a slow one must not undo a Refresh.
  const run = useRef(0);

  const failed = useCallback(
    (err: unknown) => {
      if (aborted(err)) return;
      if (err instanceof ApiError && err.status === 401) return onRefused();
      setError(err instanceof Error ? err.message : 'Could not read the capture.');
    },
    [onRefused],
  );

  useEffect(() => {
    const controller = new AbortController();
    const mine = ++run.current;
    (async () => {
      const listed = await serverViews(controller.signal).catch((err: unknown) => {
        if (aborted(err)) throw err;
        return [] as unknown[];
      });
      const views = listed.includes('events');
      const [index, rows] = await Promise.all([
        apiJson<IndexResponse>(secret, `${base}&view=index`, { signal: controller.signal }),
        views ? apiJson<EventsResponse>(secret, `${base}&view=events`, { signal: controller.signal }).catch(eventsFailure) : Promise.resolve(null),
      ]);
      if (mine !== run.current) return;
      setEvents(views);
      setBlobs(servesBlobs(listed));
      setRead(
        rows && 'error' in rows
          ? { index, events: null, eventCount: 0, eventsError: rows.error }
          : { index, events: rows ? rows.events : null, eventCount: rows?.count ?? 0, eventsError: null },
      );
      // A capture whose events could not be read opens on what could be.
      setOpening(rows && !('error' in rows) ? openingTab(index.capture, rows.events) : 'requests');
    })().catch(failed);
    return () => controller.abort();
  }, [secret, base, failed]);

  const refresh = useCallback(async () => {
    if (!read) return;
    const mine = ++run.current;
    setRefreshing(true);
    setError(null);
    try {
      // The events after the last one read, or all of them again when they could not be read before.
      const after = read.events ? lastEvent(read.events) : null;
      const [index, rows] = await Promise.all([
        apiJson<IndexResponse>(secret, `${base}&view=index`),
        events ? apiJson<EventsResponse>(secret, `${base}&view=events${after === null ? '' : `&after=${after}`}`).catch(eventsFailure) : Promise.resolve(null),
      ]);
      if (mine !== run.current) return;
      setRead((old) => {
        if (!old) return old;
        if (!rows) return { ...old, index };
        // Rows already read are kept when a later read of the events fails.
        if ('error' in rows) return { ...old, index, eventsError: old.events ? null : rows.error };
        return { index, events: old.events ? mergeEvents(old.events, rows.events) : rows.events, eventCount: rows.count, eventsError: null };
      });
      if (rows && 'error' in rows && read.events) setError(`The capture's new events could not be read: ${rows.error}`);
    } catch (err) {
      if (mine === run.current) failed(err);
    } finally {
      if (mine === run.current) setRefreshing(false);
    }
  }, [read, events, secret, base, failed]);

  const timeline = useMemo(() => (read ? buildTimeline(read.events ?? [], read.index.entries) : null), [read]);

  if (!read || !timeline) return error ? <ErrorLine text={error} /> : <p style={NOTE}>Loading…</p>;

  const meta = read.index.capture;
  // Snapshots, for a capture that recorded them, on a server with the events views.
  const snapshots = Boolean(events) && hasSnapshots(meta, read.events);
  const tabs: CaptureTab[] = ['timeline', 'requests', ...(snapshots ? (['snapshots'] as const) : [])];
  const asked = events ? (tab ?? opening) : 'requests';
  const shown: CaptureTab = tabs.includes(asked) ? asked : 'requests';
  return (
    <div>
      <div
        style={{
          border: '1px solid #8884',
          borderRadius: 8,
          padding: '10px 12px',
          marginBottom: 12,
          fontSize: 13,
        }}
      >
        <div style={{ fontWeight: 600, fontSize: 15 }}>{meta.label || meta.id}</div>
        <div style={{ ...MUTED, ...MONO, fontSize: 12, wordBreak: 'break-all' }}>
          {meta.id} · {meta.project}
        </div>
        <div style={{ ...MUTED, marginTop: 6 }}>
          started {fmtWhen(meta.startedAt)} · ended {fmtWhen(meta.endedAt)} · <Status status={meta.status} /> ·{' '}
          {read.index.count} requests
          {events ? (read.events ? ` · ${read.eventCount} events` : ' · events not read') : ''}
          {meta.redacted ? ' · redacted' : ''}
        </div>
        <div style={{ ...MUTED, ...MONO, fontSize: 12, marginTop: 4, wordBreak: 'break-word' }} data-policy>
          policy: {policyLine(meta)}
        </div>
        {meta.userAgent ? (
          <div style={{ ...MUTED, marginTop: 4, wordBreak: 'break-word' }}>{printable(meta.userAgent, 300)}</div>
        ) : null}
      </div>

      {events ? (
        <div role="tablist" aria-label="Capture views" style={{ display: 'flex', gap: 6, margin: '0 0 12px' }}>
          {tabs.map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={shown === name}
              onClick={() => onTab(name)}
              style={{
                ...QUIET_BUTTON,
                fontSize: 13,
                padding: '6px 14px',
                fontWeight: shown === name ? 600 : 400,
                background: shown === name ? '#8882' : 'transparent',
              }}
            >
              {name === 'timeline' ? 'Timeline' : name === 'snapshots' ? 'Snapshots' : 'Requests'}
            </button>
          ))}
        </div>
      ) : null}

      {error ? <ErrorLine text={error} /> : null}

      {shown === 'timeline' && read.eventsError !== null ? (
        <div>
          <ErrorLine text={`The capture's events could not be read: ${read.eventsError}`} />
          <p style={NOTE}>Its requests are on the Requests tab.</p>
          <button type="button" onClick={() => void refresh()} disabled={refreshing} style={QUIET_BUTTON}>
            {refreshing ? 'Refreshing…' : 'Try again'}
          </button>
        </div>
      ) : shown === 'snapshots' ? (
        <SnapshotsTab secret={secret} base={base} project={project} id={id} rows={read.events ?? []} blobs={blobs} onRefused={onRefused} />
      ) : shown === 'timeline' ? (
        <TimelineTab
          secret={secret}
          base={base}
          project={project}
          id={id}
          meta={meta}
          timeline={timeline}
          blobs={blobs}
          eventCount={read.eventCount}
          requestCount={read.index.count}
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          onRefused={onRefused}
        />
      ) : (
        <RequestsTab
          secret={secret}
          base={base}
          id={id}
          joins={Boolean(events)}
          timeline={timeline}
          rows={read.index.entries}
          count={read.index.count}
          refreshing={refreshing}
          onRefresh={() => void refresh()}
          onRefused={onRefused}
        />
      )}
    </div>
  );
}

// --- the Requests tab -------------------------------------------------------

/** Rows drawn at once. A capture can hold far more requests than the DOM can. */
const MAX_ROWS = 2000;

/** A cell of what the capture holds: printable, so that a control or reordering character is written out; a dash for none. */
const text = (value: unknown, max = 200): string => (value === undefined || value === null || value === '' ? '—' : printable(String(value), max));

function RequestsTab({
  secret,
  base,
  id,
  joins,
  timeline,
  rows,
  count,
  refreshing,
  onRefresh,
  onRefused,
}: {
  secret: string;
  base: string;
  id: string;
  /**
   * Whether the server lists the events views, whose feature adds the
   * joins to index rows: the operation of the Op column, and the request id
   * a live channel's entries are listed as one row by. Without them every
   * entry is a row, and there is no Op column.
   */
  joins: boolean;
  timeline: Timeline;
  rows: IndexRow[];
  count: number;
  refreshing: boolean;
  onRefresh: () => void;
  onRefused: () => void;
}) {
  const [filter, setFilter] = useState('');
  // The request chosen, by its r, and looked up in the timeline of this
  // render: after a Refresh it is the request as read now, a channel with
  // the segments the Refresh brought.
  const [chosenR, setChosenR] = useState<number | null>(null);
  const chosen = chosenR === null ? null : (timeline.byRow.get(chosenR) ?? null);
  const all = requestRows(timeline);
  const matching = filter.trim() ? all.filter((request) => requestMatches(request, filter)) : all;
  const shown = matching.slice(0, MAX_ROWS);
  /** A request's size: a channel's, every entry's together. */
  const sizeOf = (request: TimelineRequest): number | undefined => {
    let total: number | undefined;
    for (const n of request.rows) {
      const size = rows[n]?.size;
      if (typeof size === 'number' && Number.isFinite(size)) total = (total ?? 0) + size;
    }
    return total;
  };

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label={joins ? 'Filter requests by url, method, status or operation' : 'Filter requests by url, method or status'}
          placeholder={joins ? 'filter by url, method, status or op' : 'filter by url, method or status'}
          style={{ ...INPUT, flex: '1 1 240px', maxWidth: 360, fontSize: 13 }}
        />
        <span style={{ ...MUTED, fontSize: 13 }}>
          showing {shown.length} of {all.length} requests{all.length !== count ? ` (${count} entries)` : ''}
        </span>
        <button type="button" onClick={onRefresh} disabled={refreshing} style={QUIET_BUTTON}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {matching.length > MAX_ROWS ? (
        <p style={NOTE}>
          Showing the first {MAX_ROWS} of {matching.length} matching requests. Narrow the filter to see the rest.
        </p>
      ) : null}

      <div style={SCROLLER}>
        <table style={TABLE} data-requests>
          <thead>
            <tr>
              <th style={TH}>#</th>
              <th style={TH}>Method</th>
              <th style={TH}>Status</th>
              <th style={TH}>Type</th>
              {joins ? <th style={TH}>Op</th> : null}
              <th style={TH}>Time (ms)</th>
              <th style={TH}>Size</th>
              <th style={TH}>URL</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((request) => {
              const { row } = request;
              const status = typeof row.status === 'number' ? row.status : 0;
              const bad = row.error != null || status >= 400;
              const open = () => setChosenR(request.r);
              return (
                <tr
                  key={request.r}
                  onClick={open}
                  // A row is the only way to open an entry, so it must be
                  // reachable from the keyboard.
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      open();
                    }
                  }}
                  style={{ cursor: 'pointer', background: chosen?.r === request.r ? '#8882' : undefined }}
                  data-r={request.r}
                >
                  <td style={{ ...TD, ...MUTED }}>{request.r}</td>
                  <td style={TD}>{text(row.method, 16)}</td>
                  <td style={{ ...TD, color: bad ? DANGER : undefined }}>{row.error ? 'error' : text(row.status, 16)}</td>
                  <td style={{ ...TD, ...MUTED }}>
                    {text(row.type, 40)}
                    {request.rows.length > 1 ? ` · ${request.rows.length} entries` : ''}
                  </td>
                  {joins ? <td style={TD}>{row.op ? text(row.op, 80) : ''}</td> : null}
                  <td style={TD}>{request.channel ? Math.round(request.ms) : text(row.ms, 16)}</td>
                  <td style={TD}>{fmtBytes(sizeOf(request))}</td>
                  <td style={{ ...TD, width: '100%' }} title={text(row.url, 2000)}>
                    <div
                      style={{
                        maxWidth: 'min(52vw, 560px)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {text(row.url, 2000)}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {chosen ? (
        <EntryPanel
          key={chosen.r}
          secret={secret}
          base={base}
          id={id}
          request={chosen}
          onClose={() => setChosenR(null)}
          onRefused={onRefused}
        />
      ) : null}
    </div>
  );
}
