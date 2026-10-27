'use client';

// The capture browser: projects, then captures, then one capture, in its
// Timeline and its Requests (capture.tsx).
//
// Data comes from the same JSON API the CLI uses. The secret travels only as a
// request header, never in a URL, and is held in sessionStorage so it does not
// outlive the tab. Values from the API are rendered as React text, never as
// markup.

import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, aborted, apiFetch, apiJson } from './api';
import { Capture } from './capture';
import type { CaptureTab } from './timeline-view';
import {
  BUTTON,
  DANGER,
  ErrorLine,
  fmtBytes,
  fmtWhen,
  HUGE,
  INPUT,
  LINK_BUTTON,
  MUTED,
  NOTE,
  QUIET_BUTTON,
  SCROLLER,
  SHELL,
  Status,
  TABLE,
  TD,
  TH,
  type CaptureMeta,
} from './ui';

// --- the shapes the API answers with ---------------------------------------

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

interface ProjectsResponse {
  projects: ProjectSummary[];
}
interface CapturesResponse {
  captures: CaptureRow[];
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

// --- navigation state -------------------------------------------------------
//
// Held in React state, not the URL: a capture id in the URL would leave a
// record of what was viewed in browser history, and the link would not work on
// its own since a reader still needs the secret.

type View =
  | { kind: 'projects' }
  /** `project: null` is the every-project listing. */
  | { kind: 'captures'; project: string | null }
  /** `tab: null` is the tab the capture opens on (timeline-view.ts, openingTab()). */
  | { kind: 'capture'; project: string; id: string; label: string; from: string | null; tab: CaptureTab | null };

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
              kind: 'capture',
              project: row.project,
              id: row.id,
              label: row.label || row.id,
              from: view.project,
              tab: null,
            })
          }
        />
      ) : null}

      {view.kind === 'capture' ? (
        <Capture
          key={`capture:${view.project}/${view.id}`}
          secret={secret}
          project={view.project}
          id={view.id}
          tab={view.tab}
          onTab={(tab) => setView({ ...view, tab })}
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

  if (view.kind === 'capture') {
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
                          Open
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
