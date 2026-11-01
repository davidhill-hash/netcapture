// The headers every response of the application carries, and the
// Content-Security-Policy of its pages (docs/architecture.md, "Security
// headers"). next.config.mjs gives every route SECURITY_HEADERS, and what
// is not a page STATIC_CSP; proxy.ts, in front of the pages only, gives a
// page pageCsp() with a nonce of the response's own, which Next.js puts on
// every script it writes. The snapshot viewer's routes, which neither
// gives a policy, set their own, viewCsp(), on every response (lib/view.ts).
// Tested by lib/tests/security-headers.test.mjs.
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

/**
 * The origin NETCAPTURE_VIEW_ORIGIN names, `scheme://host[:port]`, or null
 * when it is unset or names anything else: a path, a query, credentials, or
 * a scheme other than http and https. The snapshot viewer is served from
 * there when it is set (lib/view.ts, design 10.3), and a page may frame it.
 */
export function viewOriginOf(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.search || url.hash || text.includes('?') || text.includes('#') || url.pathname !== '/') return null;
  return url.origin;
}

/** A token as lib/view-token.ts writes one: what a viewer's policy may name, and nothing else. */
const VIEW_TOKEN = /^[A-Za-z0-9_-]{1,1000}\.[A-Za-z0-9_-]{1,100}$/;

/**
 * The policy of every response of the snapshot viewer's routes
 * (/view/<token>/..., design 10.3): a sandbox, so that what a recorded page
 * left in a snapshot has no origin, runs nothing and submits nothing, and
 * what it may load is the token's own paths on the origin it was served
 * from, `origin`, and data: images and fonts; never another site's, nor
 * another token's. There is no frame-ancestors: a sandboxed frame's
 * parent has an opaque origin that no source matches, which would keep
 * every frame stitched into a snapshot from showing, and the responses are
 * static, scriptless and need the token.
 */
export function viewCsp({ origin, token }) {
  if (viewOriginOf(origin) !== origin) throw new Error('viewCsp: the origin must be an http(s) origin');
  if (typeof token !== 'string' || !VIEW_TOKEN.test(token)) throw new Error('viewCsp: the token must be one lib/view-token.ts writes');
  const own = `${origin}/view/${token}/`;
  return [
    'sandbox',
    "default-src 'none'",
    `img-src ${own} data:`,
    `style-src ${own} 'unsafe-inline'`,
    `font-src ${own} data:`,
    `media-src ${own}`,
    `frame-src ${own}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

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
 * it frames only this server, and the origin of the snapshot viewer when
 * NETCAPTURE_VIEW_ORIGIN names one (`viewOrigin`, viewOriginOf()).
 */
export function pageCsp({ nonce, dev = false, viewOrigin = null }) {
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw new Error('pageCsp: the nonce must be base64');
  if (viewOrigin !== null && viewOriginOf(viewOrigin) !== viewOrigin) throw new Error('pageCsp: the view origin must be an http(s) origin');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "connect-src 'self'",
    `frame-src 'self'${viewOrigin ? ` ${viewOrigin}` : ''}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}
