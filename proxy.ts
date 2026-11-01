// In front of every page, and nothing else: each page's response gets the
// page's Content-Security-Policy (lib/security-headers.mjs) with a nonce of
// its own. Next.js reads the nonce from the policy it is handed with the
// request, and puts it on every script it writes, so that no inline script
// runs without it. Every route has the other headers from next.config.mjs,
// and what this matcher leaves out the policy of a response that is not a
// page, so that no response has two policies: keep its NOT_A_PAGE and this
// matcher each other's opposite (lib/tests/security-headers.test.mjs).
//
// The matcher leaves out the snapshot viewer's routes, /view and below, whose
// responses carry a policy of their own (lib/view.ts), and its token,
// /view-token, which is JSON as the API's is. A page may frame the viewer's
// origin when NETCAPTURE_VIEW_ORIGIN names one.
//
// The matcher leaves out the API: Next.js buffers the body of a request a
// proxy is in front of, and only up to 10 MB, where an upload's chunk can be
// 20 MB. And what is not a page: Next.js's own scripts and stylesheets, and
// a path that names a file, as the extension's download does.
// lib/tests/security-headers.test.mjs checks both against the built
// application.

import { NextResponse, type NextRequest } from 'next/server';

import { newNonce, pageCsp, viewOriginOf } from './lib/security-headers.mjs';

export function proxy(request: NextRequest): NextResponse {
  const policy = pageCsp({
    nonce: newNonce(),
    dev: process.env.NODE_ENV === 'development',
    viewOrigin: viewOriginOf(process.env.NETCAPTURE_VIEW_ORIGIN),
  });
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: ['/((?!api(?:/|$)|view(?:/|$)|view-token$|_next/static/|_next/image(?:/|$)|.*\\.[^/]*$).*)'],
};
