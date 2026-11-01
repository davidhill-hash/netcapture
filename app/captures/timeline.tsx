'use client';

// The Timeline tab: a capture's page activity and its requests in one list,
// in time, each request under the last action of its tab that it started
// after, exactly as `netcapture timeline` prints them (cli/timeline.mjs,
// through timeline-view.ts). Navigations divide it, marks are highlighted,
// gaps are warnings; it is filtered by kind of event, by which requests are
// shown, and by text. Clicking an event opens its panel: its members and its
// target's descriptor as tables, its value or that it was masked, the
// requests that started after it, where its value was sent, the outline
// nearest it, as `netcapture outline` prints it, and the snapshot and
// screenshot nearest it (snapshots.tsx). Clicking a request opens its entry.
//
// Every line, and every value in a panel, came from a recorded page, server
// or client. The lines are the CLI's, which quote and escape what a page
// wrote, and everything is rendered as React text, never as markup.

import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';

import type { EventRow } from '../../cli/lib/events.mjs';
import { clock, quote, token } from '../../cli/lib/events.mjs';
import { outlineLines } from '../../cli/lib/outline.mjs';
import { policyLine } from '../../cli/lib/policy.mjs';
import { TRIGGERS, activityRecorded, summaryLines, type Timeline, type TimelineLine, type TimelineRequest } from '../../cli/timeline.mjs';
import { ApiError, apiJson } from './api';
import { EntryPanel } from './entry';
import { shotFor, viewOf } from './snapshot-view';
import { ScreenshotView, SnapshotViewer } from './snapshots';
import {
  descriptorRows,
  eventKinds,
  eventRows,
  lineKey,
  listedUnder,
  lookOf,
  outlineFor,
  readOnCommand,
  requestText,
  sentIn,
  sentText,
  valueText,
  viewLines,
  type LineLook,
  type RequestsShown,
} from './timeline-view';
import { ErrorLine, INPUT, MONO, MUTED, NOTE, QUIET_BUTTON, type CaptureMeta } from './ui';

/** Lines drawn at once. */
const MAX_LINES = 2000;

/** What is open below a line: an event's panel, or a request's entry. */
type Open = { type: 'event'; n: number } | { type: 'request'; r: number } | null;

const LINES: React.CSSProperties = {
  ...MONO,
  fontSize: 12,
  lineHeight: 1.55,
  overflowX: 'auto',
  border: '1px solid var(--line)',
  borderRadius: 8,
  padding: '6px 0',
  margin: '10px 0 0',
};
const LINE: React.CSSProperties = {
  display: 'block',
  width: '100%',
  minWidth: 'max-content',
  padding: '0 10px',
  border: 0,
  background: 'none',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  whiteSpace: 'pre',
};
const LOOKS: Record<LineLook, React.CSSProperties> = {
  divider: { borderTop: '1px solid var(--line)', marginTop: 6, paddingTop: 6, fontWeight: 600 },
  mark: { background: 'rgba(241, 196, 15, 0.22)', fontWeight: 600 },
  gap: { color: '#b9770e', background: 'rgba(230, 126, 34, 0.10)' },
  event: {},
  request: {},
  background: { color: 'var(--muted)' },
  frame: { color: 'var(--muted)' },
};
const SELECT: React.CSSProperties = { ...INPUT, fontSize: 13, padding: '7px 9px' };

/** The kind filter's choice as a set of kinds: all of them (null), the actions, or one kind. */
function kindsOf(choice: string): ReadonlySet<string> | null {
  if (choice === 'all') return null;
  if (choice === 'actions') return new Set(TRIGGERS);
  return new Set([choice.slice('kind:'.length)]);
}

