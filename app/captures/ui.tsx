// What the capture browser's components share: the shapes of the API's
// answers they all read, how sizes and times are shown, the styles, and two
// small components. Values from the API are rendered as React text, never as
// markup.

// --- the shapes the API answers with ---------------------------------------
//
// Declared here rather than imported: lib/storage is `server-only`, and
// importing it into a client bundle fails the build even though types erase.

export type CaptureStatus = 'recording' | 'finished';

export interface CaptureMeta {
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
  /** What the capture was recorded with, on a server with the policy feature. */
  policy?: Record<string, unknown>;
  /** The number of events its client recorded, on a server with the events feature. */
  events?: number;
  status: CaptureStatus;
}

// --- formatting -------------------------------------------------------------

const UNITS = ['KB', 'MB', 'GB'];

export function fmtBytes(n: number | undefined): string {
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

export function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

/** Above this size, a download is annotated: the blob is held in tab memory. */
export const HUGE = 100_000_000;

// --- styles -----------------------------------------------------------------

export const SHELL: React.CSSProperties = { colorScheme: 'light dark', font: 'inherit' };
export const MUTED: React.CSSProperties = { color: 'var(--muted)' };
export const NOTE: React.CSSProperties = { ...MUTED, fontSize: 13, margin: '10px 0' };
export const MONO: React.CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' };
export const DANGER = '#c0392b';

export const SCROLLER: React.CSSProperties = { overflowX: 'auto', margin: '4px 0 0' };
export const TABLE: React.CSSProperties = {
  borderCollapse: 'collapse',
  width: '100%',
  fontSize: 13,
  ...MONO,
};
export const TH: React.CSSProperties = {
  textAlign: 'left',
  padding: '6px 14px 6px 0',
  borderBottom: '1px solid #8886',
  fontWeight: 600,
  whiteSpace: 'nowrap',
  color: 'var(--muted)',
};
export const TD: React.CSSProperties = {
  textAlign: 'left',
  padding: '7px 14px 7px 0',
  borderBottom: '1px solid #8884',
  verticalAlign: 'top',
  whiteSpace: 'nowrap',
};

export const BUTTON: React.CSSProperties = {
  padding: '9px 16px',
  borderRadius: 8,
  border: '1px solid var(--accent)',
  background: 'var(--accent)',
  color: 'var(--accent-fg)',
  font: 'inherit',
  fontWeight: 600,
  cursor: 'pointer',
};
export const QUIET_BUTTON: React.CSSProperties = {
  padding: '4px 10px',
  borderRadius: 6,
  border: '1px solid #8886',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};
export const LINK_BUTTON: React.CSSProperties = {
  border: 0,
  background: 'none',
  padding: 0,
  color: 'inherit',
  font: 'inherit',
  textDecoration: 'underline',
  cursor: 'pointer',
};
export const INPUT: React.CSSProperties = {
  padding: '9px 11px',
  border: '1px solid var(--line)',
  borderRadius: 8,
  background: 'var(--bg)',
  color: 'var(--fg)',
  font: 'inherit',
};


export function Status({ status }: { status: CaptureStatus }) {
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

export function ErrorLine({ text }: { text: string }) {
  return (
    <p role="alert" style={{ color: DANGER, fontSize: 13, margin: '10px 0' }}>
      {text}
    </p>
  );
}
