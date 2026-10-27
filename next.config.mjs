import { SECURITY_HEADERS, STATIC_CSP } from './lib/security-headers.mjs';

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

  // Every route: nosniff, no Referer, and the policy of a response that is
  // not a page, which lets nothing run, load or frame it. proxy.ts replaces
  // that policy on a page with one that runs the scripts carrying the
  // page's nonce (lib/security-headers.mjs).
  async headers() {
    return [
      {
        source: '/:path*',
        headers: Object.entries({ ...SECURITY_HEADERS, 'Content-Security-Policy': STATIC_CSP }).map(([key, value]) => ({ key, value })),
      },
    ];
  },
};