export function TimelineTab({
  secret,
  base,
  project,
  id,
  meta,
  timeline,
  blobs,
  eventCount,
  requestCount,
  refreshing,
  onRefresh,
  onRefused,
}: {
  secret: string;
  base: string;
  project: string;
  id: string;
  meta: CaptureMeta;
  timeline: Timeline;
  /** Whether the server serves blobs (view=blob), which an event's panel shows its screenshot and snapshot from. */
  blobs: boolean;
  eventCount: number;
  requestCount: number;
  refreshing: boolean;
  onRefresh: () => void;
  onRefused: () => void;
}) {
  const [kind, setKind] = useState('all');
  const [requests, setRequests] = useState<RequestsShown>('api');
  const [text, setText] = useState('');
  const [open, setOpen] = useState<Open>(null);
  const typed = useDeferredValue(text);
  const kinds = useMemo(() => eventKinds(timeline), [timeline]);
  const shown = useMemo(
    () => viewLines(timeline, { requests, kinds: kindsOf(kind), text: typed, limit: MAX_LINES }),
    [timeline, requests, kind, typed],
  );

  const qualifiers = [
    kind !== 'all' ? `kind ${kind === 'actions' ? 'actions' : token(kind.slice('kind:'.length))}` : null,
    typed.trim() ? `matching ${quote(typed.trim())}` : null,
    requests !== 'api' ? `requests ${requests}` : null,
  ].filter((q): q is string => q !== null);
  const readOn = readOnCommand({ id, project, requests, next: shown.next, around: shown.around });
  const summary = summaryLines({
    capture: id,
    project,
    policy: policyLine(meta),
    events: eventCount,
    requests: requestCount,
    shown: shown.lines.length,
    total: shown.total,
    next: shown.next,
    around: shown.around,
    qualifiers,
    recorded: activityRecorded(meta, timeline.events),
  });

  // An event's panel goes below its block, after the requests listed under
  // it; a request's entry below the request.
  const panelAt = useMemo(() => {
    const none = { at: -1, request: null as TimelineRequest | null };
    if (!open) return none;
    const i = shown.lines.findIndex((line) => isOpenAt(open, line));
    if (i === -1) return none;
    if (open.type === 'request') return { at: i, request: shown.lines[i]?.request ?? null };
    let end = i;
    while (end + 1 < shown.lines.length && shown.lines[end + 1]?.block === shown.lines[i]?.block) end += 1;
    return { at: end, request: null };
  }, [open, shown]);

  const toggle = (next: NonNullable<Open>) => setOpen((was) => (sameOpen(was, next) ? null : next));

  return (
    <div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind of event" style={SELECT}>
          <option value="all">All events</option>
          <option value="actions">Actions</option>
          {kinds.map(({ kind: name, label, count }) => (
            <option key={name} value={`kind:${name}`}>
              {label} ({count})
            </option>
          ))}
        </select>
        <select value={requests} onChange={(e) => setRequests(e.target.value as RequestsShown)} aria-label="Requests shown" style={SELECT}>
          <option value="api">API requests</option>
          <option value="all">All requests</option>
          <option value="none">No requests</option>
        </select>
        <input
          type="search"
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Filter the timeline by text"
          placeholder="filter by text"
          style={{ ...INPUT, flex: '1 1 200px', maxWidth: 320, fontSize: 13 }}
        />
        <button type="button" onClick={onRefresh} disabled={refreshing} style={QUIET_BUTTON}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      <div style={{ ...MUTED, ...MONO, fontSize: 12, margin: '10px 0 0' }} data-summary>
        {summary.slice(1).map((line) => (
          <div key={line}>{line}</div>
        ))}
      </div>
      {shown.cut ? (
        <p style={NOTE}>
          Showing the first {shown.lines.length} of {shown.total} lines. Narrow the filters
          {readOn ? (
            <>
              , or read on from there with <code>{readOn}</code>
            </>
          ) : null}
          .
        </p>
      ) : null}

      {shown.lines.length ? (
        <div role="list" aria-label="Timeline" style={LINES} data-timeline>
          {/* One keyed list, the panel among the lines: React moves it when the filters move its line, and keeps what it read. */}
          {shown.lines.flatMap((line, i) => {
            const drawn = [<Line key={lineKey(line)} line={line} open={open} onToggle={toggle} />];
            if (open && i === panelAt.at) {
              if (open.type === 'event') {
                drawn.push(<EventPanel key={`panel:e${open.n}`} secret={secret} base={base} project={project} id={id} timeline={timeline} blobs={blobs} n={open.n} onRefused={onRefused} />);
              } else if (panelAt.request) {
                drawn.push(
                  <div key={`panel:r${open.r}`} style={{ padding: '0 10px', fontFamily: 'inherit' }}>
                    <EntryPanel secret={secret} base={base} id={id} request={panelAt.request} onClose={() => setOpen(null)} onRefused={onRefused} />
                  </div>,
                );
              }
            }
            return drawn;
          })}
        </div>
      ) : (
        <p style={NOTE}>No lines {qualifiers.length ? 'match these filters' : 'in this capture'}.</p>
      )}
    </div>
  );
}

