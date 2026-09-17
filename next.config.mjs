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
};
