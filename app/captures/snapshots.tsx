'use client';

// The capture view's Snapshots tab: the snapshot events of a capture, each
// with View, which shows it in the sandboxed viewer, and Download folder,
// the folder `netcapture snapshot --out` writes, zipped (snapshot-view.ts).
// Also the viewer and a screenshot as the event panel shows them
// (timeline.tsx).
//
// This page never reads a snapshot's HTML. The viewer is an <iframe> with an
// empty sandbox, of a URL of the routes under /view (lib/view.ts, design
// 10.3), which carries a token good for that one snapshot for 15 minutes:
// no secret reaches the frame, whose document has an opaque origin, runs no
// script, submits no form and cannot reach this page or its sessionStorage.
// A screenshot is read with the secret, typed here as a WebP whatever the
// response says, and shown from a blob: URL, revoked when it goes. What the
// rows say is the capture's, rendered as React text.

import { useEffect, useRef, useState } from 'react';

import { ApiError, apiFetch, apiJson } from './api';
import {
  checkedBlob,
  frameLabel,
  screenshotDigest,
  snapshotRows,
  snapshotZip,
  viewGrantOf,
  viewOf,
  viewScale,
  viewTokenPath,
  zipName,
  type SnapshotRow,
  type ViewGrant,
} from './snapshot-view';
import type { EventRow } from '../../cli/lib/events.mjs';
import { ErrorLine, fmtBytes, INPUT, MUTED, NOTE, QUIET_BUTTON, SCROLLER, TABLE, TD, TH } from './ui';

