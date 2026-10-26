// A document's title, as a tab shows it, for the pages of a capture
// (capture.js) and its navigate events (page.js): whether the document has
// a title of its own, and the title masked as a URL is.
//
// Chrome titles a document that has none with its URL, written as Chrome
// shows URLs (url_formatter's FormatUrl): without `http://` and without a
// user name and password, with the escapes of UTF-8 and of spaces decoded, a
// host in Unicode, no slash after a bare host, and inside a left-to-right
// embedding when it holds right-to-left text. An untitled page at
// http://localhost:3000/verify?otp=482913&note=a%20b is titled
// `localhost:3000/verify?otp=482913&note=a b`, which a URL masker reads as
// a URL of the scheme `localhost:`, and leaves as it is.
//
// Pure, with no Chrome API, so that it is tested in Node.

/** The left-to-right embedding Chrome wraps a URL holding right-to-left text in. */
const EMBEDDED = /^‪([\s\S]*)‬$/;

/** What reads as a URL's scheme at the start of a text. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** The schemes whose URLs mask.js masks (HIERARCHICAL there); any other it leaves as it is. */
const MASKED_SCHEMES = /^(?:https?|wss?|ftp):/i;

/** `text` with each run of percent-escapes decoded when it is UTF-8, and left as it is when it is not. */
const decoded = (text) =>
  text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });

/** The fragment of a URL, from its `#`, left out. */
const withoutHash = (url) => {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
};

/**
 * `text` as a URL, written as the URL parser writes it, without a user name
 * and password, and with its escapes decoded, for comparing; or null when
 * it is not a URL.
 */
function comparable(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  url.username = '';
  url.password = '';
  return decoded(url.href);
}

/**
 * Whether `title` is how Chrome shows `url`: read as a URL, as it is, with
 * `http://` before it, or with the URL's own scheme, it is the URL, or the
 * URL without its fragment, apart from a user name and password and from
 * which characters are escaped.
 */
function showsUrl(title, url) {
  const text = EMBEDDED.exec(title)?.[1] ?? title;
  const targets = [comparable(url), comparable(withoutHash(url))].filter(Boolean);
  if (!targets.length) return false;
  const scheme = SCHEME.exec(url)?.[0];
  const readings = [text, `http://${text}`, ...(scheme ? [`${scheme}//${text}`] : [])];
  return readings.some((reading) => {
    const read = comparable(reading);
    return read !== null && targets.includes(read);
  });
}

/**
 * The title of the document a tab shows, as chrome.tabs.get gives it
 * (`info`, { url, title }), or null when it has none of its own: when the
 * title is empty, or is the tab's URL as Chrome shows it.
 */
export function documentTitle(info) {
  const title = typeof info?.title === 'string' ? info.title : '';
  if (!title) return null;
  return showsUrl(title, String(info?.url ?? '')) ? null : title;
}

/**
 * `title` masked as a URL is, with `maskUrl`: the credentials of a query
 * string in it, of a URL it begins with included. What reads as a scheme at
 * its start but is not one mask.js masks, a host and a port as Chrome shows
 * a URL without its scheme (`localhost:3000/login?password=…`), or a word
 * and a colon, is read as the start of an http URL, so that its query is
 * masked whatever comes before it, as it is in a title that begins with no
 * scheme at all.
 */
export function maskTitle(title, maskUrl) {
  if (typeof title !== 'string' || !title) return title;
  if (!SCHEME.test(title) || MASKED_SCHEMES.test(title)) return maskUrl(title);
  const prefix = 'http://';
  const masked = maskUrl(prefix + title);
  return typeof masked === 'string' && masked.startsWith(prefix) ? masked.slice(prefix.length) : maskUrl(title);
}
