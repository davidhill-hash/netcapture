'use client';

// The reveal password form on the install page.
//
// The secret is not in this component and not in the rendered HTML. It arrives
// only as the body of a POST /api/reveal response, which is what makes the
// password check meaningful: the check has to happen on the server.

import { useState } from 'react';

export function RevealSecret() {
  const [password, setPassword] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function reveal(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/reveal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = await res.json();
      if (!res.ok) setError(data.error ?? `failed (${res.status})`);
      else {
        setSecret(data.secret);
        setPassword('');
      }
    } catch {
      setError('Could not reach the server.');
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!secret) return;
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setError('Clipboard access was blocked. Select the value and copy it manually.');
    }
  }

  if (secret) {
    return (
      <div>
        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 8,
            padding: '10px 12px',
          }}
        >
          <code style={{ flex: 1, wordBreak: 'break-all', userSelect: 'all' }}>{secret}</code>
          <button type="button" onClick={copy} style={BUTTON}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <button
          type="button"
          onClick={() => setSecret(null)}
          style={{ ...LINK_BUTTON, marginTop: 8 }}
        >
          Hide
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={reveal} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="password"
        autoComplete="off"
        style={{
          flex: '1 1 180px',
          padding: '9px 11px',
          border: '1px solid var(--line)',
          borderRadius: 8,
          background: 'var(--bg)',
          color: 'var(--fg)',
          font: 'inherit',
        }}
      />
      <button type="submit" disabled={busy || !password} style={BUTTON}>
        {busy ? 'Checking…' : 'Show secret'}
      </button>
      {error ? (
        <div style={{ flexBasis: '100%', color: '#c0392b', fontSize: 13 }}>{error}</div>
      ) : null}
    </form>
  );
}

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

const LINK_BUTTON: React.CSSProperties = {
  border: 0,
  background: 'none',
  padding: 0,
  color: 'var(--muted)',
  font: 'inherit',
  fontSize: 13,
  textDecoration: 'underline',
  cursor: 'pointer',
};
