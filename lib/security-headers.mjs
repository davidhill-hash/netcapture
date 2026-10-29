// The headers every response of the application carries, and the
// Content-Security-Policy of its pages (docs/architecture.md, "Security
// headers"). next.config.mjs gives every route SECURITY_HEADERS, and what
// is not a page STATIC_CSP; proxy.ts, in front of the pages only, gives a
// page pageCsp() with a nonce of the response's own, which Next.js puts on
// every script it writes. Tested by lib/tests/security-headers.test.mjs.
//
// A plain module, not TypeScript: Node loads next.config.mjs as it is, and
// it imports this. lib/security-headers.d.mts types it for proxy.ts.
//
// What a page shows of a capture came from the pages that were recorded,
// and is rendered as React text, never as markup. The policy is the second
// line: a script that got into a page all the same would not run unless it
// carried the nonce, could load nothing from elsewhere and send nothing
// anywhere but this server, and the page cannot be framed by another site.

/** On every response: a body is read as the type it says it is, and no page of this server sends a Referer. */
export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

/**
 * The policy of a response that is not a page: the API's JSON, the
 * extension's download, Next.js's scripts and stylesheets. Opened as a
 * document, it runs, loads and submits nothing, and nothing frames it.
 */
export const STATIC_CSP = "default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * The policy of a blob's bytes, view=blob of the API (docs/protocol.md):
 * STATIC_CSP in a sandbox, so that what a recorded page sent, opened as a
 * document, has no origin either. It replaces STATIC_CSP on a response that
 * is not a page with `view=blob` in its query, as next.config.mjs gives it.
 */
export const BLOB_CSP = `sandbox; ${STATIC_CSP}`;

/** A nonce as newNonce() writes one, and the most a policy takes: base64, so that nothing else can be written into the header. */
const NONCE = /^[A-Za-z0-9+/]{16,}={0,2}$/;

/** A nonce for one response: 128 random bits, in base64. */
export function newNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The policy of a page, with `nonce` the response's. Scripts are this
 * server's own and carry the nonce, as Next.js renders them, and what they
 * load ('strict-dynamic'); no inline script without the nonce runs, and none
 * evals, but in development (`dev`), where React's development build does to
 * show a server's error. Styles may be inline, as React writes a style
 * attribute. Everything else is this server's own, an image also a blob or
 * data URL: a screenshot is shown from a blob. Nothing frames the page, and
 * it frames only this server.
 */
export function pageCsp({ nonce, dev = false }) {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw new Error('pageCsp: the nonce must be base64');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