/** A blob of the capture's project, its bytes checked against its digest (checkedBlob()); null when the server lacks it. */
async function readBlob(secret: string, base: string, digest: string): Promise<Uint8Array | null> {
  const res = await apiFetch(secret, `${base}&view=blob&digest=${encodeURIComponent(digest)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, `failed to read a blob (${res.status})`);
  return checkedBlob(new Uint8Array(await res.arrayBuffer()), digest);
}

const VIEWER: React.CSSProperties = { margin: '10px 0' };
const VIEWER_BAR: React.CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 };
const VIEWER_BOX: React.CSSProperties = { position: 'relative', overflow: 'hidden', boxSizing: 'content-box', border: '1px solid var(--line)', borderRadius: 8, background: '#fff' };
const VIEWER_FRAME: React.CSSProperties = { border: 0, display: 'block', transformOrigin: '0 0' };

/**
 * A snapshot in the sandboxed viewer: a token asked for its event, its top
 * document framed at the viewport it was recorded with, scaled down to the
 * width there is, and a switcher for the frames stitched into it. The token
 * lasts 15 minutes, so a frame chosen later asks for a new one.
 */
export function SnapshotViewer({
  secret,
  project,
  id,
  view,
  onClose,
  onRefused,
}: {
  secret: string;
  project: string;
  id: string;
  /** What asks for its token (viewOf()). */
  view: { seq: number; event: string };
  onClose: () => void;
  onRefused: () => void;
}) {
  const [grant, setGrant] = useState<ViewGrant | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState(0);
  // Bumped to ask for a new token, once the last has expired.
  const [asked, setAsked] = useState(0);
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const { seq, event } = view;

  useEffect(() => {
    let live = true;
    setError(null);
    apiJson<unknown>(secret, viewTokenPath(project, id, { seq, event })).then(
      (answer) => {
        if (!live) return;
        const read = viewGrantOf(answer);
        if (read) setGrant(read);
        else setError('The server gave nothing to show for this snapshot.');
      },
      (err: unknown) => {
        if (!live) return;
        if (err instanceof ApiError && err.status === 401) return onRefused();
        setError(err instanceof Error ? err.message : 'The snapshot could not be shown.');
      },
    );
    return () => {
      live = false;
    };
  }, [secret, project, id, seq, event, asked, onRefused]);

  const shown = grant !== null;
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown]);

  const choose = (index: number) => {
    setFrame(index);
    if (grant && Date.now() >= grant.expires) {
      setGrant(null);
      setAsked((n) => n + 1);
    }
  };

  const current = grant?.frames[frame] ?? grant?.frames[0] ?? null;
  const scale = grant ? viewScale(grant.viewport, width) : 1;
  return (
    <div style={VIEWER} data-viewer={event}>
      <div style={VIEWER_BAR}>
        {grant && grant.frames.length > 1 ? (
          <select aria-label="Frame to show" style={{ ...INPUT, maxWidth: '100%' }} value={frame} onChange={(e) => choose(Number(e.target.value))} data-viewer-frames>
            {grant.frames.map((f, i) => (
              <option key={f.src} value={i}>
                {frameLabel(f)}
              </option>
            ))}
          </select>
        ) : null}
        <span style={{ ...MUTED, fontSize: 12 }}>
          {grant ? `Recorded at ${grant.viewport.w} × ${grant.viewport.h}${scale < 1 ? `, shown at ${Math.round(scale * 100)}%` : ''}. It runs nothing, and links and forms do nothing.` : null}
        </span>
        <button type="button" style={QUIET_BUTTON} onClick={onClose} data-viewer-close>
          Close
        </button>
      </div>
      {error ? <ErrorLine text={error} /> : null}
      {!grant && !error ? <p style={NOTE}>Opening the snapshot…</p> : null}
      {grant && current ? (
        <div ref={box} style={{ ...VIEWER_BOX, height: Math.ceil(grant.viewport.h * scale) }}>
          <iframe
            key={current.src}
            title="The recorded page"
            sandbox=""
            allow=""
            referrerPolicy="no-referrer"
            src={current.src}
            width={grant.viewport.w}
            height={grant.viewport.h}
            style={{ ...VIEWER_FRAME, transform: `scale(${scale})` }}
            data-viewer-page
          />
        </div>
      ) : null}
    </div>
  );
}

/** What a read of a screenshot gave: its object URL, why it could not be shown, or null while it is read. */
type ShotRead = { url: string } | { error: string } | null;

/**
 * The image of screenshot `n` of the capture at `base`: read with the
 * secret, whatever the server calls it typed as the WebP a screenshot is,
 * and shown from a blob: URL that goes with the component.
 */
export function ScreenshotView({ secret, base, n, onRefused }: { secret: string; base: string; n: number; onRefused: () => void }) {
  const [read, setRead] = useState<ShotRead>(null);

  useEffect(() => {
    let live = true;
    let url: string | null = null;
    setRead(null);
    (async () => {
      const { event } = await apiJson<{ event: unknown }>(secret, `${base}&view=event&n=${n}`);
      const digest = screenshotDigest(event);
      if (!digest) throw new Error('its event names no image');
      const res = await apiFetch(secret, `${base}&view=blob&digest=${encodeURIComponent(digest)}`);
      if (res.status === 404) throw new Error('the server lacks its image');
      if (!res.ok) throw new ApiError(res.status, `failed (${res.status})`);
      const bytes = await res.arrayBuffer();
      if (!live) return;
      url = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }));
      setRead({ url });
    })().catch((err: unknown) => {
      if (!live) return;
      if (err instanceof ApiError && err.status === 401) return onRefused();
      setRead({ error: err instanceof Error ? err.message : 'failed' });
    });
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [secret, base, n, onRefused]);

  if (read === null) return <p style={NOTE}>Reading the screenshot…</p>;
  if ('error' in read) return <ErrorLine text={`The screenshot could not be shown: ${read.error}`} />;
  return <img src={read.url} alt={`Screenshot e${n}`} style={{ display: 'block', maxWidth: '100%', height: 'auto', border: '1px solid var(--line)', borderRadius: 8 }} data-screenshot={n} />;
}

export function SnapshotsTab({
  secret,
  base,
  project,
  id,
  rows,
  blobs,
  onRefused,
}: {
  secret: string;
  base: string;
  project: string;
  id: string;
  rows: EventRow[];
  /** Whether the server serves blobs (view=blob), which a snapshot's folder is read from. */
  blobs: boolean;
  onRefused: () => void;
}) {
  const list = snapshotRows(rows);
  // The snapshot shown in the viewer, by its n.
  const [viewing, setViewing] = useState<number | null>(null);
  const shown = viewing === null ? null : (list.find((row) => row.n === viewing) ?? null);
  const [busy, setBusy] = useState<number | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const download = async (row: SnapshotRow) => {
    setBusy(row.n);
    setError(null);
    setSaid(null);
    try {
      const { event } = await apiJson<{ event: unknown }>(secret, `${base}&view=event&n=${row.n}`);
      const { zip, folder } = await snapshotZip(event, (digest) => readBlob(secret, base, digest), id);
      // Saved, never opened: a link to the ZIP, clicked once and let go of.
      const url = URL.createObjectURL(new Blob([zip as BlobPart], { type: 'application/zip' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = zipName(id, row.n);
      a.rel = 'noopener';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setSaid(
        `e${row.n}: ${folder.frames + 1} frame${folder.frames ? 's' : ''}, ${folder.resources} resources${folder.missing.length ? `, ${folder.missing.length} missing (missing.txt)` : ''}. Unzip it and open index.html; scripts were removed when the page was recorded.`,
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onRefused();
      setError(err instanceof Error ? err.message : 'The snapshot could not be read.');
    } finally {
      setBusy(null);
    }
  };

  if (!list.length) return <p style={NOTE}>This capture has no snapshots.</p>;
  return (
    <div>
      <p style={{ ...NOTE, marginTop: 0 }}>
        A snapshot is the page&apos;s HTML and styles as they were, with its scripts removed. View shows it here, in a sandbox where it runs nothing; Download folder saves it as a ZIP of the folder{' '}
        <code>netcapture snapshot</code> writes, to open from disk.
      </p>
      {blobs ? null : (
        <p style={NOTE} data-snapshot-said>
          This server does not serve blobs now (its handshake lists no <code>view=blob</code>), so a snapshot&apos;s folder cannot be read from it.
        </p>
      )}
      {error ? <ErrorLine text={error} /> : null}
      {said ? <p style={NOTE} data-snapshot-said>{said}</p> : null}
      {shown?.view ? <SnapshotViewer key={shown.n} secret={secret} project={project} id={id} view={shown.view} onClose={() => setViewing(null)} onRefused={onRefused} /> : null}
      <div style={SCROLLER}>
        <table style={TABLE} data-snapshots>
          <thead>
            <tr>
              <th style={TH}>#</th>
              <th style={TH}>Time</th>
              <th style={TH}>Tab</th>
              <th style={TH}>Reason</th>
              <th style={TH}>Elements</th>
              <th style={TH}>Size</th>
              <th style={TH}>Title</th>
              <th style={TH}></th>
            </tr>
          </thead>
          <tbody>
            {list.map((row) => (
              <tr key={row.n} data-n={row.n}>
                <td style={{ ...TD, ...MUTED }}>e{row.n}</td>
                <td style={TD}>{row.at}</td>
                <td style={{ ...TD, ...MUTED }}>{row.tab}</td>
                <td style={TD}>
                  {row.reason}
                  {row.screenshot ? ' · screenshot' : ''}
                </td>
                <td style={TD}>{row.nodes ?? '—'}</td>
                <td style={TD}>{fmtBytes(row.bytes ?? undefined)}</td>
                <td style={{ ...TD, width: '100%' }} title={row.url}>
                  {row.skipped ? <span style={MUTED}>not taken ({row.skipped})</span> : row.title || row.url}
                  {row.truncated ? <span style={MUTED}> · cut short ({row.truncated})</span> : null}
                  {row.missing ? <span style={MUTED}> · {row.missing} missing</span> : null}
                </td>
                <td style={{ ...TD, whiteSpace: 'nowrap' }}>
                  {row.view && blobs ? (
                    <button type="button" style={{ ...QUIET_BUTTON, marginRight: 6 }} aria-pressed={viewing === row.n} onClick={() => setViewing(viewing === row.n ? null : row.n)} data-view={row.n}>
                      View
                    </button>
                  ) : null}
                  {row.skipped || !blobs ? null : (
                    <button type="button" style={QUIET_BUTTON} disabled={busy !== null} onClick={() => void download(row)} data-download={row.n}>
                      {busy === row.n ? 'Reading…' : 'Download folder'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
