// What the capture view's Snapshots tab and event panel read of a capture,
// apart from how they draw it: whether the tab is shown, its rows, the
// folder of a snapshot, built by the same module as `netcapture snapshot
// --out` (cli/lib/snapshot-folder.mjs) and zipped (cli/lib/zip-store.mjs),
// since a browser saves a file and not a folder, what the viewer asks for
// and shows, and which snapshot and screenshot are nearest an event. Pure but
// for the blobs it is handed, so that it is tested on its own
// (lib/tests/snapshot-view.test.mjs).
//
// A snapshot is the HTML of a page as it was, its scripts removed. This page
// never reads or renders it: it lists the snapshots, gives each as a ZIP to
// download, and frames one only by a URL of the viewer's routes, in a
// sandbox of its own origin (snapshots.tsx, lib/view.ts, design 10.3). Every
// string here came from a page or a client; the component renders it as
// React text.

import { clock, nearestTaken, printable, type EventRow } from '../../cli/lib/events.mjs';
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
  /** What asks for its viewer's token: the seq of its events file and its id; null for one that was not taken, or a row without them. */
  view: { seq: number; event: string } | null;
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
      view: viewOf(row),
    }));
}

/** What asks for the token of snapshot `row`: null for one that was not taken, or a row without them. */
export function viewOf(row: EventRow): { seq: number; event: string } | null {
  return typeof row.skipped !== 'string' && Number.isSafeInteger(row.seq) && (row.seq as number) >= 1 && typeof row.id === 'string' && row.id ? { seq: row.seq as number, event: row.id } : null;
}

// --- the viewer -------------------------------------------------------------------

/** The size a snapshot that recorded none is shown at: as wide as a screenshot is at most, and of the usual proportions. */
const DEFAULT_VIEWPORT = { w: 1280, h: 800 };
/** A document's URL of the viewer, on this server or the view origin: nothing else is ever framed. */
const FRAME_SRC = /^(?:https?:\/\/[^/?#\s]+)?\/view\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\/s\/[0-9a-f]{64}$/;

/** One document of a snapshot, as the viewer's frame switcher lists it. */
export interface ViewFrame {
  /** The frame's path of indexes from the top, [] for the top frame. */
  path: number[];
  url: string;
  /** Its URL in the viewer, to open at its scroll position. */
  src: string;
}

/** What GET /view-token gave for a snapshot, as the viewer shows it. */
export interface ViewGrant {
  frames: ViewFrame[];
  viewport: { w: number; h: number };
  /** When the token stops being accepted, in ms since the epoch. */
  expires: number;
}

/** Where a snapshot's token is asked for: GET /view-token, with the secret. */
export function viewTokenPath(project: string, id: string, { seq, event }: { seq: number; event: string }): string {
  return `/view-token?${new URLSearchParams({ project, id, seq: String(seq), event })}`;
}

/**
 * What GET /view-token answered, as the viewer shows it, or null for an
 * answer it cannot show. The frames that remain are only ever documents of
 * the viewer's routes, each opened at the anchor a snapshot marks its
 * scroll position with: `src` is the one value of a capture's that this
 * page puts in an attribute that loads something.
 */
export function viewGrantOf(value: unknown): ViewGrant | null {
  if (!isObject(value) || !Array.isArray(value.frames)) return null;
  const expires = Date.parse(String(value.expires));
  if (!Number.isFinite(expires)) return null;
  const frames: ViewFrame[] = [];
  for (const frame of value.frames) {
    if (!isObject(frame) || typeof frame.src !== 'string' || !FRAME_SRC.test(frame.src)) continue;
    if (!Array.isArray(frame.path) || !frame.path.every((i) => Number.isSafeInteger(i) && i >= 0)) continue;
    frames.push({ path: frame.path as number[], url: typeof frame.url === 'string' ? frame.url : '', src: `${frame.src}#nc-scroll` });
  }
  if (!frames.length) return null;
  const viewport = isObject(value.viewport) && num(value.viewport.w) && num(value.viewport.h) && value.viewport.w >= 1 && value.viewport.h >= 1 ? { w: value.viewport.w, h: value.viewport.h } : DEFAULT_VIEWPORT;
  return { frames, viewport, expires };
}

/** A frame as the frame switcher names it: its place and its URL, printable. */
export function frameLabel({ path, url }: { path: number[]; url: string }): string {
  const place = path.length ? `Frame ${path.join('.')}` : 'Top frame';
  return url ? `${place}: ${printable(url, 120)}` : place;
}

/** How far a snapshot of `viewport` is scaled to fit `width`: down, never up, and not at all before the width is known. */
export function viewScale(viewport: { w: number; h: number }, width: number): number {
  return width > 0 ? Math.min(1, width / viewport.w) : 1;
}

/**
 * The snapshot or screenshot (`kind`) nearest event `row`: itself when it is
 * one, or the first of its tab taken at or after it, as `netcapture
 * snapshot` and `screenshot` open for an event. Null for none.
 */
export function shotFor(rows: readonly EventRow[], row: EventRow, kind: 'snapshot' | 'screenshot'): EventRow | null {
  if (row.kind === kind) return typeof row.skipped === 'string' ? null : row;
  return num(row.t) ? nearestTaken(rows, kind, row.t, row.tab ?? null) : null;
}

/** The digest of a screenshot's image, from its event as view=event gives it, or null for one that names none. */
export function screenshotDigest(event: unknown): string | null {
  if (!isObject(event) || !isObject(event.detail) || !isObject(event.detail.image) || !isObject(event.detail.image._blob)) return null;
  const { digest } = event.detail.image._blob;
  return typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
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
