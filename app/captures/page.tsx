// The /captures page: a browser for stored captures, as an alternative to the
// CLI.
//
// This server-rendered shell reads no storage and no environment, so it
// contains no data to leak. Everything that needs the secret happens in the
// client component, which prompts for it and keeps it in the tab.

import { Browser } from './browser';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Captures · netcapture',
  // Kept out of search indexes: this page fronts a credential.
  robots: { index: false, follow: false },
};

export default function CapturesPage() {
  return (
    <main style={{ maxWidth: 980, margin: '0 auto' }}>
      <h1 style={{ fontSize: 26, margin: '0 0 6px', letterSpacing: '-0.02em' }}>Captures</h1>
      <p style={{ color: 'var(--muted)', margin: '0 0 8px' }}>
        Browse captures by project, inspect individual requests, and download or delete captures.
      </p>
      <p style={{ margin: '0 0 28px' }}>
        <a href="/" style={{ color: 'var(--muted)', fontSize: 13 }}>
          ← Front page
        </a>
      </p>

      <Browser />
    </main>
  );
}
