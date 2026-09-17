'use client';

// The capture browser: projects, then captures, then one capture's requests.
//
// Data comes from the same JSON API the CLI uses. The secret travels only as a
// request header, never in a URL, and is held in sessionStorage so it does not
// outlive the tab. Values from the API are rendered as React text, never as
// markup.

import { useCallback, useEffect, useRef, useState } from 'react';

import { SECRET_HEADER } from '../../lib/protocol';

// --- the shapes the API answers with ---------------------------------------
//
// Declared here rather than imported: lib/storage is `server-only`, and
// importing it into a client bundle fails the build even though types erase.

type CaptureStatus = 'recording' | 'finished';

interface CaptureMeta {
  id: string;
  project: string;
  label: string;
  startedAt: string;
  endedAt?: string | null;
  userAgent?: string;
  scope?: string;
  bodies?: string;
  redacted?: boolean;
  entries?: number;
  chunks?: number;
  status: CaptureStatus;
}

/** A row of GET /api/captures: meta plus the size and the two read URLs. */
interface CaptureRow extends CaptureMeta {
  bytes: number;
  har: string;
  index: string;
}

interface ProjectSummary {
  project: string;
  captures: number;
  bytes: number;
  newest: string | null;
}

/** One line of `view=index`: everything but the bodies. */
interface IndexRow {
  n: number;
  at?: string;
  ms?: number;
  method?: string;
  url?: string;
  status?: number;
  type?: string;
  mime?: string;
  size?: number;
  hasBody?: boolean;
  posted?: boolean;
  tab?: number;
  error?: string;
}

interface ProjectsResponse {
  projects: ProjectSummary[];
}
interface CapturesResponse {
  captures: CaptureRow[];
}
interface IndexResponse {
  capture: CaptureMeta;
  count: number;
  entries: IndexRow[];
}
interface EntryResponse {
  capture: string;
  n: number;
  entry: unknown;
}

// --- the secret -------------------------------------------------------------

const STORAGE_KEY = 'netcapture.secret';

// Every access is guarded: sessionStorage throws in a private window, and the
// page still works when the secret cannot be remembered.
function readStored(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}
function writeStored(secret: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, secret);
  } catch {
    /* not stored: the secret is asked for again next time */
  }
}
function clearStored(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* nothing to clear if nothing was stored */
  }
}

// --- talking to the API -----------------------------------------------------

class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function apiFetch(secret: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(path, { ...init, headers: { [SECRET_HEADER]: secret } });
}

async function apiJson<T>(secret: string, path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await apiFetch(secret, path, init);
  } catch (err) {
    // An abort is the caller's own doing, so it passes through unwrapped and
    // the caller can distinguish it from a network failure.
    if (init?.signal?.aborted) throw err;
    throw new ApiError(0, 'Could not reach the server.');
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const said =
      body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `failed (${res.status})`;
    throw new ApiError(res.status, said);
  }
  return (await res.json()) as T;
}