/** Whether `a` and `b` open the same thing. */
function sameOpen(a: Open, b: NonNullable<Open>): boolean {
  if (a === null) return false;
  if (a.type === 'event') return b.type === 'event' && a.n === b.n;
  return b.type === 'request' && a.r === b.r;
}

/** Whether what is open belongs below `line`: an event's panel below its own line, a request's entry below its line. */
function isOpenAt(open: NonNullable<Open>, line: TimelineLine): boolean {
  if (open.type === 'event') return line.type === 'event' && line.item?.type === 'event' && line.item.e === open.n;
  return line.type === 'request' && line.request?.r === open.r;
}

function Line({ line, open, onToggle }: { line: TimelineLine; open: Open; onToggle: (open: NonNullable<Open>) => void }) {
  const look = lookOf(line);
  const target: NonNullable<Open> | null =
    line.type === 'event' && line.item?.type === 'event'
      ? { type: 'event', n: line.item.e }
      : line.type === 'request' && line.request
        ? { type: 'request', r: line.request.r }
        : null;
  const style = { ...LINE, ...LOOKS[look] };
  return (
    <div role="listitem" data-look={look} data-line={line.type}>
      {target ? (
        <button
          type="button"
          style={{ ...style, cursor: 'pointer' }}
          aria-expanded={open !== null && isOpenAt(open, line)}
          onClick={() => onToggle(target)}
        >
          {line.text}
        </button>
      ) : (
        <span style={style}>{line.text}</span>
      )}
    </div>
  );
}

// --- an event's panel -------------------------------------------------------

const PANEL: React.CSSProperties = {
  margin: '6px 10px 10px',
  padding: '10px 12px',
  border: '1px solid var(--line)',
  borderRadius: 8,
  background: 'var(--card)',
  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  fontSize: 13,
  whiteSpace: 'normal',
  minWidth: 0,
  maxWidth: 900,
};
const H: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: 'var(--muted)', margin: '12px 0 4px', textTransform: 'uppercase', letterSpacing: '0.04em' };
const KV: React.CSSProperties = { borderCollapse: 'collapse', fontSize: 12, ...MONO };
const K: React.CSSProperties = { color: 'var(--muted)', padding: '2px 14px 2px 0', verticalAlign: 'top', whiteSpace: 'nowrap' };
const V: React.CSSProperties = { padding: '2px 0', wordBreak: 'break-word' };
const PRE: React.CSSProperties = { margin: '4px 0 0', maxHeight: 420, overflow: 'auto', whiteSpace: 'pre', fontSize: 12 };

interface EventResponse {
  capture: string;
  n: number;
  event: unknown;
}

/** An event whole, with its detail, as view=event gives it. */
type WholeEvent = EventRow & { detail?: Record<string, unknown> };

const asEvent = (value: unknown): WholeEvent | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as WholeEvent) : null);

/** The outline as `netcapture outline` prints it, read for the panel, or why it could not be read; 'none' for no outline, null while it is read. */
type OutlineRead = { lines: string[]; after: boolean } | { error: string; after: boolean } | 'none' | null;

