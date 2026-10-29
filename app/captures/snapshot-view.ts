// What the capture view's Snapshots tab reads of a capture, apart from how
// it draws it: whether the tab is shown, its rows, and the folder of a
// snapshot, built by the same module as `netcapture snapshot --out`
// (cli/lib/snapshot-folder.mjs) and zipped (cli/lib/zip-store.mjs), since a
// browser saves a file and not a folder. Pure but for the blobs it is
// handed, so that it is tested on its own (lib/tests/snapshot-view.test.mjs).
//
// A snapshot is the HTML of a page as it was, its scripts removed: the web
// UI never renders it, here or anywhere, until the sandboxed viewer of
// design 10.3. It lists the snapshots and gives each as a ZIP to download.
// Every string here came from a page or a client; the component renders it
// as React text.

import { clock, printable, type EventRow } from '../../cli/lib/events.mjs';
import { buildSnapshotFolder, type SnapshotFolder } from '../../cli/lib/snapshot-folder.mjs';
import { zipFiles } from '../../cli/lib/zip-store.mjs';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** One snapshot, as its row says it: never what its documents hold. */
export interface SnapshotRow {
  n: number;
  at: string;
  tab: string;
  reason: string;
  title: string;
  url: string;
  nodes: number | null;
  bytes: number | null;
  missing: number;
  truncated: string | null;
  skipped: string | null;
  /** Whether a screenshot of the same trigger follows it. */
  screenshot: boolean;
}

/** Whether a capture shows a Snapshots tab: its policy records snapshots, or its rows hold one. */
export function hasSnapshots(meta: { policy?: unknown } | null | undefined, rows: readonly EventRow[] | null): boolean {
  if (!rows) return false;
  if (isObject(meta?.policy) && meta.policy.snapshots === true) return true;
  return rows.some((row) => row?.kind === 'snapshot');
}

/** The snapshots of a capture, in time, as the tab lists them. */
export function snapshotRows(rows: readonly EventRow[]): SnapshotRow[] {
  const shots = new Set(rows.filter((r) => r?.kind === 'screenshot' && !r.skipped).map((r) => `${r.tab}:${typeof r.of === 'string' ? r.of : ''}:${r.reason}`));
  return rows
    .filter((row): row is EventRow & { n: number } => row?.kind === 'snapshot' && Number.isSafeInteger(row.n))
    .slice()
    .sort((a, b) => (num(a.t) ? a.t : 0) - (num(b.t) ? b.t : 0) || a.n - b.n)
    .map((row) => ({
      n: row.n,
      at: clock(row.t),
      tab: row.tab == null ? '' : printable(String(row.tab), 20),
      reason: printable(String(row.reason ?? ''), 20),
      title: printable(String(row.title ?? ''), 120),
      url: printable(String(row.url ?? ''), 300),
      nodes: Number.isSafeInteger(row.nodes) ? (row.nodes as number) : null,
      bytes: Number.isSafeInteger(row.bytes) ? (row.bytes as number) : null,
      missing: Number.isSafeInteger(row.missing) ? (row.missing as number) : 0,
      truncated: typeof row.truncated === 'string' ? printable(row.truncated, 20) : null,
      skipped: typeof row.skipped === 'string' ? printable(row.skipped, 20) : null,
      screenshot: shots.has(`${row.tab}:${typeof row.of === 'string' ? row.of : ''}:${row.reason}`),
    }));
}

/** The file name a snapshot's ZIP is saved under. */
export const zipName = (id: string, n: number): string => `${id.replace(/[^A-Za-z0-9._-]/g, '_')}-e${n}.zip`;

/**
 * A snapshot's folder as a ZIP: `event` as view=event gives it, `blob` each
 * blob's bytes, checked against its digest, or null when the server lacks
 * it. Resolves to the ZIP and what the folder holds. Its documents are
 * never parsed, nor shown: they go into the ZIP as the CLI writes them.
 */
export async function snapshotZip(event: unknown, blob: (digest: string) => Promise<Uint8Array | null>, capture: string): Promise<{ zip: Uint8Array; folder: SnapshotFolder }> {
  const folder = await buildSnapshotFolder(event, { blob, capture });
  return { zip: zipFiles(folder.files), folder };
}

/** Whether a server serves blobs, `view=blob`, by the views its handshake lists: without it, Download folder has nothing to read. */
export function servesBlobs(views: readonly unknown[] | null | undefined): boolean {
  return Array.isArray(views) && views.includes('blob');
}

/**
 * A blob's bytes once checked against its digest. Refused when they are not
 * what it says, as when a server that no longer serves blobs answers with
 * something else, or when this page cannot hash them (it is not served
 * over HTTPS or from localhost): bytes it cannot check are never saved as
 * a snapshot's.
 */
export async function checkedBlob(bytes: Uint8Array, digest: string, hash: (bytes: Uint8Array) => Promise<string | null> = digestOf): Promise<Uint8Array> {
  const got = await hash(bytes);
  if (got === null) throw new Error('This page cannot check what the server sends against its digest, which needs HTTPS or localhost, so it saves no snapshot.');
  if (got !== digest) throw new Error('a blob the server sent is not what its digest says');
  return bytes;
}

/** The SHA-256 of `bytes`, as a digest, where the page can compute one (a secure context), else null. */
export async function digestOf(bytes: Uint8Array): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const hash = new Uint8Array(await subtle.digest('SHA-256', bytes as BufferSource));
  return `sha256:${[...hash].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}
