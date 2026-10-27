import { SECURITY_HEADERS, STATIC_CSP } from './lib/security-headers.mjs';

/**
 * The paths that are not pages, as proxy.ts's matcher leaves them out: the
 * API, Next.js's scripts, stylesheets and images, and a path that names a
 * file, as the extension's download does.
 */
const NOT_A_PAGE = '/:path(api(?:/.*)?|_next/static/.*|_next/image(?:/.*)?|.*\\.[^/]*)';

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

  // Every route: nosniff and no Referer. A response that is not a page also
  // the policy that lets nothing run, load or frame it (lib/security-headers.mjs);
  // a page has its own from proxy.ts, with the page's nonce. NOT_A_PAGE is
  // what the proxy's matcher leaves out, so that no response is given two
  // policies, which a platform could send together, for the browser to
  // enforce both. lib/tests/security-headers.test.mjs checks the two against
  // each other, and against what the build gives a platform to route with.
  async headers() {
    return [
      { source: '/:path*', headers: Object.entries(SECURITY_HEADERS).map(([key, value]) => ({ key, value })) },
      { source: NOT_A_PAGE, headers: [{ key: 'Content-Security-Policy', value: STATIC_CSP }] },
    ];
  },
};
