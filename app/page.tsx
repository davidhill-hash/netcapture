// The server's front page: download and installation instructions for the
// browser extension, plus a configuration summary.

import { headers } from 'next/headers';

import { extensionArchive, publicBase } from '../lib/extension-zip';
import { RevealSecret } from './reveal-secret';

export const dynamic = 'force-dynamic';

const DOCS_URL = 'https://github.com/davidhill-hash/netcapture#documentation';

const H2: React.CSSProperties = { fontSize: 16, margin: '32px 0 10px' };
const MUTED: React.CSSProperties = { color: 'var(--muted)' };

export default async function Home() {
  const base = publicBase(await headers());
  const archive = await extensionArchive(base).catch(() => null);

  const secretSet = Boolean(process.env.NETCAPTURE_SECRET);
  const storage = process.env.NETCAPTURE_DIR
    ? `directory (${process.env.NETCAPTURE_DIR})`
    : process.env.BLOB_READ_WRITE_TOKEN
      ? 'Vercel Blob'
      : null;

  return (
    <main style={{ maxWidth: 620, margin: '0 auto' }}>
      <h1 style={{ fontSize: 26, margin: '0 0 6px', letterSpacing: '-0.02em' }}>netcapture</h1>
      <p style={{ ...MUTED, margin: '0 0 28px' }}>
        Records all network traffic from a Chrome browser, across tabs and navigations, and stores it
        on this server as HAR captures organised by project.
      </p>

      <a
        href="/netcapture-extension.zip"
        download
        style={{
          display: 'inline-block',
          padding: '11px 20px',
          borderRadius: 8,
          background: 'var(--accent)',
          color: 'var(--accent-fg)',
          fontWeight: 600,
          textDecoration: 'none',
        }}
      >
        Download the extension
      </a>
      <div style={{ ...MUTED, fontSize: 13, margin: '10px 0 0' }}>
        {archive
          ? `Version ${archive.version} · ${(archive.data.length / 1024).toFixed(0)} KB · Chrome, loaded unpacked`
          : 'The extension archive could not be built. Check the server log.'}
      </div>

      <h2 style={H2}>Install</h2>
      <ol style={{ paddingLeft: 20, margin: 0 }}>
        <li style={{ marginBottom: 8 }}>Unzip the download.</li>
        <li style={{ marginBottom: 8 }}>
          Open <code>chrome://extensions</code> and enable <strong>Developer mode</strong>.
        </li>
        <li style={{ marginBottom: 8 }}>
          Click <strong>Load unpacked</strong> and select the unzipped folder.
        </li>
        <li style={{ marginBottom: 8 }}>
          Open the extension&apos;s <strong>Settings</strong> and enter the ingest secret.
          {base ? (
            <>
              {' '}
              The server address is preset to <code>{base}</code>.
            </>
          ) : (
            <> Set <strong>Server base URL</strong> to this server&apos;s address.</>
          )}
        </li>
      </ol>

      <h2 style={H2}>Ingest secret</h2>
      <p style={{ ...MUTED, margin: '0 0 12px' }}>
        The extension and the CLI authenticate with the value of <code>NETCAPTURE_SECRET</code>. It
        grants read, write and delete access to every capture. Enter the reveal password to display
        it.
      </p>
      <RevealSecret />

      <h2 style={H2}>Record</h2>
      <ol style={{ paddingLeft: 20, margin: 0 }}>
        <li style={{ marginBottom: 8 }}>
          Click the toolbar button and choose a project, or select <strong>New project</strong> and
          enter a name.
        </li>
        <li style={{ marginBottom: 8 }}>
          Optionally add a label, then click <strong>Start recording</strong>.
        </li>
        <li style={{ marginBottom: 8 }}>
          Use the site. Captures upload continuously and can be read before recording stops.
        </li>
        <li style={{ marginBottom: 8 }}>
          Click <strong>Stop recording</strong>.
        </li>
      </ol>
      <p style={{ ...MUTED, fontSize: 13 }}>
        While recording, Chrome shows a &ldquo;started debugging this browser&rdquo; banner on each
        attached tab. Dismissing it detaches that tab.
      </p>

      <h2 style={H2}>Read captures</h2>
      <p style={{ margin: '0 0 12px' }}>
        <a href="/captures">Browse captures by project</a>, or use the CLI:
      </p>
      <pre>
        {`netcapture projects              # list projects
netcapture list --project <name> # list captures in a project
netcapture index  <id>           # one line per request
netcapture entry  <id> <n>       # one request, including bodies
netcapture search <id> <text>    # search URLs and bodies`}
      </pre>
      <p style={{ ...MUTED, fontSize: 13 }}>
        See the <a href={DOCS_URL}>documentation</a> for the CLI, the HTTP API and self-hosting.
      </p>

      <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '36px 0 14px' }} />
      <div style={{ ...MUTED, fontSize: 13 }}>
        Secret: {secretSet ? 'configured' : 'not set (NETCAPTURE_SECRET)'} · Storage:{' '}
        {storage ?? 'not configured (NETCAPTURE_DIR or a Vercel Blob store)'}
      </div>
    </main>
  );
}
