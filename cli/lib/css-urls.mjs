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
// comment is rewritten too, which changes nothing a browser loads. What a
// stylesheet holds is the page's, and it may be written to cost as much as it
// can, so it is read by hand, in one pass, in time linear in its length:
// the server does this on its one thread (lib/view.ts), and no pattern
// that backtracks can be left to it.

/** What opens a URL in CSS text. */
const OPENS = /url\(|@import/gi;

/** Whether `c` is white space in CSS. */
const isSpace = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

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
 * The URLs of a stylesheet's text, in order: { tokens: [{ start, end, raw,
 * gap }], steps }, each token where it is in the text, `raw` its URL as
 * written, and `gap` the white space after @import, undefined for a url().
 * A url() closes with `)` after one URL: a bare one, which a `(`, a quote or
 * white space ends, or a string, which its own quote ends past its escapes,
 * and a newline before that does not. One a browser would refuse is no URL.
 *
 * `steps`, the characters looked at, is what says this is linear: no reading
 * goes past the next `(`, or for a string the next opening of its own quote,
 * which no escape can hide, so that no two read the same text over.
 */
export function scanCssUrls(text) {
  const tokens = [];
  let steps = 0;
  /** Where white space from `at` on ends. */
  const pastSpace = (at) => {
    let i = at;
    while (i < text.length && isSpace(text[i])) i += 1;
    steps += i - at;
    return i;
  };
  /** The index of the closing quote of the string that opens at `at`, or -1 for one that does not close. */
  const stringEnd = (at) => {
    const quote = text[at];
    let i = at + 1;
    while (i < text.length && text[i] !== quote && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
    steps += i - at;
    return text[i] === quote ? i : -1;
  };
  const isQuote = (c) => c === '"' || c === "'";
  const opens = new RegExp(OPENS);
  for (let m = opens.exec(text); m; m = opens.exec(text)) {
    const after = m.index + m[0].length;
    let i = pastSpace(after);
    let token = null;
    if (m[0].endsWith('(')) {
      const begin = i;
      if (isQuote(text[i])) {
        const close = stringEnd(i);
        if (close === -1) continue;
        i = close + 1;
      } else {
        while (i < text.length && !isSpace(text[i]) && !isQuote(text[i]) && text[i] !== '(' && text[i] !== ')') i += 1;
        steps += i - begin;
      }
      const raw = isQuote(text[begin]) ? text.slice(begin + 1, i - 1) : text.slice(begin, i);
      i = pastSpace(i);
      if (text[i] !== ')') continue;
      token = { start: m.index, end: i + 1, raw };
    } else {
      if (i === after || !isQuote(text[i])) continue;
      const close = stringEnd(i);
      if (close === -1) continue;
      token = { start: m.index, end: close + 1, raw: text.slice(i + 1, close), gap: text.slice(after, i) };
    }
    tokens.push(token);
    opens.lastIndex = token.end;
  }
  return { tokens, steps };
}

/**
 * `text`, a stylesheet whose URL is `base`, with each URL it names given to
 * `map(absolute, raw)`: what it returns is written in its place, quoted, and
 * null leaves the URL as it was written. A fragment (`#id`) alone, a data:
 * URL and an empty one are left as they are, and so is a URL that does not
 * resolve against `base`.
 */
export function rewriteCssUrls(text, base, map) {
  const source = String(text);
  const swap = (raw) => {
    if (!raw || raw.startsWith('#') || /^data:/i.test(raw)) return null;
    let abs;
    try {
      abs = new URL(raw, base).href;
    } catch {
      return null;
    }
    const next = map(abs, raw);
    return typeof next === 'string' ? next : null;
  };
  let out = '';
  let from = 0;
  for (const { start, end, raw, gap } of scanCssUrls(source).tokens) {
    const next = swap(unescapeCss(raw));
    if (next === null) continue;
    out += `${source.slice(from, start)}${gap === undefined ? 'url(' : `@import${gap}`}"${escCssString(next)}"${gap === undefined ? ')' : ''}`;
    from = end;
  }
  return out + source.slice(from);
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