function aborted(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

// --- formatting -------------------------------------------------------------

const UNITS = ['KB', 'MB', 'GB'];

function fmtBytes(n: number | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${n} B`;
  let value = n / 1000;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${UNITS[unit] ?? 'GB'}`;
}

function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

/** Above this size, a download is annotated: the blob is held in tab memory. */
const HUGE = 100_000_000;

// --- styles -----------------------------------------------------------------

const SHELL: React.CSSProperties = { colorScheme: 'light dark', font: 'inherit' };
const MUTED: React.CSSProperties = { color: 'var(--muted)' };
const NOTE: React.CSSProperties = { ...MUTED, fontSize: 13, margin: '10px 0' };
const MONO: React.CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' };
const DANGER = '#c0392b';

const SCROLLER: React.CSSProperties = { overflowX: 'auto', margin: '4px 0 0' };
const TABLE: React.CSSProperties = {
  borderCollapse: 'collapse',
  width: '100%',
  fontSize: 13,
  ...MONO,
};
const TH: React.CSSProperties = {
  textAlign: 'left',
  padding: '6px 14px 6px 0',
  borderBottom: '1px solid #8886',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  color: 'var(--muted)',
};
const TD: React.CSSProperties = {
  textAlign: 'left',
  padding: '7px 14px 7px 0',
  borderBottom: '1px solid #8884',
  verticalAlign: 'top',
  whiteSpace: 'nowrap',
};

const BUTTON: React.CSSProperties = {
  padding: '9px 16px',
  borderRadius: 8,
  border: '1px solid var(--accent)',
  background: 'var(--accent)',
  color: 'var(--accent-fg)',
  font: 'inherit',
  fontWeight: 600,
  cursor: 'pointer',
};
const QUIET_BUTTON: React.CSSProperties = {
  padding: '4px 10px',
  borderRadius: 6,
  border: '1px solid #8886',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};
const LINK_BUTTON: React.CSSProperties = {
  border: 0,
  background: 'none',
  padding: 0,
  color: 'inherit',
  font: 'inherit',
  textDecoration: 'underline',
  cursor: 'pointer',
};
const INPUT: React.CSSProperties = {
  padding: '9px 11px',
  border: '1px solid var(--line)',
  borderRadius: 8,
  background: 'var(--bg)',
  color: 'var(--fg)',
  font: 'inherit',
};

// --- navigation state -------------------------------------------------------
//
// Held in React state, not the URL: a capture id in the URL would leave a
// record of what was viewed in browser history, and the link would not work on
// its own since a reader still needs the secret.

type View =
  | { kind: 'projects' }
  /** `project: null` is the every-project listing. */
  | { kind: 'captures'; project: string | null }
  | { kind: 'requests'; project: string; id: string; label: string; from: string | null };

export function Browser() {
  const [ready, setReady] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [view, setView] = useState<View>({ kind: 'projects' });

  // Read in an effect, not during render: the server renders the locked state,
  // so a render that consulted storage would mismatch on hydration.
  useEffect(() => {
    setSecret(readStored());
    setReady(true);
  }, []);

  const onRefused = useCallback(() => {
    clearStored();
    setSecret(null);
    setRefused(true);
    setView({ kind: 'projects' });
  }, []);

  const lock = useCallback(() => {
    clearStored();
    setSecret(null);
    setRefused(false);
    setView({ kind: 'projects' });
  }, []);

  const unlock = useCallback((value: string) => {
    writeStored(value);
    setSecret(value);
    setRefused(false);
  }, []);

  if (!ready) return <p style={NOTE}>…</p>;
  if (!secret) return <Unlock onUnlock={unlock} refused={refused} />;

  return (
    <div style={SHELL}>
      <div
        style={{
          display: 'flex',
          gap: 10,
          alignItems: 'center',
          flexWrap: 'wrap',
          marginBottom: 14,
        }}
      >
        <Breadcrumb view={view} onGo={setView} />
        <span style={{ flex: 1 }} />
        <button type="button" onClick={lock} style={QUIET_BUTTON}>
          Lock
        </button>
      </div>

      {view.kind === 'projects' ? (
        <Projects
          secret={secret}
          onRefused={onRefused}
          onOpen={(project) => setView({ kind: 'captures', project })}
        />
      ) : null}

      {view.kind === 'captures' ? (
        <Captures
          key={`captures:${view.project ?? '*'}`}
          secret={secret}
          project={view.project}
          onRefused={onRefused}
          onBack={() => setView({ kind: 'projects' })}
          onOpen={(row) =>
            setView({
              kind: 'requests',
              project: row.project,
              id: row.id,
              label: row.label || row.id,
              from: view.project,
            })
          }
        />
      ) : null}

      {view.kind === 'requests' ? (
        <Requests
          key={`requests:${view.project}/${view.id}`}
          secret={secret}
          project={view.project}
          id={view.id}
          onRefused={onRefused}
        />
      ) : null}
    </div>
  );
}

function Breadcrumb({ view, onGo }: { view: View; onGo: (view: View) => void }) {
  const crumbs: React.ReactNode[] = [];
  const sep = (i: number) => (
    <span key={`sep${i}`} style={{ ...MUTED, margin: '0 8px' }}>
      ›
    </span>
  );

  if (view.kind === 'projects') {
    crumbs.push(<strong key="p">Projects</strong>);
  } else {
    crumbs.push(
      <button key="p" type="button" onClick={() => onGo({ kind: 'projects' })} style={LINK_BUTTON}>
        Projects
      </button>,
    );
  }

  if (view.kind === 'captures') {
    crumbs.push(sep(1), <strong key="c">{view.project ?? 'All projects'}</strong>);
  }

  if (view.kind === 'requests') {
    crumbs.push(
      sep(1),
      <button
        key="c"
        type="button"
        onClick={() => onGo({ kind: 'captures', project: view.from })}
        style={LINK_BUTTON}
      >
        {view.from ?? 'All projects'}
      </button>,
      sep(2),
      <strong key="r">{view.label}</strong>,
    );
  }

  return <div style={{ fontSize: 14, minWidth: 0 }}>{crumbs}</div>;
}

// --- locked -----------------------------------------------------------------

function Unlock({ onUnlock, refused }: { onUnlock: (secret: string) => void; refused: boolean }) {
  const [value, setValue] = useState('');

  return (
    <form
      style={SHELL}
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = value.trim();
        if (trimmed) onUnlock(trimmed);
        setValue('');
      }}
    >
      <p style={{ margin: '0 0 12px' }}>
        Enter the server secret to view captures. Captures can contain live session credentials.
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label="Secret"
          placeholder="NETCAPTURE_SECRET"
          autoComplete="off"
          style={{ ...INPUT, flex: '1 1 220px' }}
        />
        <button type="submit" disabled={!value.trim()} style={BUTTON}>
          Unlock
        </button>
      </div>
      {refused ? (
        <div style={{ color: DANGER, fontSize: 13, marginTop: 10 }}>The server rejected that secret.</div>
      ) : null}
    </form>
  );
}

