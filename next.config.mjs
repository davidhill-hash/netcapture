import { BLOB_CSP, SECURITY_HEADERS, STATIC_CSP } from './lib/security-headers.mjs';

/**
 * The paths that are not pages, as proxy.ts's matcher leaves them out: the
 * API, the snapshot viewer's token, Next.js's scripts, stylesheets and
 * images, and a path that names a file, as the extension's download does.
 * Not the snapshot viewer's routes (/view and below), which the proxy leaves out
 * too, and which set a policy of their own on every response (lib/view.ts):
 * one from here would replace it.
 */
const NOT_A_PAGE = '/:path((?!view(?:/|$))(?:api(?:/.*)?|view-token|_next/static/.*|_next/image(?:/.*)?|.*\\.[^/]*))';

/** A query that asks the API for a blob's bytes: `view=blob`, its last `view` as Next.js reads one. */
const VIEW_BLOB = { type: 'query', key: 'view', value: 'blob' };

/** @type {import('next').NextConfig} */
export default {
  poweredByHeader: false,

  // The container image runs Next's standalone server. Other targets (Vercel,
  // `next start`) use the default output.
  output: process.env.NEXT_OUTPUT === 'standalone' ? 'standalone' : undefined,

  // extension/ is read from disk at request time to build the downloadable
  // archive, so it has to be traced into the server bundle explicitly.
  outputFileTracingIncludes: {
    '/netcapture-extension.zip': ['./extension/**/*'],
    '/': ['./extension/**/*'],
  },

  // Every route: nosniff and no Referer, which the snapshot viewer's set
  // too, with the rest of their headers. A response that is not a page also
  // the policy that lets nothing run, load or frame it (lib/security-headers.mjs),
  // and in a sandbox too when it is a blob's bytes (view=blob); a page has
  // its own from proxy.ts, with the page's nonce. NOT_A_PAGE is what the
  // proxy's matcher leaves out, and the two policies of what it matches
  // are each other's opposite by the query, so that no response is given two
  // policies, which a platform could send together, for the browser to
  // enforce both. The policy a route sets is replaced by these, as Next.js
  // sends a header of this list in place of the route's.
  // lib/tests/security-headers.test.mjs checks the three against each
  // other, and against what the build gives a platform to route with.
  async headers() {
    return [
      { source: '/:path*', headers: Object.entries(SECURITY_HEADERS).map(([key, value]) => ({ key, value })) },
      { source: NOT_A_PAGE, missing: [VIEW_BLOB], headers: [{ key: 'Content-Security-Policy', value: STATIC_CSP }] },
      { source: NOT_A_PAGE, has: [VIEW_BLOB], headers: [{ key: 'Content-Security-Policy', value: BLOB_CSP }] },
    ];
  },
};
