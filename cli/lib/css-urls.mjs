// The URLs a stylesheet names, rewritten: each url() and @import, made
// absolute against the stylesheet's own URL, given to a function that says
// what to write instead. `netcapture snapshot` writes a snapshot's
// stylesheets with them pointing at the files of its folder
// (snapshot-folder.mjs), as the snapshot viewer will serve them. Pure, and
// no dependencies: the web UI imports it too (css-urls.d.mts).
//
// No CSS is parsed: url() is found in its three forms (double-quoted,
// single-quoted, bare) and @import in its string form, wherever they are,
// as a browser would read them outside a comment. A URL found inside a
// comment is rewritten too, which changes nothing a browser loads.

/** url(...) in CSS text, in the three ways it is written. */
const URL_TOKEN = /url\(\s*(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)'|([^)"'\s]*))\s*\)/gi;
/** @import with a string, rather than url(). */
const IMPORT_STRING = /@import(\s+)(?:"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)')/gi;

/** A CSS string's text, its escapes read: `\"` is `"`, `\3c ` is `<`. */
export function unescapeCss(text) {
  if (!text.includes('\\')) return text;
  return text.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|([\s\S]))/g, (m, hex, ch) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '�' : String.fromCodePoint(code);
    }
    return ch === '\n' ? '' : ch;
  });
}

/** `text` as the content of a double-quoted CSS string. */
export const escCssString = (text) => text.replace(/["\\\n\r]/g, (c) => (c === '\n' ? '\\a ' : c === '\r' ? '\\d ' : `\\${c}`));

/**
 * `text`, a stylesheet whose URL is `base`, with each URL it names given to
 * `map(absolute, raw)`: what it returns is written in its place, quoted, and
 * null leaves the URL as it was written. A fragment (`#id`) alone, a data:
 * URL and an empty one are left as they are, and so is a URL that does not
 * resolve against `base`.
 */
export function rewriteCssUrls(text, base, map) {
  const swap = (raw, write) => {
    if (!raw || raw.startsWith('#') || /^data:/i.test(raw)) return null;
    let abs;
    try {
      abs = new URL(raw, base).href;
    } catch {
      return null;
    }
    const next = map(abs, raw);
    return typeof next === 'string' ? write(next) : null;
  };
  return String(text)
    .replace(URL_TOKEN, (m, dq, sq, bare) => swap(unescapeCss(dq ?? sq ?? bare ?? ''), (next) => `url("${escCssString(next)}")`) ?? m)
    .replace(IMPORT_STRING, (m, space, dq, sq) => swap(unescapeCss(dq ?? sq ?? ''), (next) => `@import${space}"${escCssString(next)}"`) ?? m);
}

/** Every URL `text`, a stylesheet whose URL is `base`, names, absolute, once each, in order. */
export function cssUrls(text, base) {
  const found = new Set();
  rewriteCssUrls(text, base, (abs) => {
    found.add(abs.split('#')[0]);
    return null;
  });
  return [...found];
}