// --- projects ---------------------------------------------------------------

function Projects({
  secret,
  onRefused,
  onOpen,
}: {
  secret: string;
  onRefused: () => void;
  onOpen: (project: string | null) => void;
}) {
  const [rows, setRows] = useState<ProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    apiJson<ProjectsResponse>(secret, '/api/captures?view=projects', {
      signal: controller.signal,
    })
      .then((data) => setRows(data.projects))
      .catch((err: unknown) => {
        if (aborted(err)) return;
        if (err instanceof ApiError && err.status === 401) return onRefused();
        setError(err instanceof Error ? err.message : 'Could not list projects.');
      });
    return () => controller.abort();
  }, [secret, onRefused]);

  if (error) return <ErrorLine text={error} />;
  if (!rows) return <p style={NOTE}>Loading…</p>;
  if (!rows.length) {
    return (
      <p style={NOTE}>
        No captures yet. Install the extension from the front page and start a recording.
      </p>
    );
  }

  return (
    <div>
      <p style={{ margin: '0 0 12px' }}>
        <button type="button" onClick={() => onOpen(null)} style={QUIET_BUTTON}>
          All projects →
        </button>
      </p>
      <div style={SCROLLER}>
        <table style={TABLE}>
          <thead>
            <tr>
              <th style={TH}>Project</th>
              <th style={TH}>Captures</th>
              <th style={TH}>Size</th>
              <th style={TH}>Newest capture</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.project}>
                <td style={TD}>
                  {/* Project names come from the extension, so they are
                      rendered as React text and never as markup. */}
                  <button type="button" onClick={() => onOpen(row.project)} style={LINK_BUTTON}>
                    {row.project}
                  </button>
                </td>
                <td style={TD}>{row.captures}</td>
                <td style={TD}>{fmtBytes(row.bytes)}</td>
                <td style={{ ...TD, ...MUTED }}>{row.newest ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// --- captures in a project --------------------------------------------------

const PAGE = 50;
const ALL_LIMIT = 200;

function Captures({
  secret,
  project,
  onRefused,
  onBack,
  onOpen,
}: {
  secret: string;
  project: string | null;
  onRefused: () => void;
  onBack: () => void;
  onOpen: (row: CaptureRow) => void;
}) {
  const [rows, setRows] = useState<CaptureRow[] | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [working, setWorking] = useState<{ id: string; what: string } | null>(null);

  // Only the most recent load may write state, so a slow earlier response
  // cannot overwrite a newer one.
  const run = useRef(0);
  const limit = project === null ? ALL_LIMIT : PAGE;

  /** Resolves to the page that was applied, or null if superseded or failed. */
  const load = useCallback(
    async (before: string | null): Promise<CaptureRow[] | null> => {
      const mine = ++run.current;
      setBusy(true);
      setError(null);
      const params = new URLSearchParams({ limit: String(limit) });
      if (project !== null) params.set('project', project);
      if (before) params.set('before', before);
      try {
        const data = await apiJson<CapturesResponse>(secret, `/api/captures?${params}`);
        if (mine !== run.current) return null;
        setRows((old) => (before && old ? [...old, ...data.captures] : data.captures));
        // The API reports no total, so a short page is the end of the listing.
        setMore(project !== null && data.captures.length === limit);
        return data.captures;
      } catch (err: unknown) {
        if (mine !== run.current) return null;
        if (err instanceof ApiError && err.status === 401) onRefused();
        else setError(err instanceof Error ? err.message : 'Could not list captures.');
        return null;
      } finally {
        if (mine === run.current) setBusy(false);
      }
    },
    [secret, project, limit, onRefused],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  async function download(row: CaptureRow) {
    setWorking({ id: row.id, what: 'Preparing…' });
    setError(null);
    try {
      const res = await apiFetch(secret, row.har);
      if (res.status === 401) return onRefused();
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = `${row.id}.har`;
      a.style.display = 'none';
      document.body.append(a);
      a.click();
      // Revocation is delayed rather than immediate: some browsers read the
      // blob asynchronously and revoking too early cancels the save.
      setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(href);
      }, 1000);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setWorking(null);
    }
  }

  async function remove(row: CaptureRow) {
    const name = row.label ? `${row.label} (${row.id})` : row.id;
    if (!window.confirm(`Delete ${name} from ${row.project}? This cannot be undone.`)) return;
    setWorking({ id: row.id, what: 'Deleting…' });
    setError(null);
    const params = new URLSearchParams({ id: row.id, project: row.project });
    try {
      await apiJson<{ ok: boolean; removed: number }>(secret, `/api/captures?${params}`, {
        method: 'DELETE',
      });
      setWorking(null);
      // Drop the row rather than reload: a reload restarts from the newest page
      // and discards every page already fetched.
      const left = (rows ?? []).filter((r) => !(r.id === row.id && r.project === row.project));
      setRows(left);
      // A project exists only while it has captures. Confirm with the server
      // before leaving, since older captures may not have been loaded here.
      if (left.length === 0) {
        const again = await load(null);
        if (again && again.length === 0) onBack();
      }
    } catch (err: unknown) {
      setWorking(null);
      if (err instanceof ApiError && err.status === 401) return onRefused();
      setError(err instanceof Error ? err.message : 'Delete failed.');
    }
  }

  const needle = filter.trim().toLowerCase();
  const shown = !rows
    ? []
    : needle
      ? rows.filter((row) => `${row.label} ${row.id}`.toLowerCase().includes(needle))
      : rows;

  return (
    <div>
      {project === null ? (
        <p style={NOTE}>
          The {ALL_LIMIT} most recent captures across all projects. Open a project to page through
          older captures.
        </p>
      ) : null}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '0 0 8px' }}>
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter captures by label or id"
          placeholder="filter by label or id"
          style={{ ...INPUT, flex: '1 1 220px', maxWidth: 320, fontSize: 13 }}
        />
      </div>

      {error ? <ErrorLine text={error} /> : null}
      {!rows ? <p style={NOTE}>Loading…</p> : null}

      {rows && !rows.length && !error ? (
        <p style={NOTE}>
          No captures yet. Install the extension from the front page and start a recording.
        </p>
      ) : null}

      {rows && rows.length ? (
        <>
          <div style={SCROLLER}>
            <table style={TABLE}>
              <thead>
                <tr>
                  <th style={TH}>Capture</th>
                  {project === null ? <th style={TH}>Project</th> : null}
                  <th style={TH}>Started</th>
                  <th style={TH}>Status</th>
                  <th style={TH}>Requests</th>
                  <th style={TH}>Size</th>
                  <th style={TH} />
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => (
                  <tr key={`${row.project}/${row.id}`}>
                    <td style={TD}>
                      <button type="button" onClick={() => onOpen(row)} style={LINK_BUTTON}>
                        {row.label || row.id}
                      </button>
                      <div style={{ ...MUTED, fontSize: 11 }}>{row.id}</div>
                    </td>
                    {project === null ? <td style={TD}>{row.project}</td> : null}
                    <td style={TD}>{fmtWhen(row.startedAt)}</td>
                    <td style={TD}>
                      <Status status={row.status} />
                    </td>
                    <td style={TD}>{row.entries ?? '—'}</td>
                    <td style={TD}>{fmtBytes(row.bytes)}</td>
                    <td style={{ ...TD, whiteSpace: 'normal' }}>
                      <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                        <button type="button" onClick={() => onOpen(row)} style={QUIET_BUTTON}>
                          Requests
                        </button>
                        <button
                          type="button"
                          onClick={() => void download(row)}
                          disabled={working !== null && working.id !== row.id}
                          style={QUIET_BUTTON}
                        >
                          {working?.id === row.id && working.what === 'Preparing…'
                            ? 'Preparing…'
                            : 'Download'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void remove(row)}
                          disabled={working !== null || busy}
                          style={QUIET_BUTTON}
                        >
                          {working?.id === row.id && working.what === 'Deleting…'
                            ? 'Deleting…'
                            : 'Delete'}
                        </button>
                      </span>
                      {row.bytes > HUGE ? (
                        // The blob is assembled in tab memory before the browser
                        // saves it, whereas the CLI streams it to disk.
                        <div style={{ ...MUTED, fontSize: 11, marginTop: 4 }}>
                          Large capture ({fmtBytes(row.bytes)}). Consider{' '}
                          <code>netcapture get {row.id}</code>, which streams to disk.
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {needle ? (
            <p style={NOTE}>
              Showing {shown.length} of {rows.length} loaded captures
            </p>
          ) : null}

          {more ? (
            <p style={{ margin: '12px 0 0' }}>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const last = rows[rows.length - 1];
                  if (last) void load(last.id);
                }}
                style={QUIET_BUTTON}
              >
                {busy ? 'Loading…' : 'Older'}
              </button>
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function Status({ status }: { status: CaptureStatus }) {
  if (status !== 'recording') return <span style={MUTED}>finished</span>;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <span
        style={{
          width: 8,
          height: 8,
          borderRadius: '50%',
          background: '#2ecc71',
          display: 'inline-block',
        }}
      />
      recording
    </span>
  );
}

// --- one capture's requests -------------------------------------------------

/** Rows drawn at once. A capture can hold far more requests than the DOM can. */
const MAX_ROWS = 2000;
/** Characters of a request or response body shown before truncation. */
const BODY_LIMIT = 20_000;

function Requests({
  secret,
  project,
  id,
  onRefused,
}: {
  secret: string;
  project: string;
  id: string;
  onRefused: () => void;
}) {
  const [data, setData] = useState<IndexResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [chosen, setChosen] = useState<number | null>(null);
  const [entry, setEntry] = useState<unknown>(null);
  const [entryBusy, setEntryBusy] = useState(false);
  const [entryError, setEntryError] = useState<string | null>(null);

  const query = `project=${encodeURIComponent(project)}`;

  useEffect(() => {
    const controller = new AbortController();
    apiJson<IndexResponse>(secret, `/api/captures/${encodeURIComponent(id)}?${query}&view=index`, {
      signal: controller.signal,
    })
      .then(setData)
      .catch((err: unknown) => {
        if (aborted(err)) return;
        if (err instanceof ApiError && err.status === 401) return onRefused();
        setError(err instanceof Error ? err.message : 'Could not read the capture.');
      });
    return () => controller.abort();
  }, [secret, id, query, onRefused]);

  // As in the capture list: only the most recent request may write state.
  const run = useRef(0);
  // The entry panel opens below a table of up to MAX_ROWS rows, so it is
  // scrolled into view.
  const panel = useRef<HTMLDivElement>(null);

  async function open(n: number) {
    const mine = ++run.current;
    setChosen(n);
    requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    setEntry(null);
    setEntryError(null);
    setEntryBusy(true);
    try {
      const got = await apiJson<EntryResponse>(
        secret,
        `/api/captures/${encodeURIComponent(id)}?${query}&view=entry&n=${n}`,
      );
      if (mine !== run.current) return;
      setEntry(got.entry);
    } catch (err: unknown) {
      if (mine !== run.current) return;
      if (err instanceof ApiError && err.status === 401) return onRefused();
      setEntryError(err instanceof Error ? err.message : 'Could not read that entry.');
    } finally {
      if (mine === run.current) setEntryBusy(false);
    }
  }

  if (error) return <ErrorLine text={error} />;
  if (!data) return <p style={NOTE}>Loading…</p>;

  const meta = data.capture;
  const needle = filter.trim().toLowerCase();
  const matching = needle
    ? data.entries.filter((row) =>
        `${row.method ?? ''} ${row.status ?? ''} ${row.url ?? ''}`.toLowerCase().includes(needle),
      )
    : data.entries;
  const shown = matching.slice(0, MAX_ROWS);
  const trimmed = trimBodies(entry);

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
          started {fmtWhen(meta.startedAt)} · ended {fmtWhen(meta.endedAt)} ·{' '}
          <Status status={meta.status} /> · {data.count} requests
          {meta.redacted ? ' · redacted' : ''}
        </div>
        {meta.userAgent ? (
          <div style={{ ...MUTED, marginTop: 4, wordBreak: 'break-word' }}>{meta.userAgent}</div>
        ) : null}
      </div>

      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter requests by url, method or status"
          placeholder="filter by url, method or status"
          style={{ ...INPUT, flex: '1 1 240px', maxWidth: 360, fontSize: 13 }}
        />
        <span style={{ ...MUTED, fontSize: 13 }}>
          showing {shown.length} of {data.count}
        </span>
      </div>

      {matching.length > MAX_ROWS ? (
        <p style={NOTE}>
          Showing the first {MAX_ROWS} of {matching.length} matching requests. Narrow the filter to
          see the rest.
        </p>
      ) : null}

      <div style={SCROLLER}>
        <table style={TABLE}>
          <thead>
            <tr>
              <th style={TH}>#</th>
              <th style={TH}>Method</th>
              <th style={TH}>Status</th>
              <th style={TH}>Type</th>
              <th style={TH}>Time (ms)</th>
              <th style={TH}>Size</th>
              <th style={TH}>URL</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const bad = row.error != null || (row.status ?? 0) >= 400;
              return (
                <tr
                  key={row.n}
                  onClick={() => void open(row.n)}
                  // A row is the only way to open an entry, so it must be
                  // reachable from the keyboard.
                  tabIndex={0}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      void open(row.n);
                    }
                  }}
                  style={{
                    cursor: 'pointer',
                    background: chosen === row.n ? '#8882' : undefined,
                  }}
                >
                  <td style={{ ...TD, ...MUTED }}>{row.n}</td>
                  <td style={TD}>{row.method ?? '—'}</td>
                  <td style={{ ...TD, color: bad ? DANGER : undefined }}>
                    {row.error ? 'error' : (row.status ?? '—')}
                  </td>
                  <td style={{ ...TD, ...MUTED }}>{row.type ?? '—'}</td>
                  <td style={TD}>{row.ms ?? '—'}</td>
                  <td style={TD}>{fmtBytes(row.size)}</td>
                  <td style={{ ...TD, width: '100%' }} title={row.url ?? ''}>
                    <div
                      style={{
                        maxWidth: 'min(52vw, 560px)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {row.url ?? '—'}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {chosen !== null ? (
        <div ref={panel} style={{ marginTop: 16 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 14 }}>entry {chosen}</strong>
            <button
              type="button"
              onClick={() => {
                setChosen(null);
                setEntry(null);
                setEntryError(null);
              }}
              style={QUIET_BUTTON}
            >
              close
            </button>
          </div>
          {entryBusy ? <p style={NOTE}>Loading…</p> : null}
          {entryError ? <ErrorLine text={entryError} /> : null}
          {!entryBusy && !entryError && entry != null ? (
            <>
              {trimmed.truncated ? (
                <p style={NOTE}>
                  Bodies longer than {BODY_LIMIT.toLocaleString()} characters are truncated in this
                  view. The full entry is available in the HAR file or with{' '}
                  <code>netcapture entry {id} {chosen}</code>.
                </p>
              ) : null}
              <pre style={{ maxHeight: 480, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {JSON.stringify(trimmed.value, null, 2)}
              </pre>
            </>
          ) : null}
        </div>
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
  if (!entry || typeof entry !== 'object') return { value: entry, truncated: false };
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

function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" style={{ color: DANGER, fontSize: 13, margin: '10px 0' }}>
      {text}
    </p>
  );
}
