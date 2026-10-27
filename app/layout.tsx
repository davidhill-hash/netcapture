// Every page is rendered for its request, a 404 included, which Next.js
// would otherwise render once at build time: its scripts carry the nonce of
// the response's own policy (proxy.ts).
export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'netcapture',
  description: 'Record all network traffic from a Chrome browser as HAR captures on a server you run.',
  // These pages front a credential, so they are kept out of search indexes.
  robots: { index: false, follow: false },
};

// Global styles for every page, inlined into the document head.
const CSS = `
:root {
  --bg: #ffffff;
  --fg: #1d1d1f;
  --muted: #6e6e73;
  --line: #e5e5ea;
  --card: #f7f7f8;
  --accent: #1d1d1f;
  --accent-fg: #ffffff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #16161a;
    --fg: #f2f2f4;
    --muted: #9a9aa2;
    --line: #2c2c33;
    --card: #1e1e23;
    --accent: #f2f2f4;
    --accent-fg: #16161a;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 56px 24px 96px;
  background: var(--bg);
  color: var(--fg);
  font: 15px/1.6 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  -webkit-font-smoothing: antialiased;
}
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
pre {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 12px 14px;
  overflow-x: auto;
}
a { color: inherit; }
`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <style dangerouslySetInnerHTML={{ __html: CSS }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