function EventPanel({
  secret,
  base,
  project,
  id,
  timeline,
  blobs,
  n,
  onRefused,
}: {
  secret: string;
  base: string;
  project: string;
  id: string;
  timeline: Timeline;
  blobs: boolean;
  n: number;
  onRefused: () => void;
}) {
  const row = timeline.events.find((r) => r.n === n) ?? null;
  const [event, setEvent] = useState<WholeEvent | null>(null);
  const [outline, setOutline] = useState<OutlineRead>(null);
  const [error, setError] = useState<string | null>(null);
  // The request open in the panel, by its r, looked up in the timeline of this render, as Requests does.
  const [entryR, setEntryR] = useState<number | null>(null);
  // Whether the nearest snapshot is open in the viewer.
  const [viewing, setViewing] = useState(false);
  const entry = entryR === null ? null : (timeline.byRow.get(entryR) ?? null);
  const setEntry = (request: TimelineRequest | null) => setEntryR(request ? request.r : null);
  // What the reads go by, as values: a Refresh rebuilds the timeline, and a
  // read is made again only when what it reads has changed. The outline
  // nearest the event can, when a Refresh brings the one taken after it.
  const known = row !== null;
  const near = row ? outlineFor(timeline.events, row) : null;
  const nearN = near ? (near.row.n as number) : null;
  const latest = useRef(timeline);
  latest.current = timeline;

  /** A read of event `k` whole, and what a failed read says, or null when it is not for this panel to say: a refused secret ends the view. */
  const reader = (live: () => boolean) => ({
    read: async (k: number) => asEvent((await apiJson<EventResponse>(secret, `${base}&view=event&n=${k}`)).event),
    said: (err: unknown): string | null => {
      if (!live()) return null;
      if (err instanceof ApiError && err.status === 401) {
        onRefused();
        return null;
      }
      return err instanceof Error ? err.message : 'failed';
    },
  });

  useEffect(() => {
    if (!known) return;
    let live = true;
    const { read, said } = reader(() => live);
    setError(null);
    read(n).then(
      (whole) => live && setEvent(whole),
      (err: unknown) => {
        const why = said(err);
        if (why !== null) setError(`The event could not be read: ${why}`);
      },
    );
    return () => {
      live = false;
    };
    // reader() is made of what is listed.
  }, [secret, base, n, known, onRefused]);

  useEffect(() => {
    if (!known) return;
    // The outline nearest it: the one its settle produced, or the page at its time.
    if (nearN === null) {
      setOutline('none');
      return;
    }
    let live = true;
    const { read, said } = reader(() => live);
    const { events, ids } = latest.current;
    const nearRow = events.find((r) => r.n === nearN) ?? null;
    const after = near?.after ?? false;
    setOutline(null);
    (async () => {
      if (!nearRow) return;
      const own = await read(nearN);
      // One the same as an earlier one is printed from that one, as the CLI prints it.
      const sameId = typeof own?.detail?.same === 'string' ? own.detail.same : null;
      const same = sameId !== null ? (ids.get(sameId) ?? null) : null;
      const shown = same !== null ? await read(same) : own;
      const ofId = typeof nearRow.of === 'string' ? nearRow.of : null;
      const ofN = ofId !== null ? ids.get(ofId) : undefined;
      const ofRow = ofN !== undefined ? (events.find((r) => r.n === ofN) ?? null) : null;
      const lines = outlineLines(nearRow, { event: shown ?? nearRow, same, ofRow, ids });
      if (live) setOutline({ lines, after });
    })().catch((err: unknown) => {
      // Said where the outline goes, so that it does not read as the event's own failure.
      const why = said(err);
      if (why !== null) setOutline({ error: why, after });
    });
    return () => {
      live = false;
    };
    // reader() and `near` are made of what is listed.
  }, [secret, base, nearN, known, onRefused]);

  if (!row) return null;
  const value = valueText(row);
  const shot = shotFor(timeline.events, row, 'screenshot');
  const snapshot = shotFor(timeline.events, row, 'snapshot');
  // Without blobs a server has neither to show, and answers view=blob with its HAR download.
  const snapshotView = snapshot && blobs ? viewOf(snapshot) : null;
  const noBlobs = (
    <p style={{ ...NOTE, margin: '4px 0' }} data-panel-no-blobs>
      This server does not serve blobs now (its handshake lists no <code>view=blob</code>), so this cannot be shown.
    </p>
  );
  const listed = listedUnder(timeline, n);
  const sent = sentIn(timeline, n);
  const detail = event?.detail;
  const descriptors: [string, unknown][] = [
    ['Target', detail?.target],
    ['Submitter', detail?.submitter],
    ['Dragged from', detail?.from],
    ['Dropped on', detail?.to],
  ];

  return (
    <div style={PANEL} data-panel="event" data-e={n}>
      <div style={{ fontWeight: 600, fontSize: 14 }}>
        e{n} {token(row.kind)}
      </div>
      {error ? <ErrorLine text={error} /> : null}

      <div style={H}>Event</div>
      <KeyValues rows={eventRows(row)} label={`Event e${n}`} />

      {value !== null ? (
        <>
          <div style={H}>Value</div>
          <div style={{ ...MONO, fontSize: 12, wordBreak: 'break-word' }} data-value>
            {value}
          </div>
        </>
      ) : null}

      {descriptors.map(([title, target]) => {
        const rows = descriptorRows(target);
        return rows.length ? (
          <Fragment key={title}>
            <div style={H}>{title}</div>
            <KeyValues rows={rows} label={title} />
          </Fragment>
        ) : null;
      })}
      {!event && !error ? <p style={NOTE}>Reading the event…</p> : null}

      {listed.length ? (
        <>
          <div style={H}>Requests after it</div>
          <RequestList requests={listed.map((request) => ({ request, text: requestText(request) }))} chosen={entry} onChoose={setEntry} />
        </>
      ) : null}

      {sent.length ? (
        <>
          <div style={H}>Value sent in</div>
          <RequestList requests={sent.map((s) => ({ request: s.request, text: sentText(s) }))} chosen={entry} onChoose={setEntry} />
        </>
      ) : null}

      {entry ? <EntryPanel key={entry.r} secret={secret} base={base} id={id} request={entry} onClose={() => setEntry(null)} onRefused={onRefused} /> : null}

      <div style={H}>{outline && outline !== 'none' && outline.after ? 'The page after it' : 'The page at its time'}</div>
      {outline === null ? <p style={NOTE}>Reading the outline…</p> : null}
      {outline && outline !== 'none' && 'error' in outline ? <ErrorLine text={`The outline could not be read: ${outline.error}`} /> : null}
      {outline === 'none' ? (
        <p style={{ ...NOTE, margin: '4px 0' }}>
          {timeline.events.some((r) => r.kind === 'outline')
            ? 'No outline of this tab was taken at or before it.'
            : 'Outlines were not recorded in this capture.'}
        </p>
      ) : null}
      {outline && outline !== 'none' && 'lines' in outline ? (
        <pre style={PRE} data-outline>
          {outline.lines.join('\n')}
        </pre>
      ) : null}

      {snapshot ? (
        <>
          <div style={H}>{snapshot === row ? 'This snapshot' : 'The nearest snapshot'}</div>
          <div style={{ fontSize: 12 }} data-panel-snapshot={snapshot.n as number}>
            {snapshot === row ? null : <span style={{ ...MONO, marginRight: 8 }}>e{snapshot.n as number} at {clock(snapshot.t)}</span>}
            {snapshotView ? (
              <button type="button" style={QUIET_BUTTON} aria-pressed={viewing} onClick={() => setViewing(!viewing)} data-panel-view>
                View
              </button>
            ) : null}
          </div>
          {blobs ? null : noBlobs}
          {viewing && snapshotView ? <SnapshotViewer secret={secret} project={project} id={id} view={snapshotView} onClose={() => setViewing(false)} onRefused={onRefused} /> : null}
        </>
      ) : null}

      {shot ? (
        <>
          <div style={H}>{shot === row ? 'This screenshot' : 'The nearest screenshot'}</div>
          {shot === row ? null : (
            <div style={{ ...MONO, fontSize: 12, marginBottom: 4 }}>
              e{shot.n as number} at {clock(shot.t)}
            </div>
          )}
          {blobs ? <ScreenshotView secret={secret} base={base} n={shot.n as number} onRefused={onRefused} /> : noBlobs}
        </>
      ) : null}
    </div>
  );
}

function KeyValues({ rows, label }: { rows: [string, string][]; label: string }) {
  return (
    <table style={KV} aria-label={label}>
      <tbody>
        {rows.map(([key, value], i) => (
          <tr key={`${key}:${i}`}>
            <td style={K}>{key}</td>
            <td style={V}>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function RequestList({
  requests,
  chosen,
  onChoose,
}: {
  requests: { request: TimelineRequest; text: string }[];
  chosen: TimelineRequest | null;
  onChoose: (request: TimelineRequest | null) => void;
}) {
  return (
    <div style={{ ...MONO, fontSize: 12 }}>
      {requests.map(({ request, text }, i) => (
        <button
          key={`${request.r}:${i}`}
          type="button"
          onClick={() => onChoose(chosen?.r === request.r ? null : request)}
          aria-expanded={chosen?.r === request.r}
          style={{ ...LINE, padding: '1px 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', cursor: 'pointer', minWidth: 0 }}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
