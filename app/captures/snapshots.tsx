'use client';

// The capture view's Snapshots tab: the snapshot events of a capture, each
// with Download folder, the folder `netcapture snapshot --out` writes,
// zipped (snapshot-view.ts). A snapshot's HTML is never rendered here: the
// sandboxed viewer that shows one is a later step (design 10.3). What the
// rows say is the capture's, rendered as React text.

import { useState } from 'react';

import { ApiError, apiFetch, apiJson } from './api';
import { checkedBlob, snapshotRows, snapshotZip, zipName, type SnapshotRow } from './snapshot-view';
import type { EventRow } from '../../cli/lib/events.mjs';
import { ErrorLine, fmtBytes, MUTED, NOTE, QUIET_BUTTON, SCROLLER, TABLE, TD, TH } from './ui';

/** A blob of the capture's project, its bytes checked against its digest (checkedBlob()); null when the server lacks it. */
async function readBlob(secret: string, base: string, digest: string): Promise<Uint8Array | null> {
  const res = await apiFetch(secret, `${base}&view=blob&digest=${encodeURIComponent(digest)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, `failed to read a blob (${res.status})`);
  return checkedBlob(new Uint8Array(await res.arrayBuffer()), digest);
}

export function SnapshotsTab({
  secret,
  base,
  id,
  rows,
  blobs,
  onRefused,
}: {
  secret: string;
  base: string;
  id: string;
  rows: EventRow[];
  /** Whether the server serves blobs (view=blob), which a snapshot's folder is read from. */
  blobs: boolean;
  onRefused: () => void;
}) {
  const list = snapshotRows(rows);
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
        A snapshot is the page&apos;s HTML and styles as they were, with its scripts removed. Download folder saves it as a ZIP of the folder{' '}
        <code>netcapture snapshot</code> writes, to open from disk; it is not shown here.
      </p>
      {blobs ? null : (
        <p style={NOTE} data-snapshot-said>
          This server does not serve blobs now (its handshake lists no <code>view=blob</code>), so a snapshot&apos;s folder cannot be read from it.
        </p>
      )}
      {error ? <ErrorLine text={error} /> : null}
      {said ? <p style={NOTE} data-snapshot-said>{said}</p> : null}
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
                <td style={TD}>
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
